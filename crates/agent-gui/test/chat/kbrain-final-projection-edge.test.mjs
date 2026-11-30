import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "../helpers/load-ts-module.mjs";

const loader = createTsModuleLoader();
const { runKBrainTurn } = loader.loadModule("src/lib/kbrain/turn.ts");
const { restoreUnpersistedReply } = loader.loadModule("src/lib/kbrain/unpersistedReply.ts");
const { mergeUnacceptedKBrainInputs } = loader.loadModule("src/lib/kbrain/historySync.ts");
const { createConversationStateFromContext, buildRequestContext } = loader.loadModule("src/lib/chat/conversation/conversationState.ts");
let sequence = 0;
const call = (id) => ({ id, name: "Read", arguments: { path: id } });
const snapshot = (id, text, tool_calls = [], extra = {}) => ["assistant.message.created", {
  id, role: "assistant", content: text ? [{ type: "text", text }] : [], tool_calls, ...extra,
}];
const result = (id, extra = {}) => ["tool.result", { tool_result: { id, name: "Read", output: "contents", ...extra } }];
const text = (value) => ["assistant.text.delta", { text: value }];
const thinking = (value) => ["assistant.thinking.delta", { text: value }];
async function run(events) {
  return runKBrainTurn({
    baseUrl: "http://edge.invalid", conversationId: `edge-${++sequence}`, sessionId: "frontend",
    model: { provider: "fixture", model: "test" }, prompt: "check", context: { messages: [] },
    signal: new AbortController().signal, onTextDelta() {}, onThinkingDelta() {}, onToolCall() {}, onToolResult() {},
    fetch: async (url) => {
      const path = new URL(url).pathname;
      if (path === "/v1/sessions") return Response.json({ id: "s" });
      if (path.endsWith("/runs")) return Response.json({ version: "kbrain.agent.v1", conversation_id: "s", run_id: "r", accepted_seq: 1 });
      if (path.endsWith("/events")) return new Response(events.map(([type, payload], index) =>
        `data: ${JSON.stringify({ version: "kbrain.agent.v1", conversation_id: "s", run_id: "r", seq: index + 2, type, payload })}\n\n`,
      ).join(""), { headers: { "Content-Type": "text/event-stream" } });
      return Response.json({});
    },
  });
}
const textOf = (content) => content.filter((part) => part.type === "text").map((part) => part.text).join("");
const roundsOf = (state) => state.transcript.items.flatMap((item) => item.rounds ?? []);
const visibleText = (state) => roundsOf(state).flatMap((round) => round.blocks).filter((part) => part.kind === "text").map((part) => part.text).join("");
const user = (id) => ({ role: "user", id, content: "check", timestamp: 1 });
const assistant = (content, extra = {}) => ({ role: "assistant", content, stopReason: "stop", timestamp: 2, ...extra });
const stateOf = (messages) => createConversationStateFromContext({ messages });
const windowOf = (messages, conversationId = messages[0]?.id) => ({ conversation: { id: conversationId }, segments: [{ messages }] });

for (const snapshotFirst of [true, false]) {
  test(`tool-bearing snapshot reconciles its own prose (${snapshotFirst ? "before" : "after"} tool.call)`, async () => {
    const c = call("a");
    const created = snapshot("tool-message", "Check file.", [c]);
    const tool = ["tool.call", { tool_call: c }];
    const reply = await run([thinking("Plan"), text("Check"), ...(snapshotFirst ? [created, tool] : [tool, created]), result("a"),
      thinking("Conclude"), text("OK"), snapshot("final", "OK"), ["run.completed", {}]]);
    assert.deepEqual(reply.content.map((part) => part.type), ["thinking", "text", "toolCall", "thinking", "text"]);
    assert.equal(textOf(reply.content), "Check file.OK");
    assert.equal(reply.stopReason, "stop");
  });
}

