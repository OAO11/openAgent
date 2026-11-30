import assert from 'node:assert/strict';
import test from 'node:test';
import { createTsModuleLoader } from '../helpers/load-ts-module.mjs';
const loader = createTsModuleLoader();
const { restoreUnpersistedReply } = loader.loadModule('src/lib/kbrain/unpersistedReply.ts');
const { mergeUnacceptedKBrainInputs } = loader.loadModule('src/lib/kbrain/historySync.ts');
const { createConversationStateFromContext } = loader.loadModule('src/lib/chat/conversation/conversationState.ts');
const text = state => state.transcript.items.flatMap(item => item.rounds ?? []).flatMap(round => round.blocks).filter(block => block.kind === 'text').map(block => block.text).join('');
for (const complete of [true, false]) {
  test(`output-limit background notice keeps the conclusion in its actual round (persisted=${complete})`, () => {
    const id = `notice-${complete}`;
    const user = { role: 'user', id: 'authored', content: 'task', timestamp: 1 };
    const first = { role: 'assistant', id: 'first', content: [{ type: 'text', text: 'First part' }], stopReason: 'length', timestamp: 2 };
    const notice = { role: 'user', id: 'continuation', content: 'Continue after output limit', liveAgentBackgroundNotice: true, timestamp: 3 };
    const final = { role: 'assistant', id: 'final', content: [{ type: 'text', text: 'Second part' }], stopReason: 'stop', timestamp: 4 };
    const messages = [user, first, notice, ...(complete ? [final] : [])];
    const reply = { ...final, content: [{ type: 'text', text: 'First part\n\nSecond part' }] };
    restoreUnpersistedReply({ conversation: { id }, segments: [{ messages }] }, reply, user.id);
    const original = createConversationStateFromContext({ messages });
    let merged = mergeUnacceptedKBrainInputs(id, original);
    merged = mergeUnacceptedKBrainInputs(id, merged);
    assert.equal(text(merged).replace(/\n/g, ''), 'First partSecond part');
    const markerIndex = merged.transcript.items.findIndex(item => item.kind === 'user' && item.backgroundNotice);
    const lastIndex = merged.transcript.items.findLastIndex(item => item.kind === 'assistant');
    assert.ok(lastIndex > markerIndex, 'continued answer belongs after its continuation notice');
    assert.equal(merged.segments, original.segments);
  });
}
