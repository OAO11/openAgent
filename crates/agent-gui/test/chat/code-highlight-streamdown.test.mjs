import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Streamdown } from "streamdown";
import { code as realCode } from "@streamdown/code";
import { JSDOM } from "jsdom";
import { createTsModuleLoader } from "../helpers/load-ts-module.mjs";

const { createThrottledCodePlugin } = createTsModuleLoader().loadModule("@liveagent/ui/lib/markdownCodeHighlight.ts");
const source = (marker) => `//${"s".repeat(97)}\n` + `const marker = "${marker}";\n`.padEnd(100, " ") + `//${"e".repeat(98)}`;
const textOf = (result) => result.tokens.map((line) => line.map((token) => token.content).join("")).join("\n");
const options = (code) => ({ code, language: "typescript", themes: ["github-light", "github-dark"] });
const highlight = (plugin, code) => new Promise((resolve) => {
  const immediate = plugin.highlight(options(code), resolve);
  if (immediate) resolve(immediate);
});

test("real Shiki and Streamdown display distinct middles even when upstream's cache collides", async (t) => {
  const a = source("ALPHA"), b = source("BRAVO");
  const plugin = createThrottledCodePlugin(realCode);
  assert.equal(textOf(await highlight(plugin, a)), a);
  assert.equal(textOf(await highlight(plugin, b)), b, "upstream tokens must not replace another block's text");

  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost/" });
  const saved = new Map();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  await act(async () => {
    root.render(React.createElement(Streamdown, { mode: "static", plugins: { code: plugin } }, `\`\`\`typescript\n${a}\n\`\`\`\n\n\`\`\`typescript\n${b}\n\`\`\``));
  });
  const blocks = [...document.querySelectorAll("pre code")];
  assert.equal(blocks.length, 2);
  assert.match(blocks[0].textContent, /ALPHA/);
  assert.doesNotMatch(blocks[0].textContent, /BRAVO/);
  assert.match(blocks[1].textContent, /BRAVO/);
  assert.doesNotMatch(blocks[1].textContent, /ALPHA/);
});