test("repeated prose in two model calls is not deduplicated across tool boundaries", async () => {
  const c = call("repeat");
  const reply = await run([text("OK"), snapshot("first", "OK", [c]), ["tool.call", { tool_call: c }], result(c.id),
    text("OK"), snapshot("last", "OK"), ["run.completed", {}]]);
  assert.deepEqual(reply.content.map((part) => part.type), ["text", "toolCall", "text"]);
  assert.equal(textOf(reply.content), "OKOK");
});

test("a refused tool cannot serve as a final answer", async () => {
  const c = call("refused");
  const reply = await run([text("I will inspect."), ["tool.call", { tool_call: c }], result(c.id, { failed: true, output: "Permission denied" }), ["run.completed", {}]]);
  assert.equal(reply.stopReason, "error");
  assert.match(reply.errorMessage, /without.*final/i);
});

test("an unsettled ordinary tool is not evidence of a successful final answer", async () => {
  const reply = await run([text("I will inspect."), ["tool.call", { tool_call: call("unfinished") }], ["run.completed", {}]]);
  assert.equal(reply.stopReason, "error");
});

test("failed image results do not hide missing final text", async () => {
  const reply = await run([["tool.call", { tool_call: { id: "image", name: "Image", arguments: {} } }],
    ["tool.result", { tool_result: { id: "image", name: "Image", failed: true, output: "failed", content: [{ type: "image", image_url: "https://example.invalid/image.png" }] } }],
    ["run.completed", {}]]);
  assert.equal(reply.stopReason, "error");
});

test("whitespace after tools and reasoning are not final prose", async () => {
  const c = call("whitespace");
  const reply = await run([text("Checking"), ["tool.call", { tool_call: c }], result(c.id), thinking("Still thinking"), text(" \n"), ["run.completed", {}]]);
  assert.equal(reply.stopReason, "error");
});

test("synthetic failure recovery stays render-only, including the first model call", () => {
  const u = user("edge-first-error");
  const stored = assistant([], { id: "assistant-error-edge", stopReason: "error", errorMessage: "unexpected EOF" });
  const reply = assistant([{ type: "text", text: "Partial answer" }], { stopReason: "error", errorMessage: "unexpected EOF" });
  const window = windowOf([u, stored]);
  const restored = restoreUnpersistedReply(window, reply);
  assert.equal(restored.window, window, "recovery must not rewrite authoritative history");
  const merged = mergeUnacceptedKBrainInputs("edge-first-error", stateOf([u, stored]));
  assert.equal(visibleText(merged), "Partial answer");
  assert.deepEqual(merged.segments[0].messages[1].content, []);
  assert.equal(roundsOf(merged).filter((round) => round.meta?.errorMessage).length, 1, "error is shown once");
});

test("a stale read after a newer user anchors the old conclusion to the original user", () => {
  const first = user("edge-old-user");
  const newer = user("edge-new-user");
  const reply = assistant([{ type: "text", text: "Old conclusion" }]);
  restoreUnpersistedReply(windowOf([first, newer], "edge-anchor"), reply, first.id);
  const merged = mergeUnacceptedKBrainInputs("edge-anchor", stateOf([first, newer]));
  assert.equal(merged.transcript.items.at(-1).kind, "user", "old conclusion must not answer newer user");
  assert.equal(visibleText(merged), "Old conclusion");
});

test("multiple failed turns retain their own error and partial text on refresh", () => {
  const users = [user("edge-failure-1"), user("edge-failure-2")];
  for (const [index, u] of users.entries()) {
    restoreUnpersistedReply(windowOf([u], "edge-errors"), assistant([{ type: "text", text: `partial-${index}` }], { stopReason: "error", errorMessage: `error-${index}` }));
  }
  const state = stateOf(users);
  const merged = mergeUnacceptedKBrainInputs("edge-errors", state);
  assert.equal(visibleText(merged), "partial-0partial-1");
  assert.deepEqual(roundsOf(merged).map((round) => round.meta?.errorMessage).filter(Boolean), ["error-0", "error-1"]);
  assert.equal(merged.segments, state.segments);
  assert.equal(visibleText(mergeUnacceptedKBrainInputs("edge-errors", merged)), "partial-0partial-1", "merge is idempotent");
});

