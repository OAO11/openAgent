import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createTsModuleLoader } from '../helpers/load-ts-module.mjs';

// Only source modules and in-memory doubles: no server, no provider, no IPC.
const isolated = path.resolve(process.env.TEMP);
globalThis.fetch = () => { throw new Error('Network is forbidden in this reproduction'); };
const storage = new Map();
globalThis.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (k,v) => storage.set(k,String(v)), removeItem: k => storage.delete(k), key: i => [...storage.keys()][i] ?? null, get length() { return storage.size; } };
const gui = fileURLToPath(new URL('../../', import.meta.url));
const src = name => path.join(gui, 'src', name);
const base = createTsModuleLoader();
const realHistoryShape = base.loadModule('src/lib/chat/history/chatHistory.ts');
const noop = () => {};
const fail = name => () => { throw new Error(`Unexpected ${name}`); };
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const wireUser = (text, id = 'u1') => ({ id, role: 'user', content: [{ type: 'text', text }], created_at: 1 });

async function harness() {
  const backend = { busy: false, revision: 'rev-1', messages: [wireUser('earlier question')], editRequests: [], getSessionCount: 0, historyReads: 0 };
  const session = () => ({ id: 'remote', title: 'Fixture', cwd: isolated, model: { provider: 'fixture', model: 'model' }, created_at: 1, updated_at: 2, last_seq: 1, revision: backend.revision, messages: backend.messages, tasks: [] });
  const client = {
    getSession: async () => { backend.getSessionCount++; return session(); },
    getHistory: async (_id, options) => {
      backend.historyReads++;
      if (options?.expectedRevision && options.expectedRevision !== backend.revision) throw Object.assign(new Error('history revision conflict'), { status: 409 });
      return { session: session(), revision: backend.revision, oldest_offset: 0, has_more_before: false, total_message_count: backend.messages.length, active_messages: backend.messages };
    },
    editSession: async (_id, input) => {
      backend.editRequests.push(input);
      // Exact backend/history.go mutationAllowed contract, not a real backend.
      if (backend.busy) throw Object.assign(new Error('session has an active turn'), { status: 409 });
      assert.equal(input.expected_revision, backend.revision);
      const index = backend.messages.findIndex(m => m.id === input.message_ref.message_id);
      assert.notEqual(index, -1);
      backend.messages = [...backend.messages.slice(0, index), { ...input.replacement, id: 'edited-pending' }];
      backend.revision = 'rev-edited';
      return session();
    },
  };
  let history;
  const historyFacade = {
    ...realHistoryShape,
    getChatHistoryWindow: p => history.getKBrainHistoryWindow(p.id, p),
    replaceChatHistoryFromMessage: p => history.editKBrainHistory(p.id, p.baseMessageRef, p.replacementMessage, p.expectedRevision, p.maxMessages),
  };
  const loader = createTsModuleLoader({ mocks: {
    react: { useCallback: fn => fn, useRef: current => ({ current }), useState: current => [current, noop], memo: fn => fn },
    [src('lib/host.ts')]: { liveAgentRuntimeCapabilities: () => ({ frontendContext: false, gatewayMirror: false, checkpoints: false, trajectory: false }), isKBrainBackendEnabled: () => true, isKBrainBrowserHost: () => false, isTauriHost: () => true },
    [src('lib/kbrain/client.ts')]: { createKBrainClient: () => client },
    [src('lib/chat/history/chatHistory.ts')]: historyFacade,
    [src('lib/trajectory/recorderRegistry.ts')]: { releaseTrajectoryRecorder: async () => {}, acquireTrajectoryRecorder: fail('trajectory'), resolveTrajectoryTurnNumber: fail('trajectory') },
    [src('lib/trajectory/liveTrajectory.ts')]: { clearLocalTrajectory: noop, invalidateDesktopTrajectory: noop },
    [src('pages/chat/runtime/conversationTitleJob.ts')]: { startConversationTitleJob: () => null },
    [src('lib/providers/llm.ts')]: { createProviderRuntimeConfig: () => ({ backend: 'kbrain', baseUrl: '', modelConfig: {} }), createModelFromConfig: () => ({ id: 'model', provider: 'fixture', api: 'kbrain.agent.v1' }) },
    '@tauri-apps/api/core': { invoke: fail('IPC') },
  } });
  history = loader.loadModule('src/lib/kbrain/history.ts');
  loader.loadModule('src/lib/kbrain/mapping.ts').setKBrainSessionId('conversation', 'remote');
  const firstWindow = await history.getKBrainHistoryWindow('conversation');
  const initialState = realHistoryShape.buildConversationStateFromWindow(firstWindow);
  const cache = new Map([['conversation', { state: initialState, sessionId: 'remote', createdAt: 1, compactionStatus: { phase: 'idle' }, isSending: false, errorMessage: null }]]);
  let stopHandler;
  let stopVersion = 0;
  let stopRequested = false;
  let abortController;
  const errors = [];
  const runs = [];
  const sync = [];
  let runBehavior = async () => {};
  const update = (id, fn) => { const entry = fn(cache.get(id)); cache.set(id, entry); if (entry.errorMessage) errors.push(entry.errorMessage); return entry; };
  const shared = {
    currentConversationIdRef: { current: 'conversation' }, conversationRuntimeCacheRef: { current: cache },
    updateConversationRuntimeEntry: update, titleJobRef: { current: null }, t: key => key,
    sidebarStore: { peek: () => ({ id: 'conversation', title: 'Fixture' }), upsertLocal: noop, removeLocal: noop },
    setErrorMessage: message => { if (message) errors.push(message); }, pruneIdleConversationCaches: noop,
  };
  const actions = loader.loadModule('src/pages/chat/history/useConversationHistoryActions.ts').useConversationHistoryActions({
    ...shared, conversationState: initialState, conversationPersistenceCursorRef: { current: new Map() }, conversationLoadSequenceRef: { current: 0 },
    markLocalHistorySnapshotSynced: noop, isConversationRunning: () => cache.get('conversation').isSending,
    buildRuntimeEntryFromVisibleState: () => cache.get('conversation'), syncVisibleConversationRuntime: (id, entry) => { sync.push(entry); },
    cancelConversationLoad: noop, resetVisibleTransientState: noop, deleteConversationArtifacts: noop,
    resolveConversationSelectedModel: () => undefined, setCurrentConversationId: noop,
    hydration: { markHydrating: noop, clearHydrating: noop, markFailed: noop },
  });
  const settings = loader.loadModule('src/lib/settings/index.ts').getDefaultSettings();
  settings.system.executionMode = 'agent'; settings.system.workdir = isolated;
  settings.selectedModel = { customProviderId: 'fixture', model: 'model' };
  settings.customProviders = [{ id: 'fixture', type: 'codex', activeModels: ['model'] }];
  const snapshot = { liveRounds: [], draftAssistantText: '' };
  const transcriptStore = { getSnapshot: () => snapshot };
  const send = loader.loadModule('src/pages/chat/runtime/useSendChatTurn.ts').useSendChatTurn({
    ...shared, settings, workspaceProjects: [], setSettings: fail('settings write'), getMcpSettings: fail('MCP'), getToolPolicies: fail('tool policies'),
    chatRuntimeHost: { runTurn: async ({ params }) => { runs.push(params); await runBehavior(params); } },
    subagentStoresRef: { current: { get: () => ({}), invalidate: noop } }, scrollFollowRef: { current: null }, composerRef: { current: null }, composerDraftCacheRef: { current: new Map() },
    clearCachedComposerDraft: noop, resetVisibleTransientState: noop, isImportingPastedTextRef: { current: false }, setIsImportingPastedText: noop,
    hydration: { isHydrating: () => false, isFailed: () => false },
    setConversationAbortController: (_id, controller) => { abortController = controller; },
    getConversationStopRequestVersion: () => stopVersion, isConversationStopRequested: () => stopRequested,
    consumeConversationStop: (_id, version) => { if (version === undefined || version === stopVersion) stopRequested = false; },
    setConversationStopHandler: (_id, handler) => { stopHandler = handler; }, clearConversationStopHandler: (_id, handler) => { if (stopHandler === handler) stopHandler = undefined; },
    setConversationSendingState: (_id, value) => update('conversation', p => ({ ...p, isSending: value })),
    pendingUploadedFiles: [], getPendingUploadsForConversation: () => [], setPendingUploadsForConversation: noop,
    getConversationLiveTranscriptStore: () => transcriptStore, getAbortSnapshot: () => snapshot, clearAbortSnapshot: noop, resetLiveTranscript: noop, settleLiveTranscript: noop, updateToolStatus: noop,
    queueGatewayBridgeEventForRequest: fail('gateway'), flushGatewayBridgeEventsForRequest: noop, registerGatewayRunMirror: fail('mirror'), finishGatewayRunMirror: fail('mirror'), gatewayBridgeHistorySummaryRef: { current: new Map() },
    availableSkills: [], skillsRootDir: isolated, refreshSkills: fail('skills discovery'),
    // Isolate persistence from product storage; keep a CAS token so only active-turn behavior is tested.
    persistConversation: async ({ state }) => { update('conversation', p => ({ ...p, state: { ...state, transcript: { ...state.transcript, revision: backend.revision } } })); return state; },
    replaceConversationAtMessage: actions.replaceConversationAtMessage, requestQueuedChatTurnProcessing: noop,
  }).send;
  return {
    backend, client, loader, history, cache, actions, send, runs, errors,
    setRun: behavior => { runBehavior = behavior; },
    stop(force) { stopVersion++; stopRequested = true; assert.ok(stopHandler); stopHandler({ force, requestVersion: stopVersion }); },
    get stopRequested() { return stopRequested; }, get abortController() { return abortController; },
    ref: () => cache.get('conversation').state.transcript.items.filter(i => i.kind === 'user').at(-1).messageRef,
    editHook() { return loader.loadModule('src/pages/chat/hooks/useEditResend.ts').useEditResend({ isSending: cache.get('conversation').isSending, isConversationHydrating: false, isConversationHydrationFailed: false, currentConversationIdRef: { current: 'conversation' }, onError: error => errors.push(error.message), sendActionRef: { current: send } }); },
  };
}


