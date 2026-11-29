//! Short-lived, offline SVG renderer used only when a model request needs PNG.
//! Original tool output/session data remains SVG. No Tauri window is initialized.
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};

use resvg::{tiny_skia, usvg};

const MAX_SVG_BYTES: usize = 5 * 1024 * 1024;
const MAX_DIMENSION: u32 = 2000;
const MAX_EMBEDDED_PIXELS: u64 = 16_000_000;

pub fn run_if_requested() -> Option<Result<(), String>> {
    if std::env::args_os().nth(1).as_deref()
        != Some(std::ffi::OsStr::new("--openagent-rasterize-svg"))
    {
        return None;
    }
    Some(render_stream(
        std::io::stdin().lock(),
        std::io::stdout().lock(),
    ))
}

fn render_stream(input: impl Read, mut output: impl Write) -> Result<(), String> {
    let mut bytes = Vec::new();
    input
        .take((MAX_SVG_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| "Unable to read SVG image")?;
    let png = render_svg(&bytes)?;
    output
        .write_all(&png)
        .map_err(|_| "Unable to return converted PNG image".into())
}

fn render_svg(svg: &[u8]) -> Result<Vec<u8>, String> {
    if svg.is_empty() || svg.len() > MAX_SVG_BYTES {
        return Err("SVG image must be between 1 byte and 5 MiB".into());
    }
    check_svg_markup(svg)?;
    let rejected_resource = AtomicBool::new(false);
    let default_data = usvg::ImageHrefResolver::default_data_resolver();
    let resolver = usvg::ImageHrefResolver {
        // Never let an SVG read an unapproved local file or retrieve a URL.
        resolve_string: Box::new(|_, _| {
            rejected_resource.store(true, Ordering::Relaxed);
            None
        }),
        resolve_data: Box::new(|mime, data, options| {
            // Bound embedded raster images before resvg decodes their pixels.
            // Nested SVG images are rejected instead of hiding unsupported content.
            let dimensions = image::ImageReader::new(std::io::Cursor::new(data.as_slice()))
                .with_guessed_format()
                .ok()
                .and_then(|reader| reader.into_dimensions().ok());
            let valid =
                dimensions.is_some_and(|(w, h)| u64::from(w) * u64::from(h) <= MAX_EMBEDDED_PIXELS);
            if !valid {
                rejected_resource.store(true, Ordering::Relaxed);
                return None;
            }
            let result = default_data(mime, data, options);
            if result.is_none() {
                rejected_resource.store(true, Ordering::Relaxed);
            }
            result
        }),
    };
    let mut options = usvg::Options {
        image_href_resolver: resolver,
        max_depth: 128,
        ..usvg::Options::default()
    };
    options.fontdb_mut().load_system_fonts();
    let tree =
        usvg::Tree::from_data(svg, &options).map_err(|_| "Invalid or overly complex SVG image")?;
    if rejected_resource.load(Ordering::Relaxed) {
        return Err("SVG contains external or unsupported embedded images; export a self-contained PNG first".into());
    }
    let size = tree.size();
    let scale = (MAX_DIMENSION as f32 / size.width().max(size.height())).min(1.0);
    let width = (size.width() * scale)
        .ceil()
        .clamp(1.0, MAX_DIMENSION as f32) as u32;
    let height = (size.height() * scale)
        .ceil()
        .clamp(1.0, MAX_DIMENSION as f32) as u32;
    let mut pixmap = tiny_skia::Pixmap::new(width, height).ok_or("Unable to allocate SVG image")?;
    resvg::render(
        &tree,
        tiny_skia::Transform::from_scale(scale, scale),
        &mut pixmap.as_mut(),
    );
    pixmap
        .encode_png()
        .map_err(|_| "Unable to encode converted PNG image".into())
}

fn check_svg_markup(svg: &[u8]) -> Result<(), String> {
    use quick_xml::events::Event;
    let mut reader = quick_xml::Reader::from_reader(svg);
    let mut elements = 0;
    loop {
        match reader.read_event().map_err(|_| "Invalid SVG XML")? {
            Event::Start(node) | Event::Empty(node) => {
                elements += 1;
                if elements > 50_000 {
                    return Err("SVG image contains too many elements".into());
                }
                // resvg does not render HTML inside foreignObject. A blank PNG
                // would conceal meaningful image content, so explain locally.
                if node.local_name().as_ref() == b"foreignObject" {
                    return Err("SVG contains HTML content; export it as PNG first".into());
                }
            }
            Event::DocType(declaration) if declaration.contains(&b'[') => {
                return Err(
                    "SVG entity declarations are unsupported; export it as PNG first".into(),
                )
            }
            Event::Eof => return Ok(()),
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn svg_is_actually_rasterized_with_correct_color_and_size() {
        let png = render_svg(br##"<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><!-- comment --><svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="#ff0000"/></svg>"##).unwrap();
        let image = image::load_from_memory(&png).unwrap().to_rgba8();
        assert_eq!(image.dimensions(), (20, 10));
        assert_eq!(image.get_pixel(10, 5).0, [255, 0, 0, 255]);
    }

    #[test]
    fn oversized_svg_is_scaled_and_keeps_aspect_ratio() {
        let png = render_svg(br#"<svg xmlns="http://www.w3.org/2000/svg" width="8000" height="4000"><rect width="8000" height="4000"/></svg>"#).unwrap();
        let image = image::load_from_memory(&png).unwrap();
        assert_eq!((image.width(), image.height()), (2000, 1000));
    }

    #[test]
    fn external_images_are_rejected_without_file_or_network_access() {
        for source in [
            "file:///C:/private.png",
            "C:/private.png",
            "relative.png",
            "https://example.invalid/image.png",
        ] {
            let svg = format!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="{source}" width="10" height="10"/></svg>"#
            );
            assert!(render_svg(svg.as_bytes()).unwrap_err().contains("external"));
        }
    }

    #[test]
    fn invalid_xml_html_and_excessive_input_fail_locally() {
        for svg in [b"not an image".as_slice(), b"<svg", br#"<svg xmlns="http://www.w3.org/2000/svg"><foreignObject/></svg>"#, br#"<!DOCTYPE svg [<!ENTITY secret SYSTEM "file:///private.txt">]><svg xmlns="http://www.w3.org/2000/svg"/>"#] {
            assert!(render_svg(svg).is_err());
        }
        assert!(render_svg(&vec![b' '; MAX_SVG_BYTES + 1]).is_err());
        assert!(render_stream(std::io::repeat(b'x'), Vec::new()).is_err());
    }

    #[test]
    fn text_is_rendered_using_local_fonts() {
        let png = render_svg(br#"<svg xmlns="http://www.w3.org/2000/svg" width="240" height="50"><text x="5" y="35" font-family="sans-serif" font-size="30">openAgent</text></svg>"#).unwrap();
        let image = image::load_from_memory(&png).unwrap().to_rgba8();
        assert!(image.pixels().filter(|p| p.0[3] > 0).count() > 100);
    }
}
