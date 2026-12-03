import assert from "node:assert/strict";
import test from "node:test";
import { createDomTestEnv } from "../helpers/dom-test-env.mjs";

const inheritLabel = "继承默认档位";
const inheritHint = "使用主会话本轮的思考强度。";

async function setup(initialReasoning) {
  const env = await createDomTestEnv({ mocks: {
    "@liveagent/ui/components/IconSet": new Proxy({}, { get: () => () => null }),
    "@liveagent/ui/i18n/index": { useLocale: () => ({ t: key => ({
      "settings.agentsInheritReasoning": inheritLabel,
      "settings.agentsInheritReasoningHint": inheritHint,
      "settings.save": "保存",
    })[key] ?? key }) },
  } });
  const { AgentPromptTemplateModal } = env.loadModule("@liveagent/ui/pages/settings/AgentPromptTemplateModal.tsx");
  const root = env.createRoot(document.body.appendChild(document.createElement("div")));
  const saved = [];
  await env.act(async () => root.render(env.React.createElement(AgentPromptTemplateModal, {
    initialData: { id: "review", name: "审查", prompt: "审查代码", enabled: false, roleEnabled: true, roleReasoning: initialReasoning },
    providers: [], onSave: value => saved.push(value), onClose() {},
  })));
  return {
    env, saved,
    trigger: () => document.getElementById("agent-template-reasoning"),
    save: async () => env.act(async () => [...document.querySelectorAll("button")].find(button => button.textContent === "保存").click()),
    cleanup: async () => { await env.act(async () => root.unmount()); env.cleanup(); },
  };
}

test("an inherited role displays its translated selection before opening the dropdown and saves no override", async () => {
  const view = await setup(undefined);
  try {
    assert.equal(view.trigger().textContent, inheritLabel);
    assert.ok(document.body.textContent.includes(inheritHint));
    await view.save();
    assert.equal(view.saved.length, 1);
    assert.equal(view.saved[0].roleReasoning, undefined);
  } finally { await view.cleanup(); }
});

test("an explicit role effort can be changed back to parent inheritance", async () => {
  const view = await setup("high");
  try {
    assert.equal(view.trigger().textContent, "high");
    await view.save();
    assert.equal(view.saved[0].roleReasoning, "high");
    await view.env.act(async () => view.trigger().click());
    const inherit = [...document.querySelectorAll('[role="option"]')].find(option => option.textContent === inheritLabel);
    assert.ok(inherit);
    await view.env.act(async () => inherit.click());
    assert.equal(view.trigger().textContent, inheritLabel);
    await view.save();
    assert.equal(view.saved[1].roleReasoning, undefined);
  } finally { await view.cleanup(); }
});
