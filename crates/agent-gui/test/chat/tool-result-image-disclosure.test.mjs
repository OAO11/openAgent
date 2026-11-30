import assert from "node:assert/strict";
import test from "node:test";
import { createDomTestEnv } from "../helpers/dom-test-env.mjs";

const env = await createDomTestEnv({
  mocks: {
    "@liveagent/adapters/assistantBubble": { deferLargeToolImages: true },
    "@liveagent/ui/i18n/index": { useLocale: () => ({ t: (key) => key }) },
    "@liveagent/ui/components/chat/ImagePreview": { ImagePreview: () => "viewer" },
    "@liveagent/ui/components/chat/ImagePreviewMenu": {
      ImagePreviewContextMenu: ({ trigger }) => trigger,
      ImagePreviewActionFeedback: () => null,
    },
    "@liveagent/ui/lib/providers/proxy": {},
    "./assistantBubbleUtils": {},
    "../../IconSet": new Proxy({}, { get: () => () => null }),
  },
});
const { act, React, createRoot } = env;
const { ToolResultImagePreview } = env.loadModule(
  "@liveagent/ui/components/chat/assistant-bubble/ToolImages.tsx",
);

test("large result waits for activation without reading its payload; replacement waits again", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  let reads = 0;
  const image = { mimeType: "image/png", get data() { reads++; return "AAAA"; } };
  function render(source, sizeBytes, readOnly = false) {
    act(() => root.render(React.createElement(ToolResultImagePreview, {
      id: "same-slot", alt: "diagram", image: source, sizeBytes, readOnly,
    })));
  }
  try {
    const limit = 2 * 1024 * 1024;
    render(image, limit + 1);
    assert.equal(reads, 0);
    assert.equal(container.querySelector("img"), null);
    const button = container.querySelector("button");
    assert.equal(button.getAttribute("aria-label"), "chat.image.load diagram");
    act(() => button.click());
    const img = container.querySelector("img");
    assert.equal(img.getAttribute("src"), "data:image/png;base64,AAAA");
    act(() => img.dispatchEvent(new window.Event("load")));
    act(() => container.querySelector("button").click());
    assert.ok(container.textContent.includes("viewer"));

    const replacement = { mimeType: "image/png", data: "BBBB" };
    render(replacement, limit + 1);
    assert.equal(container.querySelector("img"), null);
    assert.ok(!container.textContent.includes("viewer"));
    render(replacement, limit + 1, true);
    assert.equal(container.querySelector("img").alt, "diagram");
    render(replacement, limit);
    assert.equal(container.querySelector("img").alt, "diagram");
  } finally {
    act(() => root.unmount());
  }
});

test.after(() => env.cleanup());