test("remote image-only results are valid and do not need final prose", async () => {
  const reply = await run([["tool.call", { tool_call: { id: "remote", name: "Image", arguments: {} } }],
    ["tool.result", { tool_result: { id: "remote", name: "Image", output: "", content: [{ type: "image", image_url: "https://example.invalid/image.png" }] } }],
    ["run.completed", {}]]);
  assert.equal(reply.stopReason, "stop");
});

test("inspection screenshots and earlier image deliveries cannot conceal a missing conclusion", async () => {
  const image = { type: "image", image_url: "data:image/png;base64,aW1hZ2U=", mime_type: "image/png" };
  for (const earlierImage of [false, true]) {
    const name = earlierImage ? "Image" : "computer_exec";
    const events = [
      ["tool.call", { tool_call: { id: "picture", name, arguments: {} } }],
      ["tool.result", { tool_result: { id: "picture", name, output: "Inspection screenshot", content: [image] } }],
      ...(earlierImage ? [["tool.call", { tool_call: call("later") }], result("later")] : []),
      snapshot("final", ""), ["run.completed", {}],
    ];
    assert.equal((await run(events)).stopReason, "error");
  }
});

test("unaccepted new inputs do not erase earlier render-only conclusions", () => {
  const { protectKBrainInput } = loader.loadModule("src/lib/kbrain/historySync.ts");
  const u = user("edge-before-rejected");
  const reply = assistant([{ type: "text", text: "Preserved" }]);
  restoreUnpersistedReply(windowOf([u], "edge-rejected"), reply);
  const release = protectKBrainInput("edge-rejected", user("edge-rejected-input"));
  try {
    const merged = mergeUnacceptedKBrainInputs("edge-rejected", stateOf([u]));
    assert.equal(visibleText(merged), "Preserved");
    assert.equal(merged.transcript.items.at(-1).kind, "user");
    assert.ok(!JSON.stringify(buildRequestContext(merged)).includes("Preserved"));
  } finally { release(); }
});

test("corrected persisted commentary does not erase the unpersisted final after its tool", () => {
  const u = user("edge-revised-commentary");
  const c = { type: "toolCall", ...call("revised") };
  const before = assistant([{ type: "text", text: "Checking the file." }, c], { stopReason: "toolUse" });
  const reply = assistant([{ type: "text", text: "I will check." }, c, { type: "text", text: "Done." }]);
  restoreUnpersistedReply(windowOf([u, before]), reply);
  const merged = mergeUnacceptedKBrainInputs(u.id, stateOf([u, before]));
  assert.equal(visibleText(merged), "Checking the file.Done.");
  assert.ok(!JSON.stringify(buildRequestContext(merged)).includes("Done."));
});

test("history persistence catches up without duplicating final text or tools", () => {
  const u = user("edge-converge");
  const c = { type: "toolCall", ...call("persisted") };
  const before = assistant([{ type: "text", text: "Check." }, c], { stopReason: "toolUse" });
  const reply = assistant([...before.content, { type: "text", text: "Done." }]);
  restoreUnpersistedReply(windowOf([u, before]), reply);
  const partial = stateOf([u, before, assistant([{ type: "text", text: "Do" }], { stopReason: "toolUse" })]);
  assert.equal(visibleText(mergeUnacceptedKBrainInputs("edge-converge", partial)), "Check.Done.");
  const fresh = stateOf([u, before, assistant([{ type: "text", text: "Done." }])]);
  const merged = mergeUnacceptedKBrainInputs("edge-converge", fresh);
  assert.equal(visibleText(merged), "Check.Done.");
  assert.equal(roundsOf(merged).flatMap((round) => round.blocks).filter((part) => part.kind === "tool").length, 1);
});
