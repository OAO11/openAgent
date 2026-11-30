import assert from "node:assert/strict";
import test from "node:test";
import { createDomTestEnv } from "../helpers/dom-test-env.mjs";

let locale = "en-US";
let sharedMessage = () => undefined;
const t = (key) => sharedMessage(key, locale) ?? key;
const EmptyIcon = () => null;
const env = await createDomTestEnv({ mocks: {
  "@liveagent/ui/components/Markdown": { Markdown: ({ content }) => env.React.createElement("div", {}, content) },
  "@liveagent/ui/i18n/index": { useLocale: () => ({ locale, t }) },
  "../../i18n/index": { useLocale: () => ({ locale, t }) },
  "../IconSet": new Proxy({}, { get: () => EmptyIcon }),
  "../../IconSet": new Proxy({}, { get: () => EmptyIcon }),
} });
({ sharedMessage } = env.loadModule("@liveagent/ui/i18n/hostTranslations.ts"));
const { AssistantTurnContent } = env.loadModule("@liveagent/ui/components/chat/assistant-bubble/RoundContent.tsx");
const { React, act, createRoot } = env;
test.after(() => env.cleanup());

for (const lang of ["en-US", "zh-CN"]) {
  test(`length-limited replies show a localized continuation notice (${lang})`, () => {
    locale = lang;
    const host = document.createElement("div");
    const root = createRoot(host);
    const render = (stopReason, blocks = [{ kind: "text", id: "text-0", text: "Partial reply" }]) => act(() => root.render(React.createElement(AssistantTurnContent, {
      rounds: [{ round: 1, key: "r1", blocks, meta: { stopReason } }], isLive: false,
    })));
    try {
      render("length");
      const notice = host.querySelector("[data-generation-limit]");
      assert.ok(notice, "truncated output must not silently look complete");
      assert.match(notice.textContent, lang === "zh-CN" ? /输出.*上限.*继续/ : /output limit.*continue/i);
      assert.equal(host.querySelector("[data-turn-error]"), null, "length is not a network error");
      assert.ok(host.textContent.includes("Partial reply"));
      for (const reason of ["stop", "aborted", "error"]) {
        render(reason);
        assert.equal(host.querySelector("[data-generation-limit]"), null);
      }
      render("length", []);
      assert.ok(host.querySelector("[data-generation-limit]"), "empty truncated output still needs an explanation");
    } finally { act(() => root.unmount()); }
  });
}
