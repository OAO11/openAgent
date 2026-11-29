// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod image_input;

fn main() {
    // Run before Tauri/single-instance startup. K-brain pipes SVG in and PNG out.
    if let Some(result) = image_input::run_if_requested() {
        if let Err(error) = result {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    liveagent_lib::run()
}
