import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { createDomTestEnv } from "../helpers/dom-test-env.mjs";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// Deliberately ignores abort: cancellation alone must not allow a late response to publish.
function controlledClient() {
  const requests = [];
  return {
    requests,
    list(request) {
      const pending = deferred();
      requests.push({ ...pending, request });
      return pending.promise;
    },
  };
}

function pluginList(workdir = "/a", revision = 10) {
  return { workdir, revision, trusted: true, plugins: [], errors: [] };
}

async function hookFixture(t, strict = false) {
  const env = await createDomTestEnv();
  const { usePluginList } = env.loadModule("@liveagent/ui/lib/plugins/usePluginList.ts");
  const container = document.createElement("div");
  const root = env.createRoot(container);
  let state;
  let mounted = true;
  function Harness({ client, workdir }) {
    state = usePluginList(client, workdir);
    return env.React.createElement("output", null, JSON.stringify({
      list: state.list, error: state.error, loading: state.loading,
    }));
  }
  async function render(client, workdir) {
    const element = env.React.createElement(Harness, { client, workdir });
    await env.act(async () => root.render(strict
      ? env.React.createElement(env.React.StrictMode, null, element)
      : element));
  }
  async function unmount() {
    if (!mounted) return;
    mounted = false;
    await env.act(async () => root.unmount());
  }
  t.after(async () => {
    await unmount();
    env.cleanup();
  });
  return { ...env, render, unmount, get state() { return state; } };
}

for (const change of ["client", "workdir", "round trip", "disabled"]) {
  for (const outcome of ["success", "failure"]) {
    test(`late manual refresh ${outcome} cannot publish after ${change}`, async (t) => {
      const fixture = await hookFixture(t);
      const oldClient = controlledClient();
      await fixture.render(oldClient, "/a");
      await fixture.act(async () => oldClient.requests[0].resolve(pluginList()));
      const oldCallbacks = fixture.state;
      let refresh;
      await fixture.act(async () => { refresh = oldCallbacks.refresh(); });
      const pending = oldClient.requests.at(-1);

      const newClient = change === "client" ? controlledClient() : oldClient;
      const workdir = change === "workdir" ? "/b" : "/a";
      if (change === "round trip") await fixture.render(oldClient, "/b");
      await fixture.render(change === "disabled" ? null : newClient, workdir);
      const current = change === "disabled" ? null : pluginList(workdir, 2);
      if (current) {
        await fixture.act(async () => newClient.requests.at(-1).resolve(current));
        let currentRefresh;
        await fixture.act(async () => { currentRefresh = fixture.state.refresh(); });
        await fixture.act(async () => {
          newClient.requests.at(-1).reject(new Error("current failure"));
          await currentRefresh;
        });
      }
      const expectedError = current ? "current failure" : null;
      await fixture.act(async () => {
        if (outcome === "success") pending.resolve(pluginList("/a", 99));
        else pending.reject(new Error("obsolete failure"));
        await refresh;
      });
      assert.deepEqual(fixture.state.list, current);
      assert.equal(fixture.state.error, expectedError);
      assert.equal(fixture.state.loading, false);

      // A mutation may still hold adopt from before a client/workdir change (even A -> B -> A).
      await fixture.act(async () => oldCallbacks.adopt(pluginList("/a", 100)));
      assert.deepEqual(fixture.state.list, current);
      assert.equal(fixture.state.error, expectedError);
      assert.equal(pending.request.signal?.aborted, true);
      const reads = oldClient.requests.length;
      await fixture.act(async () => oldCallbacks.refresh());
      assert.equal(oldClient.requests.length, reads, "obsolete callbacks do not issue requests");
    });
  }
}

for (const change of ["client", "workdir"]) {
  test(`adopt is scoped to ${change}, but live mutation answers still publish`, async (t) => {
    const fixture = await hookFixture(t);
    const first = controlledClient();
    await fixture.render(first, "/a");
    const obsoleteAdopt = fixture.state.adopt;
    const current = change === "client" ? controlledClient() : first;
    const workdir = change === "workdir" ? "/b" : "/a";
    await fixture.render(current, workdir);
    await fixture.act(async () => current.requests.at(-1).reject({ status: 501, message: "unsupported" }));
    const error = fixture.state.error;
    await fixture.act(async () => obsoleteAdopt(pluginList("/a", 99)));
    assert.equal(fixture.state.list, null);
    assert.equal(fixture.state.error, error, "obsolete mutations do not clear current errors");
    const answer = pluginList(workdir, 1);
    await fixture.act(async () => fixture.state.adopt(answer));
    assert.deepEqual(fixture.state.list, answer);
    assert.equal(fixture.state.error, null);
  });
}

