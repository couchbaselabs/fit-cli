import assert from "node:assert/strict";
import { test } from "node:test";
import type { PerfMergedSettings } from "../build-perf-request.js";
import { expectedWorkloadSecs, FINISHED_TOLERANCE_MS, judgeStalledStream } from "../perf-stream-stall.js";

const settings: PerfMergedSettings = { variables: { duration: 120, docs: 1000 } };

test("expectedWorkloadSecs: the longest forSeconds bound, resolving variables", () => {
  assert.equal(
    expectedWorkloadSecs(settings, [
      { op: "get", bounds: { forSeconds: "$duration" } },
      { op: "upsert", bounds: { forSeconds: 30 } },
    ]),
    120,
  );
});

test("expectedWorkloadSecs: a transaction's own bound is the one that counts", () => {
  assert.equal(expectedWorkloadSecs(settings, [{ transaction: { ops: [{ op: "get" }], bounds: { forSeconds: 60 } } }]), 60);
});

test("expectedWorkloadSecs: undefined when any operation isn't bounded by time alone", () => {
  assert.equal(expectedWorkloadSecs(settings, [{ op: "get", bounds: { count: "$docs" } }]), undefined);
  assert.equal(expectedWorkloadSecs(settings, [{ op: "get", bounds: { forSeconds: 10 } }, { op: "get" }]), undefined);
  assert.equal(expectedWorkloadSecs(settings, []), undefined);
});

const start = 1_000_000;
const timeout = 120_000;

test("judgeStalledStream: finished when the last result arrived at the workload's end", () => {
  const verdict = judgeStalledStream({ expectedSecs: 120, startMs: start, lastResultMs: start + 120_500, stallTimeoutMs: timeout });
  assert.equal(verdict.finished, true);
});

test("judgeStalledStream: finished within the tolerance of the end", () => {
  const verdict = judgeStalledStream({
    expectedSecs: 120,
    startMs: start,
    lastResultMs: start + 120_000 - FINISHED_TOLERANCE_MS,
    stallTimeoutMs: timeout,
  });
  assert.equal(verdict.finished, true);
});

test("judgeStalledStream: incomplete when results stopped partway, however long ago", () => {
  const verdict = judgeStalledStream({ expectedSecs: 120, startMs: start, lastResultMs: start + 60_000, stallTimeoutMs: timeout });
  assert.equal(verdict.finished, false);
  assert.match(verdict.message, /60s into a 120s workload/);
});

test("judgeStalledStream: incomplete when the workload has no time bound", () => {
  const verdict = judgeStalledStream({ expectedSecs: undefined, startMs: start, lastResultMs: start + 500_000, stallTimeoutMs: timeout });
  assert.equal(verdict.finished, false);
});
