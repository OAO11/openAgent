import assert from "node:assert/strict";
import test from "node:test";
import { createHarness } from "./helpers/harness.mjs";

test("fixed tree rows: count changes and distant reveals inspect only the window and lookup probes", (t) => {
  const h = createHarness({
    count: 1, estimate: 28, viewport: 280, initialOffset: 0, anchorTo: "start", overscan: 12,
  });
  const v = h.virtualizer;
  let keys = 0;
  let estimates = 0;
  const options = {
    ...v.options,
    fixedItemSize: 28,
    getItemKey(i) {
      keys++;
      return `row-${i}`;
    },
    estimateSize() {
      estimates++;
      return 28;
    },
  };
  for (const count of [100_000, 70_001, 100_003]) {
    keys = estimates = 0;
    v.setOptions({ ...options, count });
    assert.equal(v.getTotalSize(), count * 28);
    h.syncSizer();
    const index = count - 100;
    v.scrollToIndex(index, { align: "center" });
    assert.equal(h.realScrollTop, index * 28 - 126);
    h.emitEcho();
    assert.equal(v.getVirtualItemForOffset(index * 28 + 27).index, index);
    const items = v.getVirtualItems();
    assert.equal(items[0].index, index - 5 - 12);
    assert.equal(items.at(-1).index, index + 5 + 12);
    assert.ok(items.every(item => item.size === 28 && item.start === item.index * 28 && item.key === `row-${item.index}`));
    // Count work, not milliseconds. Includes binary searches, overscan, total and reveal.
    const work = `count=${count}: keys=${keys}, estimates=${estimates}`;
    assert.ok(keys < 200 && estimates === 0, work);
    t.diagnostic(work);
  }
});

test("switching between fixed nodes and measured notices keeps sizes with their keys", () => {
  const { virtualizer: v } = createHarness({ count: 4, estimate: 32, initialOffset: 0, anchorTo: "start" });
  const base = { ...v.options, getItemKey: i => ["a", "notice", "b", "c"][i] };
  v.setOptions({ ...base, fixedItemSize: 32 });
  assert.equal(v.getTotalSize(), 128);
  v.setOptions(base);
  v.getVirtualItems();
  v.resizeItem(1, 91);
  assert.equal(v.getTotalSize(), 187);
  assert.equal(v.getVirtualItemForOffset(122).key, "notice");
  v.setOptions({ ...base, count: 3, fixedItemSize: 32, getItemKey: i => ["a", "b", "c"][i] });
  assert.equal(v.getTotalSize(), 96);
  assert.equal(v.getVirtualItemForOffset(64).key, "c");
  v.setOptions({ ...base, getItemKey: i => ["a", "b", "notice", "c"][i] });
  assert.equal(v.getTotalSize(), 187);
  assert.equal(v.getVirtualItemForOffset(154).key, "notice");
  assert.equal(v.getVirtualItemForOffset(155).key, "c");
});

test("fixed layout honors padding, margin and gaps, and is never used for multiple lanes", () => {
  const { virtualizer: v } = createHarness({ count: 3, estimate: 40, initialOffset: 0, anchorTo: "start" });
  const opts = { ...v.options, fixedItemSize: 20, paddingStart: 5, paddingEnd: 7, scrollMargin: 11, gap: 3 };
  v.setOptions(opts);
  assert.equal(v.getTotalSize(), 78);
  assert.deepEqual(v.getVirtualItems().map(item => item.start), [16, 39, 62]);
  v.resizeItem(0, 80);
  assert.equal(v.getTotalSize(), 78);
  v.setOptions({ ...opts, lanes: 2 });
  assert.deepEqual(v.getVirtualItems().map(item => [item.start, item.size, item.lane]), [
    [16, 40, 0], [16, 40, 1], [59, 40, 0],
  ]);
  v.setOptions({ ...opts, count: 0 });
  assert.deepEqual(v.getVirtualItems(), []);
  assert.equal(v.getVirtualItemForOffset(0), undefined);
});
