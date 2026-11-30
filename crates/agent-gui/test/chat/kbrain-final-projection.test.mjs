import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "../helpers/load-ts-module.mjs";

const loader = createTsModuleLoader();
const { runKBrainTurn } = loader.loadModule("src/lib/kbrain/turn.ts");
const { buildUiMessages } = loader.loadModule("src/lib/chat/messages/uiMessages.ts");
const { resolveAssistantTurnLayout } = loader.loadModule("@liveagent/ui/components/chat/assistant-bubble/assistantBubbleUtils.ts");
const { restoreUnpersistedReply } = loader.loadModule("src/lib/kbrain/unpersistedReply.ts");
const { mergeUnacceptedKBrainInputs } = loader.loadModule("src/lib/kbrain/historySync.ts");
const { createConversationStateFromContext } = loader.loadModule("src/lib/chat/conversation/conversationState.ts");
const call = { id: "read-1", name: "Read", arguments: { path: "README.md" } };
const prefix = [
  ["assistant.text.delta", { text: "I will check." }],
  ["tool.call", { tool_call: call }],
  ["tool.result", { tool_result: { id: call.id, name: call.name, output: "file contents" } }],
];
const snapshot = (text, extra = {}) => ["assistant.message.created", {
  id: "final", role: "assistant", content: text ? [{ type: "text", text }] : [], ...extra,
}];
let sequence = 0;
async function run(events) {
  return runKBrainTurn({
    baseUrl: "http://fixture.invalid", conversationId: `projection-${++sequence}`, sessionId: "frontend",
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
const layoutOf = (reply) => resolveAssistantTurnLayout(buildUiMessages([reply]).at(-1).rounds, { live: false });

for (const streamed of [true, false]) {
  test(`final conclusion stays after tools (${streamed ? "delta and snapshot" : "snapshot only"})`, async () => {
    const reply = await run([...prefix, ...(streamed ? [["assistant.text.delta", { text: "Found the cause." }]] : []), snapshot("Found the cause."), ["run.completed", {}]]);
    assert.equal(reply.stopReason, "stop");
    assert.deepEqual(reply.content.map((part) => part.type), ["text", "toolCall", "text"]);
    const layout = layoutOf(reply);
    assert.equal(layout.answer.map((entry) => entry.block.text ?? "").join(""), "Found the cause.");
    assert.equal(textOf(reply.content), "I will check.Found the cause.");
  });
}

test("multiple tool rounds preserve prose boundaries and reconcile a partial final snapshot", async () => {
  const reply = await run([...prefix,
    ["assistant.text.delta", { text: "Checking a second file." }],
    ["tool.call", { tool_call: { ...call, id: "read-2" } }],
    ["tool.result", { tool_result: { id: "read-2", name: "Read", output: "second" } }],
    ["assistant.text.delta", { text: "Found" }], snapshot("Found the cause."), ["run.completed", {}],
  ]);
  assert.deepEqual(reply.content.map((part) => part.type), ["text", "toolCall", "text", "toolCall", "text"]);
  assert.equal(layoutOf(reply).answer[0].block.text, "Found the cause.");
});

for (const ending of [[], [snapshot("")]]) {
  test(`commentary and tools cannot conceal a missing final (${ending.length ? "empty snapshot" : "no snapshot"})`, async () => {
    const reply = await run([...prefix, ...ending, ["run.completed", {}]]);
    assert.equal(reply.stopReason, "error");
    assert.match(reply.errorMessage, /without.*(final|assistant result)/i);
    assert.equal(textOf(reply.content), "I will check.");
  });
}

test("completed preserves length and structured error outcomes", async () => {
  const limited = await run([snapshot("Partial", { stop_reason: "length" }), ["run.completed", {}]]);
  assert.equal(limited.stopReason, "length");
  const failed = await run([snapshot("Partial", { stop_reason: "error", error: "connection lost", error_detail: { kind: "connection_lost" } }), ["run.completed", {}]]);
  assert.equal(failed.stopReason, "error");
  assert.equal(failed.errorMessage, "connection lost");
  assert.equal(failed.errorDetail.kind, "connection_lost");
});

test("short answers, image-only results and user cancellation remain valid", async () => {
  assert.equal((await run([["assistant.text.delta", { text: "OK" }], ["run.completed", {}]])).stopReason, "stop");
  const image = await run([
    ["tool.call", { tool_call: { id: "image", name: "Image", arguments: {} } }],
    ["tool.result", { tool_result: { id: "image", name: "Image", output: "", content: [{ type: "image", image_url: "data:image/png;base64,aW1hZ2U=", mime_type: "image/png" }] } }],
    snapshot(""), ["run.completed", {}],
  ]);
  assert.equal(image.stopReason, "stop");
  const cancelled = await run([...prefix, ["run.cancelled", { cancel_reason: "user" }]]);
  assert.equal(cancelled.stopReason, "aborted");
  assert.equal(cancelled.errorMessage, undefined);
});

test("thinking alone is not a completed answer", async () => {
  const reply = await run([["assistant.thinking.delta", { text: "Let me think" }], ["run.completed", {}]]);
  assert.equal(reply.stopReason, "error");
});

function historyFixture(id) {
  const user = { id, role: "user", content: "check", timestamp: 1 };
  const assistant = { role: "assistant", id: `preamble-${id}`, content: [{ type: "text", text: "I will check." }, { type: "toolCall", ...call }], stopReason: "toolUse", timestamp: 2 };
  const result = { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "file contents" }], timestamp: 3 };
  const state = () => createConversationStateFromContext({ messages: [user, assistant, result] });
  const window = { conversation: { id }, segments: [{ messages: [user, assistant, result] }] };
  return { user, assistant, result, state, window };
}
const visibleText = (state) => state.transcript.items.flatMap((item) => item.rounds ?? []).flatMap((round) => round.blocks).filter((block) => block.kind === "text").map((block) => block.text).join("");

test("stale history cannot erase a final conclusion; overlay is render-only and converges", async () => {
  const fixture = historyFixture("stale-success");
  const reply = await run([...prefix, snapshot("Found the cause."), ["run.completed", {}]]);
  restoreUnpersistedReply(fixture.window, reply);
  for (let read = 0; read < 2; read++) {
    const merged = mergeUnacceptedKBrainInputs("stale-success", fixture.state());
    assert.equal(visibleText(merged), "I will check.Found the cause.");
    assert.equal(merged.segments[0].messages.length, 3, "render overlay must not enter model context");
    assert.equal(merged.transcript.items.flatMap((item) => item.rounds ?? []).flatMap((round) => round.blocks).filter((block) => block.kind === "tool").length, 1);
  }
  const persistedFinal = { ...reply, content: [{ type: "text", text: "Found the cause." }] };
  const fresh = createConversationStateFromContext({ messages: [fixture.user, fixture.assistant, fixture.result, persistedFinal] });
  assert.equal(visibleText(mergeUnacceptedKBrainInputs("stale-success", fresh)), "I will check.Found the cause.");
});

test("a failure after tools survives a stale history read without duplicating commentary or calls", async () => {
  const fixture = historyFixture("stale-error");
  const reply = await run([...prefix, ["run.failed", { error: "unexpected EOF" }]]);
  restoreUnpersistedReply(fixture.window, reply);
  const merged = mergeUnacceptedKBrainInputs("stale-error", fixture.state());
  assert.equal(visibleText(merged), "I will check.");
  const rounds = merged.transcript.items.flatMap((item) => item.rounds ?? []);
  assert.ok(rounds.some((round) => round.meta?.errorMessage === "unexpected EOF"));
  assert.equal(merged.segments[0].messages.length, 3);
});
