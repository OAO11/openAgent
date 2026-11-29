import "@liveagent/ui/i18n/namespaces/projectTools";
import { Skeleton } from "@liveagent/ui/components/ui/skeleton";
import { useLocale } from "@liveagent/ui/i18n/index";
import {
  type ComponentProps,
  createContext,
  type MouseEvent,
  memo,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Components, ExtraProps } from "streamdown";
import { ExternalLinkModal } from "../Markdown";
import { DocumentMarkdown } from "../markdown/DocumentMarkdown";
import {
  classifyWorkspaceMarkdownTarget,
  workspaceMarkdownHeadingSlug,
} from "./workspaceMarkdownAssets";
import { subscribeWorkspaceImage, type WorkspaceImageState } from "./workspaceMarkdownImageCache";

type WorkspaceMarkdownPreviewContextValue = {
  workdir: string;
  markdownPath: string;
  onOpenWorkspacePath?: (path: string) => void;
};

const WorkspaceMarkdownPreviewContext = createContext<WorkspaceMarkdownPreviewContextValue | null>(
  null,
);

function MarkdownImageUnavailable(props: { alt?: string; title?: string }) {
  const { alt, title } = props;
  const { t } = useLocale();
  const reason = t("workspaceFilePreview.imageUnavailable");
  const label = alt?.trim() || title?.trim() || "";
  return (
    <span
      className="text-xs italic text-muted-foreground"
      data-liveagent-markdown-image="text-fallback"
      title={label ? reason : undefined}
    >
      {label || reason}
    </span>
  );
}

function PreviewImage(props: {
  url: string;
  alt?: string;
  title?: string;
  loading?: "lazy" | "eager";
  pending?: boolean;
  onLoad?: () => void;
  onError?: () => void;
}) {
  const { url, alt, title, loading = "lazy", pending, onLoad, onError } = props;
  const [failed, setFailed] = useState(false);
  if (failed) {
    return <MarkdownImageUnavailable alt={alt} title={title} />;
  }
  return (
    <img
      className="my-1 inline-block h-auto max-w-full rounded-md"
      data-liveagent-markdown-image="preview"
      src={url}
      alt={alt ?? ""}
      title={title}
      loading={loading}
      style={pending ? { position: "absolute", visibility: "hidden" } : undefined}
      onLoad={onLoad}
      onError={() => {
        setFailed(true);
        onError?.();
      }}
    />
  );
}

function WorkspacePreviewImage(props: {
  workdir: string;
  path: string;
  alt?: string;
  title?: string;
}) {
  const { workdir, path, alt, title } = props;
  const { t } = useLocale();
  const container = useRef<HTMLSpanElement>(null);
  const terminalError = useRef<WorkspaceImageState | null>(null);
  const [state, setState] = useState<WorkspaceImageState>({ status: "loading" });
  const [visible, setVisible] = useState(false);
  const [imageReady, setImageReady] = useState(false);
  const [geometry, setGeometry] = useState<{ width: number; height: number } | null>(null);
  // Visibility and IPC completion are not image-load completion. Keep the last
  // box through both waits, using a ratio so narrowing the preview also shrinks
  // its reservation instead of leaving a fixed, oversized blank height.
  const reserveGeometry = geometry && !imageReady && state.status !== "error";

  useEffect(() => {
    const element = container.current;
    if (!element) return;
    if (typeof IntersectionObserver === "undefined") {
      setState({ status: "error", reason: "unavailable" });
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry) return;
      if (!entry.isIntersecting) {
        const { width, height } = element.getBoundingClientRect();
        if (width > 0 && height > 0) setGeometry({ width, height });
        setImageReady(false);
        setState((previous) => (previous.status === "loaded" ? { status: "loading" } : previous));
      }
      setVisible(entry.isIntersecting);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible || terminalError.current) return;
    return subscribeWorkspaceImage(workdir, path, (next) => {
      // Budget/size/read errors are terminal for this mounted image, not a
      // visibility-triggered retry loop. Reopening the document permits retry.
      if (next.status === "error") terminalError.current = next;
      setState(next);
    });
  }, [visible, workdir, path]);

  let content: ReactNode;
  if (state.status === "error") {
    content =
      state.reason === "unavailable" ? (
        <MarkdownImageUnavailable alt={alt} title={title} />
      ) : (
        <span role="status" className="text-xs italic text-muted-foreground">
          {alt ? `${alt}: ` : ""}
          {t(
            state.reason === "budget"
              ? "workspaceFilePreview.imageBudgetExceeded"
              : "workspaceFilePreview.imageTooLarge",
          )}
        </span>
      );
  } else if (visible && state.status === "loaded") {
    content = (
      <PreviewImage
        key={state.url}
        url={state.url}
        alt={alt}
        title={title}
        // IPC is already visibility-gated. Do not lazy-defer a hidden image's
        // load event while its previous geometry is reserving the visible box.
        loading="eager"
        pending={Boolean(reserveGeometry)}
        onLoad={() => setImageReady(true)}
        onError={() => {
          setImageReady(true);
          setGeometry(null);
        }}
      />
    );
  } else {
    content = (
      <Skeleton
        render={<span />}
        className="inline-block h-4 w-20 rounded bg-muted align-middle"
        data-liveagent-markdown-image="loading"
      />
    );
  }
  return (
    <span
      ref={container}
      className="inline-block max-w-full"
      style={
        reserveGeometry
          ? {
              position: "relative",
              width: geometry.width,
              aspectRatio: `${geometry.width} / ${geometry.height}`,
            }
          : undefined
      }
      data-workspace-image-path={path}
    >
      {content}
    </span>
  );
}