test("context changes clear the old error, list and loading state when disabled", async (t) => {
  const fixture = await hookFixture(t);
  const client = controlledClient();
  await fixture.render(client, "/a");
  await fixture.act(async () => client.requests[0].reject({ status: 501 }));
  assert.notEqual(fixture.state.error, null);
  await fixture.render(client, "/b");
  assert.equal(fixture.state.error, null);
  assert.equal(fixture.state.loading, true);
  await fixture.act(async () => client.requests.at(-1).resolve(pluginList("/b")));
  await fixture.render(null, "/b");
  assert.equal(fixture.state.list, null);
  assert.equal(fixture.state.error, null);
  assert.equal(fixture.state.loading, false);
});

for (const outcome of ["success", "failure"]) {
  test(`unmount cancels manual refresh and ignores its late ${outcome}`, async (t) => {
    const fixture = await hookFixture(t);
    const client = controlledClient();
    await fixture.render(client, "/a");
    const callbacks = fixture.state;
    let refresh;
    await fixture.act(async () => { refresh = callbacks.refresh(); });
    const pending = client.requests.at(-1);
    await fixture.unmount();
    assert.equal(pending.request.signal?.aborted, true);
    await fixture.act(async () => {
      if (outcome === "success") pending.resolve(pluginList());
      else pending.reject(new Error("late failure"));
      await refresh;
      callbacks.adopt(pluginList());
      await callbacks.refresh();
    });
    assert.equal(client.requests.length, 2);
  });
}

test("StrictMode replay leaves live refresh and polling usable and old polls inert", async (t) => {
  const fixture = await hookFixture(t, true);
  const client = controlledClient();
  await fixture.render(client, "/a");
  assert.equal(client.requests.length, 2);
  assert.equal(client.requests[0].request.signal.aborted, true);
  await fixture.act(async () => client.requests[1].resolve(pluginList("/a", 10)));
  await fixture.act(async () => client.requests[0].resolve(pluginList("/a", 999)));
  assert.equal(fixture.state.list.revision, 10);
  assert.equal(client.requests[2].request.since, 10);
  assert.equal(client.requests[2].request.wait, 30);
  // Backend restart: a smaller revision is a real update, not an outdated response.
  await fixture.act(async () => client.requests[2].resolve(pluginList("/a", 1)));
  assert.equal(fixture.state.list.revision, 1);
  assert.equal(client.requests[3].request.since, 1);
  let refresh;
  await fixture.act(async () => { refresh = fixture.state.refresh(); });
  const pending = client.requests.at(-1);
  assert.equal(pending.request.signal?.aborted, false);
  await fixture.act(async () => { pending.resolve(pluginList("/a", 2)); await refresh; });
  assert.equal(fixture.state.list.revision, 2);
  assert.equal(fixture.state.error, null);
});

for (const result of ["unchanged", "error"]) {
  test(`${result} polling retries remove sleep abort listeners on every timeout`, async (t) => {
    const fixture = await hookFixture(t);
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const client = controlledClient();
    await fixture.render(client, "/a");
    await fixture.act(async () => client.requests[0].resolve(pluginList()));
    const signal = client.requests[0].request.signal;
    for (let index = 0; index < 20; index += 1) {
      await fixture.act(async () => {
        const pending = client.requests.at(-1);
        if (result === "unchanged") pending.resolve(pluginList());
        else pending.reject(new Error("retry me"));
      });
      assert.equal(getEventListeners(signal, "abort").length, 1, "one pending sleep");
      const reads = client.requests.length;
      await fixture.act(async () => t.mock.timers.tick(2999));
      assert.equal(client.requests.length, reads, "no hot loop before the delay");
      await fixture.act(async () => t.mock.timers.tick(1));
      assert.equal(client.requests.length, reads + 1);
      assert.equal(getEventListeners(signal, "abort").length, 0, "timeout removes listener");
    }
    await fixture.act(async () => client.requests.at(-1).reject(new Error("final retry")));
    assert.equal(getEventListeners(signal, "abort").length, 1);
    const reads = client.requests.length;
    await fixture.unmount();
    assert.equal(getEventListeners(signal, "abort").length, 0, "abort removes listener too");
    await fixture.act(async () => t.mock.timers.tick(3000));
    assert.equal(client.requests.length, reads, "aborted sleep cannot restart polling");
  });
}

test("501 stops retrying, while live refresh can recover", async (t) => {
  const fixture = await hookFixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const client = controlledClient();
  await fixture.render(client, "/a");
  await fixture.act(async () => client.requests[0].reject({ status: 501 }));
  assert.equal(fixture.state.loading, false);
  await fixture.act(async () => t.mock.timers.tick(30_000));
  assert.equal(client.requests.length, 1);
  let refresh;
  await fixture.act(async () => { refresh = fixture.state.refresh(); });
  await fixture.act(async () => { client.requests[1].resolve(pluginList()); await refresh; });
  assert.deepEqual(fixture.state.list, pluginList());
  assert.equal(fixture.state.error, null);
});
