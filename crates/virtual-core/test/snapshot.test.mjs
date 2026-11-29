import assert from "node:assert/strict";
import { test } from "node:test";
import { loadVirtualCore } from "./helpers/load-core.mjs";

const { Virtualizer } = loadVirtualCore();
function make(options = {}) {
  return new Virtualizer({
    count: 100000,
    estimateSize: () => 10,
    getItemKey: (i) => `row-${i}`,
    getScrollElement: () => null,
    observeElementRect: () => {},
    observeElementOffset: () => {},
    scrollToFn: () => {},
    ...options,
  });
}

test("100k-row snapshot materializes only measured rows, not the lazy array", () => {
  const v = make();
  v.getTotalSize();
  for (const [index, size] of [[12, 20], [50000, 30], [99990, 40]]) v.resizeItem(index, size);
  v.getTotalSize();
  const measurements = v.getMeasurements();
  const before = Object.keys(measurements).length;
  const snapshot = v.takeSnapshot();
  const after = Object.keys(measurements).length;
  assert.equal(snapshot.length, 3);
  assert.ok(after - before <= 3, `snapshot materialized ${after - before} objects; budget is the 3 measured rows`);
  assert.deepEqual(snapshot.map(({ index, size, start, lane }) => ({ index, size, start, lane })), [
    { index: 12, size: 20, start: 120, lane: 0 },
    { index: 50000, size: 30, start: 500010, lane: 0 },
    { index: 99990, size: 40, start: 999930, lane: 0 },
  ]);
  assert.notEqual(snapshot[0], measurements[12], "snapshots are independent plain values");
  const restored = make({ initialMeasurementsCache: snapshot, initialOffset: 500020 });
  assert.equal(restored.getTotalSize(), v.getTotalSize());
  assert.equal(restored.getMeasurements()[50000].start, 500010);
  assert.equal(restored.getScrollOffset(), 500020);
});

for (const lanes of [1, 2, 3]) {
  test(`snapshot follows stable keys through reorder and preserves lane geometry (${lanes} lanes)`, () => {
    const keys = Array.from({ length: 12 }, (_, i) => `key-${i}`);
    const v = make({ count: keys.length, lanes, getItemKey: (i) => keys[i], gap: 3, paddingStart: 7 });
    v.getTotalSize();
    v.resizeItem(2, 21);
    v.resizeItem(7, 42);
    const reordered = [...keys].reverse();
    v.setOptions({ ...v.options, getItemKey: (i) => reordered[i] });
    const measurements = v.getMeasurements();
    const expected = [4, 9].map((i) => ({ ...measurements[i] }));
    const snapshot = v.takeSnapshot();
    assert.deepEqual(snapshot, expected);
    assert.deepEqual(snapshot.map((row) => [row.key, row.size]), [["key-7", 42], ["key-2", 21]]);
    const restored = make({ ...v.options, initialMeasurementsCache: snapshot });
    if (lanes === 1) {
      assert.equal(restored.getTotalSize(), v.getTotalSize());
      assert.deepEqual(Array.from(restored.getMeasurements()), Array.from(measurements));
    } else {
      // Multi-lane restore recomputes placement, but must retain all measured
      // sizes. The snapshot itself above preserves the live lane assignments.
      restored.getTotalSize();
      assert.equal(restored.getMeasurements()[4].size, 42);
      assert.equal(restored.getMeasurements()[9].size, 21);
    }
  });
}

test("empty snapshot does not initialize a 100k-row layout", () => {
  const v = make();
  assert.deepEqual(v.takeSnapshot(), []);
  assert.equal(v.measurementsCache.length, 0);
});

test("snapshots do not truncate measured sizes needed for exact scroll restoration", () => {
  const initialMeasurementsCache = Array.from({ length: 6000 }, (_, index) => ({
    index, key: `row-${index}`, start: index * 11, size: 11, end: (index + 1) * 11, lane: 0,
  }));
  const v = make({ initialMeasurementsCache });
  v.getTotalSize();
  const snapshot = v.takeSnapshot();
  assert.equal(snapshot.length, 6000);
  const restored = make({ initialMeasurementsCache: snapshot });
  assert.equal(restored.getTotalSize(), 1006000);
  assert.equal(restored.getMeasurements()[70000].start, 706000);
});