const tick = () => new Promise(resolve => setImmediate(resolve));

test('edit waits for backend stop and refreshes the revision before retrying', async () => {
 const h = await harness(); const edit = h.client.editSession; let attempts = 0;
 h.client.editSession = async (...args) => {
  attempts++;
  if (attempts === 1) {
   h.backend.revision = 'rev-after-stop';
   throw Object.assign(new Error('session has an active turn'), {status:409});
  }
  return edit(...args);
 };
 const accepted = await h.editHook().handleResendFromEdit(h.ref(), 'corrected', [], []);
 await tick();
 assert.equal(accepted,true); assert.equal(attempts,2);
 assert.equal(h.backend.editRequests[0].expected_revision,'rev-after-stop');
 assert.equal(h.runs.length,1);
});

test('a missing cached revision is restored with a matching stable anchor', async () => {
 const h = await harness(); const ref = h.ref(); const entry=h.cache.get('conversation');
 entry.state={...entry.state,transcript:{...entry.state.transcript,revision:null}};
 assert.equal(await h.editHook().handleResendFromEdit(ref,'corrected',[],[]),true);
 await tick(); assert.equal(h.backend.editRequests.length,1); assert.equal(h.runs.length,1);
});

test('an edit with unknown commit outcome is not replayed', async () => {
 const h=await harness(); let attempts=0;
 h.client.editSession=async()=>{ attempts++; throw new Error('connection lost after POST'); };
 assert.equal(await h.editHook().handleResendFromEdit(h.ref(),'corrected',[],[]),false);
 assert.equal(attempts,1); assert.equal(h.runs.length,0);
});

