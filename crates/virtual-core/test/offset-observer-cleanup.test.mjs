import assert from "node:assert/strict";
import test from "node:test";
import { loadVirtualCore } from "./helpers/load-core.mjs";

for (const [observer, property] of [["observeElementOffset", "scrollTop"], ["observeWindowOffset", "scrollY"]]) {
  test(`${observer}: a detached target cannot end the new target's scroll`, (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const instance = {
      options: { useScrollendEvent: false, isScrollingResetDelay: 150 },
      targetWindow: { setTimeout, clearTimeout },
    };
    const events = [];
    function bind(offset) {
      const target = Object.assign(new EventTarget(), { [property]: offset });
      instance.scrollElement = target;
      const detach = loadVirtualCore()[observer](instance, (...args) => events.push(args));
      target.dispatchEvent(new Event("scroll"));
      return detach;
    }
    const detachOld = bind(10);
    t.mock.timers.tick(100);
    detachOld();
    const detachNew = bind(99);
    t.mock.timers.tick(50);
    assert.deepEqual(events, [[10, true], [99, true]]);
    t.mock.timers.tick(100);
    assert.deepEqual(events, [[10, true], [99, true], [99, false]]);
    detachNew();
  });
}
