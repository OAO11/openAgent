import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "../helpers/load-ts-module.mjs";
const loader = createTsModuleLoader();
const { restoreUnpersistedReply } = loader.loadModule("src/lib/kbrain/unpersistedReply.ts");
const { mergeUnacceptedKBrainInputs } = loader.loadModule("src/lib/kbrain/historySync.ts");
const { createConversationStateFromContext } = loader.loadModule("src/lib/chat/conversation/conversationState.ts");
const user = { role: "user", id: "shared-user-id", content: "check", timestamp: 1 };
const reply = { role: "assistant", content: [{ type: "text", text: "Private conclusion" }], stopReason: "stop", timestamp: 2 };
const state = () => createConversationStateFromContext({ messages: [user] });
const visible = (value) => value.transcript.items.flatMap((item) => item.rounds ?? []).flatMap((round) => round.blocks).filter((block) => block.kind === "text").map((block) => block.text).join("");

test("recovery isolates identical user IDs in different conversations", () => {
  restoreUnpersistedReply({ conversation: { id: "scope-a" }, segments: [{ messages: [user] }] }, reply);
  assert.equal(visible(mergeUnacceptedKBrainInputs("scope-a", state())), "Private conclusion");
  assert.equal(visible(mergeUnacceptedKBrainInputs("scope-b", state())), "");
});

test("a window starting after the user anchors recovery from full active context", () => {
  restoreUnpersistedReply({ conversation: { id: "paged" }, segments: [{ messages: [] }], activeSegment: { messages: [user] } }, reply);
  assert.equal(visible(mergeUnacceptedKBrainInputs("paged", state())), "Private conclusion");
});

test("a paged transcript without its user retains the visible turn's conclusion", () => {
  const preamble = { ...reply, content: [{ type: "text", text: "Checking." }, { type: "toolCall", id: "read", name: "Read", arguments: {} }], stopReason: "toolUse" };
  const projected = { ...reply, content: [...preamble.content, { type: "text", text: "Private conclusion" }] };
  const full = createConversationStateFromContext({ messages: [user, preamble] });
  const paged = { ...full, transcript: { ...full.transcript, items: full.transcript.items.filter((item) => item.kind !== "user"), oldestMessageOffset: 1 } };
  restoreUnpersistedReply({ conversation: { id: "hidden-user" }, segments: [{ messages: [preamble] }], activeSegment: { messages: [user, preamble] } }, projected, user.id);
  const merged = mergeUnacceptedKBrainInputs("hidden-user", paged);
  assert.equal(visible(merged), "Checking.Private conclusion");
  assert.equal(merged.segments, paged.segments);
  assert.equal(merged.transcript.items.some((item) => item.kind === "user"), false);
});

const { createAssistantProjection } = loader.loadModule("src/lib/kbrain/assistantProjection.ts");
test("distinct model message snapshots preserve output-limit continuation without tools", () => {
  const projection = createAssistantProjection();
  projection.appendText("First part");
  projection.snapshot({ id: "m1", content: [{ type: "text", text: "First part" }], stop_reason: "length" }, []);
  projection.appendText("\n\n");
  projection.appendText("Second");
  projection.snapshot({ id: "m2", content: [{ type: "text", text: "Second part" }], stop_reason: "stop" }, []);
  assert.equal(projection.content.filter((part) => part.type === "text").map((part) => part.text).join(""), "First part\n\nSecond part");
});

for (const partial of [false, true]) {
  for (const usageBoundary of [false, true]) {
    test(`final-only snapshot preserves continuation (partial=${partial}, usage=${usageBoundary})`, () => {
      const projection = createAssistantProjection();
      projection.appendText("First part");
      if (usageBoundary) projection.modelCompleted();
      projection.appendText("\n\n");
      projection.appendText(partial ? "Sec" : "Second part");
      projection.snapshot({ id: "only-final", content: [{ type: "text", text: "Second part" }] }, []);
      assert.equal(projection.content.filter((part) => part.type === "text").map((part) => part.text).join(""), "First part\n\nSecond part");
    });
  }
}

const { runKBrainTurn } = loader.loadModule("src/lib/kbrain/turn.ts");
for (const failed of [false, true]) {
  test(`ExitPlanMode ${failed ? "failure is not a final answer" : "successful handoff does not need final prose"}`, async () => {
    const events = [
      ["tool.call", { tool_call: { id: "plan", name: "ExitPlanMode", arguments: { plan: "Implement the fix" } } }],
      ["tool.result", { tool_result: { id: "plan", name: "ExitPlanMode", output: "Plan submitted", failed } }],
      ["run.completed", {}],
    ];
    const message = await runKBrainTurn({
      baseUrl: "http://plan.invalid", conversationId: `plan-${failed}`, sessionId: "host", model: { provider: "fixture", model: "test" }, prompt: "plan", context: { messages: [] }, signal: new AbortController().signal,
      onTextDelta() {}, onThinkingDelta() {}, onToolCall() {}, onToolResult() {},
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/sessions")) return Response.json({ id: "s" });
        if (path.endsWith("/runs")) return Response.json({ version: "kbrain.agent.v1", conversation_id: "s", run_id: "r", accepted_seq: 1 });
        if (path.endsWith("/events")) return new Response(events.map(([type, payload], index) => `data: ${JSON.stringify({ version: "kbrain.agent.v1", conversation_id: "s", run_id: "r", seq: index + 2, type, payload })}\n\n`).join(""));
        return Response.json({});
      },
    });
    assert.equal(message.stopReason, failed ? "error" : "stop");
  });
}

test("a user in an earlier segment remains the recovery anchor", () => {
  restoreUnpersistedReply({ conversation: { id: "segments" }, segments: [{ messages: [user] }, { messages: [] }] }, reply);
  assert.equal(visible(mergeUnacceptedKBrainInputs("segments", state())), "Private conclusion");
});
