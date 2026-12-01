import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const worker = readFileSync(new URL('../../browser-extension/background.js', import.meta.url), 'utf8');

test('cancel releases a still-open tab; only a fresh target can resume automation', async () => {
  const event = () => ({ addListener(fn) { this.fire = fn; } });
  const open = new Map();
  const attachments = [];
  const commands = [];
  const chrome = {
    runtime: { onInstalled: event(), onStartup: event() },
    alarms: { onAlarm: event() },
    tabs: {
      onRemoved: event(),
      create({ url }) {
        const tab = { id: open.size + 1, url };
        open.set(tab.id, tab);
        return tab;
      },
      get: id => open.get(id), remove: id => open.delete(id),
    },
    debugger: {
      onEvent: event(), onDetach: event(),
      attach: ({ tabId }) => attachments.push(tabId),
      sendCommand({ tabId }, method) { commands.push([tabId, method]); return {}; },
    },
  };
  let socket;
  class WebSocket {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(raw) { this.response = JSON.parse(raw); }
  }
  vm.runInNewContext(worker, { chrome, WebSocket });
  let id = 0;
  async function call(method, params = {}, sessionId) {
    await socket.onmessage({ data: JSON.stringify({ id: ++id, method, params, sessionId }) });
    assert.equal(socket.response.id, id);
    return socket.response;
  }
  async function newSession() {
    const { targetId } = (await call('Target.createTarget')).result;
    const { sessionId } = (await call('Target.attachToTarget', { targetId })).result;
    return { targetId, sessionId };
  }
  const old = await newSession();
  assert.ok((await call('Target.getTargetInfo', {}, old.sessionId)).result);
  chrome.debugger.onDetach.fire({ tabId: 1 }, 'canceled_by_user');
  assert.deepEqual((await call('Target.getTargets')).result.targetInfos, []);
  assert.match((await call('Target.getTargetInfo', {}, old.sessionId)).error.message, /unknown sessionId/);
  assert.match((await call('Target.attachToTarget', old)).error.message, /unknown targetId/);
  await call('Target.closeTarget', old);
  assert.ok(open.has(1));
  const fresh = await newSession();
  assert.ok((await call('Target.getTargetInfo', {}, fresh.sessionId)).result);
  assert.deepEqual(attachments, [1, 2]);
  assert.deepEqual(commands, [[1, 'Target.getTargetInfo'], [2, 'Target.getTargetInfo']]);
  open.set(100, { id: 100, url: 'https://user.example/' });
  await newSession();
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await call('LiveAgent.releaseTargets')).result, {});
    assert.deepEqual([...open.keys()], [1, 100]);
    assert.deepEqual((await call('Target.getTargets')).result.targetInfos, []);
  }
});