type MarkdownPreviewImageProps = ComponentProps<"img"> & ExtraProps;

function WorkspaceMarkdownPreviewImage(props: MarkdownPreviewImageProps) {
  const { src, alt, title } = props;
  const context = useContext(WorkspaceMarkdownPreviewContext);
  const target = useMemo(
    () =>
      classifyWorkspaceMarkdownTarget(
        context?.markdownPath ?? "",
        typeof src === "string" ? src : null,
      ),
    [context?.markdownPath, src],
  );
  const altText = typeof alt === "string" ? alt : undefined;
  const titleText = typeof title === "string" ? title : undefined;

  if ((target.kind === "external" && /^https?:/i.test(target.url)) || target.kind === "inline") {
    return <PreviewImage url={target.url} alt={altText} title={titleText} />;
  }
  if (target.kind === "workspace" && context?.workdir) {
    return (
      <WorkspacePreviewImage
        key={JSON.stringify([context.workdir, target.path])}
        workdir={context.workdir}
        path={target.path}
        alt={altText}
        title={titleText}
      />
    );
  }
  return <MarkdownImageUnavailable alt={altText} title={titleText} />;
}

const previewLinkClassName =
  "cursor-pointer appearance-none bg-transparent p-0 text-left font-medium text-primary underline decoration-primary/35 underline-offset-4 transition-colors hover:decoration-primary";

function InertMarkdownLink(props: { children: ReactNode; label?: string }) {
  const { children, label } = props;
  return (
    <span className="text-primary underline decoration-primary/35 underline-offset-4" title={label}>
      {children}
    </span>
  );
}

function scrollToMarkdownHeading(event: MouseEvent<HTMLButtonElement>, fragment: string) {
  const root = event.currentTarget.closest("[data-workspace-markdown-preview]");
  if (!root) return;
  const slug = workspaceMarkdownHeadingSlug(fragment);
  for (const heading of Array.from(root.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6"))) {
    const text = heading.textContent ?? "";
    if (workspaceMarkdownHeadingSlug(text) === slug || text.trim() === fragment.trim()) {
      heading.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
  }
}

type MarkdownPreviewLinkProps = ComponentProps<"a"> & ExtraProps;

function WorkspaceMarkdownPreviewLink(props: MarkdownPreviewLinkProps) {
  const { children, href, title } = props;
  const context = useContext(WorkspaceMarkdownPreviewContext);
  const [confirmingUrl, setConfirmingUrl] = useState<string | null>(null);
  const target = useMemo(
    () =>
      classifyWorkspaceMarkdownTarget(
        context?.markdownPath ?? "",
        typeof href === "string" ? href : null,
      ),
    [context?.markdownPath, href],
  );
  const titleText = typeof title === "string" && title.trim() ? title.trim() : undefined;

  if (target.kind === "external") {
    return (
      <>
        <button
          type="button"
          className={previewLinkClassName}
          title={titleText ?? target.url}
          onClick={() => setConfirmingUrl(target.url)}
        >
          {children}
        </button>
        <ExternalLinkModal
          isOpen={confirmingUrl !== null}
          url={confirmingUrl ?? ""}
          onClose={() => setConfirmingUrl(null)}
          onConfirm={() => {
            const opened = window.open(target.url, "_blank", "noopener,noreferrer");
            if (opened) opened.opener = null;
          }}
        />
      </>
    );
  }

  if (target.kind === "hash") {
    return (
      <button
        type="button"
        className={previewLinkClassName}
        title={titleText}
        onClick={(event) => scrollToMarkdownHeading(event, target.fragment)}
      >
        {children}
      </button>
    );
  }

  if (target.kind === "workspace" && context?.onOpenWorkspacePath) {
    const openWorkspacePath = context.onOpenWorkspacePath;
    return (
      <button
        type="button"
        className={previewLinkClassName}
        title={titleText ?? target.path}
        onClick={() => openWorkspacePath(target.path)}
      >
        {children}
      </button>
    );
  }

  const fallbackLabel =
    titleText ?? (typeof href === "string" && href.trim() ? href.trim() : undefined);
  return <InertMarkdownLink label={fallbackLabel}>{children}</InertMarkdownLink>;
}

const workspaceMarkdownPreviewComponents: Components = {
  img: WorkspaceMarkdownPreviewImage,
  a: WorkspaceMarkdownPreviewLink,
};

type WorkspaceMarkdownPreviewProps = {
  workdir: string;
  markdownPath: string;
  content: string;
  className?: string;
  onOpenWorkspacePath?: (path: string) => void;
};

export const WorkspaceMarkdownPreview = memo(function WorkspaceMarkdownPreview(
  props: WorkspaceMarkdownPreviewProps,
) {
  const { workdir, markdownPath, content, className, onOpenWorkspacePath } = props;
  const contextValue = useMemo(
    () => ({ workdir, markdownPath, onOpenWorkspacePath }),
    [markdownPath, onOpenWorkspacePath, workdir],
  );
  // select-text 覆盖宿主全局的 user-select: none，允许在预览中选中复制文本。
  return (
    <div data-workspace-markdown-preview="" className="select-text">
      <WorkspaceMarkdownPreviewContext.Provider value={contextValue}>
        <DocumentMarkdown
          content={content}
          className={className}
          readOnly
          componentOverrides={workspaceMarkdownPreviewComponents}
          preserveRelativeUrls
        />
      </WorkspaceMarkdownPreviewContext.Provider>
    </div>
  );
});