test('stopping an edited run allows another edit before its old send promise settles', async () => {
 const h=await harness(); const entered=deferred(); const cleanup=deferred();
 h.setRun(async()=>{entered.resolve();await cleanup.promise;});
 const hook=h.editHook();
 try {
  assert.equal(await hook.handleResendFromEdit(h.ref(),'first edit',[],[]),true);
  await entered.promise; h.stop(false); h.stop(true);
  assert.equal(h.cache.get('conversation').isSending,false);
  h.setRun(async()=>{});
  const writes=h.backend.editRequests.length;
  assert.equal(await hook.handleResendFromEdit(h.ref(),'second edit',[],[]),true);
  await tick();
  assert.equal(h.backend.editRequests.length,writes+1); assert.equal(h.runs.length,2);
 } finally { cleanup.resolve(); await tick(); }
});

test('a rejected edit keeps its editor open; acceptance closes it once', async () => {
 let closed=0; let accepted=false;
 const loader=createTsModuleLoader({mocks:{
  react:{memo:fn=>fn},
  '@liveagent/ui/components/chat/EditableUserMessageBubble':{EditableUserMessageBubble:'Editable'},
  '@liveagent/ui/components/chat/BackgroundNoticeMessage':{BackgroundNoticeMessage:'Notice'},
  '@liveagent/ui/components/chat/UserMessageBubbleBody':{UserMessageBubbleBody:'Body'},
  [src('agent-ui-adapters/composerImagePreview.ts')]:{loadComposerUploadedImagePreview:noop},
  [src('pages/chat/transcript/RowActions.tsx')]:{UserRowFooter:'Footer'},
 }});
 const {UserMessageRow}=loader.loadModule('src/pages/chat/transcript/UserMessageRow.tsx');
 const element=UserMessageRow({row:{item:{text:'original',attachments:[],messageRef:{messageId:'u1'},referencedConversations:[]}},isEditing:true,
  onCancelEdit:()=>{closed++;},onResendFromEdit:async()=>accepted});
 await element.props.onSubmit('corrected',[]); assert.equal(closed,0);
 accepted=true; await element.props.onSubmit('corrected',[]); assert.equal(closed,1);
});


test('an edit already committed is never repeated when loading its result fails', async () => {
 const h=await harness(); const get=h.client.getHistory;
 h.client.getHistory=async (...args)=>{
  if(h.backend.editRequests.length) throw new Error('lost response while loading committed edit');
  return get(...args);
 };
 assert.equal(await h.editHook().handleResendFromEdit(h.ref(),'corrected',[],[]),false);
 assert.equal(h.backend.editRequests.length,1); assert.equal(h.runs.length,0);
});

test('two rapid submissions cannot commit two edits before runtime ownership', async () => {
 const h=await harness(); const gate=deferred(); const entered=deferred(); const edit=h.client.editSession;
 h.client.editSession=async(...args)=>{entered.resolve();await gate.promise;return edit(...args);};
 const hook=h.editHook(); const first=hook.handleResendFromEdit(h.ref(),'first',[],[]);
 await entered.promise;
 assert.equal(await hook.handleResendFromEdit(h.ref(),'duplicate',[],[]),false);
 gate.resolve(); assert.equal(await first,true); await tick();
 assert.equal(h.backend.editRequests.length,1);assert.equal(h.runs.length,1);
});
