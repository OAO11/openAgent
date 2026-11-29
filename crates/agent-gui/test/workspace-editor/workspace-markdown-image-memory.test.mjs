import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { createTsModuleLoader } from "../helpers/load-ts-module.mjs";

async function harness(t) {
  const dom = new JSDOM("<div id='root'></div>");
  const saved = new Map();
  const set = (key, value) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  };
  const observers = new Set();
  class Observer {
    constructor(callback) { this.callback = callback; observers.add(this); }
    observe(target) { this.target = target; }
    disconnect() { observers.delete(this); }
  }
  set("window", dom.window);
  set("document", dom.window.document);
  set("IntersectionObserver", Observer);
  set("IS_REACT_ACT_ENVIRONMENT", true);
  const reads = [], created = [], revoked = [], decoded = [];
  set("URL", class extends URL {
    static createObjectURL(blob) { created.push(blob); return `blob:test-${created.length}`; }
    static revokeObjectURL(url) { revoked.push(url); }
  });
  dom.window.atob = (data) => { decoded.push(data.length); return "abc"; };
  const loader = createTsModuleLoader({ mocks: {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@liveagent/ui/i18n/namespaces/projectTools": {},
    "@liveagent/ui/i18n/hostTranslations": { registerTranslations() {} },
    "@liveagent/ui/i18n/index": { useLocale: () => ({ t: (key) => key }) },
    "@liveagent/ui/components/ui/skeleton": { Skeleton: ({ render: _, ...props }) => React.createElement("span", props) },
    "../../lib/tools/fsBackend": { invokeFs: (command, args) => new Promise((resolve, reject) => reads.push({ command, ...args, resolve, reject })) },
    "../Markdown": { ExternalLinkModal: () => null },
    "../markdown/DocumentMarkdown": { DocumentMarkdown: ({ content, componentOverrides }) => React.createElement("div", {},
      ...JSON.parse(content).map((src, key) => React.createElement(componentOverrides.img, { src, key, alt: `image ${key}` }))) },
  } });
  const { WorkspaceMarkdownPreview } = loader.loadModule("@liveagent/ui/components/workspace-editor/WorkspaceMarkdownPreview.tsx");
  const root = createRoot(document.getElementById("root"));
  let mounted = true;
  const render = async (paths, workdir = "/work") => act(async () => root.render(React.createElement(WorkspaceMarkdownPreview, {
    content: JSON.stringify(paths), workdir, markdownPath: "docs/readme.md",
  })));
  const renderDocuments = async (documents) => act(async () => root.render(React.createElement("div", {},
    ...documents.map((paths, key) => React.createElement(WorkspaceMarkdownPreview, {
      key, content: JSON.stringify(paths), workdir: "/work", markdownPath: "docs/readme.md",
    })))));
  const intersect = async (indexes, visible = true) => act(async () => {
    const list = [...observers];
    for (const i of indexes) list[i]?.callback([{ target: list[i].target, isIntersecting: visible }]);
  });
  const finish = async (index, bytes = 3) => act(async () => reads[index].resolve({ mimeType: "image/png", data: "A".repeat(Math.ceil(bytes / 3) * 4) }));
  const unmount = async () => { if (mounted) { await act(async () => root.unmount()); mounted = false; } };
  t.after(async () => {
    await unmount();
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  return { render, renderDocuments, intersect, finish, unmount, reads, created, revoked, decoded, observers };
}

// jsdom has no layout engine. Model the wrapper's used dimensions from its
// reservation styles, the available width, and explicitly delivered image load
// events. IPC completion intentionally does NOT imply that the image decoded.
function geometryHarness() {
  const wrapper = document.querySelector('[data-workspace-image-path]');
  let viewportWidth = 400;
  let imageWidth = 400;
  let imageHeight = 800;
  const loaded = new WeakSet();
  wrapper.getBoundingClientRect = () => {
    const image = wrapper.querySelector("img");
    const inFlow = image && loaded.has(image) && image.style.position !== "absolute";
    const width = Math.min(parseFloat(wrapper.style.width) || (inFlow ? imageWidth : 80), viewportWidth);
    let height = inFlow ? width * imageHeight / imageWidth + 8 : 16;
    if (wrapper.style.aspectRatio) {
      const [w, h = 1] = wrapper.style.aspectRatio.split("/").map(Number);
      height = Math.max(height, width * h / w);
    }
    height = Math.max(height, parseFloat(wrapper.style.minHeight) || 0);
    return { width, height, top: 0, left: 0, bottom: height, right: width };
  };
  return {
    wrapper,
    height: () => wrapper.getBoundingClientRect().height,
    resize: (width) => { viewportWidth = width; },
    async load(width = 400, height = 800) {
      const image = wrapper.querySelector("img");
      assert.ok(image);
      imageWidth = width;
      imageHeight = height;
      loaded.add(image);
      await act(async () => image.dispatchEvent(new window.Event("load")));
    },
    async error() {
      const image = wrapper.querySelector("img");
      assert.ok(image);
      await act(async () => image.dispatchEvent(new window.Event("error")));
    },
  };
}

test("reentering a large image keeps geometry across delayed IPC and decode until onLoad", async (t) => {
  const h = await harness(t);
  await h.render(["large.png"]);
  const geometry = geometryHarness();
  await h.intersect([0]);
  await h.finish(0);
  await geometry.load();
  assert.equal(geometry.height(), 808);
  await h.intersect([0], false);
  assert.equal(geometry.height(), 808);
  assert.equal(h.revoked.length, 1);
  await h.intersect([0]);
  assert.equal(h.reads.length, 2);
  assert.equal(geometry.height(), 808, "visible does not release the reserved height while IPC is pending");
  await h.finish(1);
  assert.equal(geometry.height(), 808, "a cached ObjectURL is not an image load event");
  assert.equal(geometry.wrapper.querySelector("img").getAttribute("loading"), "eager", "visibility-gated hidden images must still start decoding");
  // The file may change between reads: release the old geometry only when its
  // replacement has actually loaded, then remember that new height on exit.
  await geometry.load(400, 600);
  assert.equal(geometry.height(), 608);
  await h.intersect([0], false);
  assert.equal(geometry.height(), 608);
});

test("a reserved large image shrinks responsively while offscreen and while decoding", async (t) => {
  const h = await harness(t);
  await h.render(["large.png"]);
  const geometry = geometryHarness();
  await h.intersect([0]);
  await h.finish(0);
  await geometry.load();
  await h.intersect([0], false);
  geometry.resize(200);
  assert.equal(geometry.height(), 404, "narrowing the container must not keep an 808px blank box");
  await h.intersect([0]);
  assert.equal(geometry.height(), 404);
  await h.finish(1);
  assert.equal(geometry.height(), 404, "reservation remains responsive until onLoad");
  await geometry.load();
  assert.equal(geometry.height(), 408, "decoded image returns to natural responsive layout");
});

test("decode or IPC errors release a remembered large-image reservation", async (t) => {
  for (const failure of ["decode", "read"]) {
    await t.test(failure, async (t) => {
      const h = await harness(t);
      await h.render(["large.png"]);
      const geometry = geometryHarness();
      await h.intersect([0]);
      await h.finish(0);
      await geometry.load();
      await h.intersect([0], false);
      await h.intersect([0]);
      assert.equal(geometry.height(), 808);
      if (failure === "decode") {
        await h.finish(1);
        assert.equal(geometry.height(), 808);
        await geometry.error();
      } else {
        await act(async () => h.reads[1].reject(new Error("read failed")));
      }
      assert.equal(geometry.height(), 16, "an error fallback must not retain the tall reservation");
      assert.ok(document.querySelector('[data-liveagent-markdown-image="text-fallback"]'));
    });
  }
});

test("separate documents share the two-read queue and revoke all loaded URLs on unmount", async (t) => {
  const h = await harness(t);
  await h.renderDocuments([["shared.png", "a.png"], ["shared.png", "b.png"]]);
  await h.intersect([0, 1, 2, 3]);
  assert.equal(h.reads.length, 2, "queue and deduplication are not per document");
  await h.finish(0);
  assert.equal(h.reads.length, 3);
  await h.finish(1);
  await h.finish(2);
  assert.equal(h.created.length, 3);
  await h.unmount();
  assert.equal(h.revoked.length, 3);
});

test("leaving and reentering during IPC shares the pending read; read errors do not retry", async (t) => {
  const h = await harness(t);
  await h.render(["a.png"]);
  await h.intersect([0]);
  await h.intersect([0], false);
  await h.intersect([0]);
  assert.equal(h.reads.length, 1);
  await act(async () => h.reads[0].reject(new Error("unavailable")));
  await h.intersect([0], false);
  await h.intersect([0]);
  assert.equal(h.reads.length, 1);
  assert.equal(h.created.length, 0);
  assert.ok(document.querySelector('[data-liveagent-markdown-image="text-fallback"]'));
});

test("100 local images do not read before intersection; shared queue admits only two", async (t) => {
  const h = await harness(t);
  await h.render(Array.from({ length: 100 }, (_, i) => `image-${i}.png`));
  assert.equal(h.reads.length, 0, "mount must not call invokeFs for offscreen images");
  await h.intersect([0, 1, 2, 3]);
  assert.equal(h.reads.length, 2);
  await h.finish(0);
  assert.equal(h.reads.length, 3);
  await h.intersect([3], false);
  await h.finish(1);
  assert.equal(h.reads.length, 3, "offscreen queued work must be cancelled");
  await h.finish(2);
});

test("canonical duplicate paths share one read and URL until the last visible reference leaves", async (t) => {
  const h = await harness(t);
  await h.render(["./a.png", "nested/../a.png"]);
  await h.intersect([0, 1]);
  assert.equal(h.reads.length, 1);
  assert.equal(h.reads[0].path, "docs/a.png");
  await h.finish(0);
  assert.equal(h.created.length, 1);
  assert.equal(document.querySelectorAll("img[src='blob:test-1']").length, 2);
  await h.intersect([0], false);
  assert.equal(h.revoked.length, 0);
  await h.intersect([1], false);
  assert.deepEqual(h.revoked, ["blob:test-1"]);
});

test("unmount cancels queued work and discards late responses without decoding", async (t) => {
  const h = await harness(t);
  await h.render(["a.png", "b.png", "c.png"]);
  await h.intersect([0, 1, 2]);
  await h.unmount();
  await h.finish(0);
  await h.finish(1);
  assert.equal(h.reads.length, 2);
  assert.equal(h.created.length, 0);
  assert.equal(h.decoded.length, 0);
  assert.equal(h.observers.size, 0);
});

test("64 MiB URL budget rejects before decoding and does not retry on visibility churn", async (t) => {
  const h = await harness(t);
  await h.render(["a.png", "b.png", "c.png", "d.png"]);
  await h.intersect([0, 1, 2]);
  await h.finish(0, 24 * 1024 * 1024);
  await h.finish(1, 24 * 1024 * 1024);
  await h.finish(2, 24 * 1024 * 1024);
  assert.equal(h.created.length, 2, "72 MiB cannot be retained in a 64 MiB pool");
  assert.equal(h.decoded.length, 2, "budget check precedes atob and Blob");
  assert.match(document.body.textContent, /workspaceFilePreview.imageBudgetExceeded/);
  await h.intersect([2], false);
  await h.intersect([2]);
  assert.equal(h.reads.length, 3, "budget errors are terminal for this mount");
  await h.intersect([0], false);
  await h.intersect([3]);
  await h.finish(3, 24 * 1024 * 1024);
  assert.equal(h.created.length, 3, "leaving the viewport releases budget");
});

test("25 MiB single image ceiling rejects before decoding", async (t) => {
  const h = await harness(t);
  await h.render(["huge.png"]);
  await h.intersect([0]);
  await h.finish(0, 26 * 1024 * 1024);
  assert.equal(h.created.length, 0);
  assert.equal(h.decoded.length, 0);
  assert.match(document.body.textContent, /workspaceFilePreview.imageTooLarge/);
});

test("changing workdir never reuses another workspace's URL and releases the old URL", async (t) => {
  const h = await harness(t);
  await h.render(["a.png"]);
  await h.intersect([0]);
  await h.finish(0);
  await h.render(["a.png"], "/other");
  await h.intersect([0]);
  assert.equal(h.reads.length, 2);
  assert.equal(h.reads[1].workdir, "/other");
  assert.deepEqual(h.revoked, ["blob:test-1"]);
  await h.finish(1);
});
