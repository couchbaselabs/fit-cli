/**
 * Unit tests for splitting SSM's CloudWatch output back into stdout and stderr, and for
 * reading back a liveness probe.
 *
 * Run on their own:
 *   node --import tsx --test src/util/non-fit/tests/ssm-target.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { inlineOutputIsComplete, isTransientSsmError, logReadStartTime, parseLivenessProbe, partitionLogEvents } from "../ssm-target.js";

const stdoutStream = "cmd-1/i-abc/aws-runShellScript/stdout";
const stderrStream = "cmd-1/i-abc/aws-runShellScript/stderr";

// The regression this guards: with no lower bound, FilterLogEvents walked the log group's
// whole retention window, ~40 mostly-empty pages and ~27s for a one-line command.
test("logReadStartTime bounds a first read to shortly before the command was sent", () => {
  const sentAtMs = Date.UTC(2026, 10, 4, 12, 0, 0);
  const start = logReadStartTime(0, sentAtMs);
  assert.ok(start > 0);
  assert.ok(start < sentAtMs, "must leave slack for clock skew between here and the instance");
  assert.ok(sentAtMs - start <= 60 * 60 * 1_000, "must not reach back far into the retention window");
});

test("logReadStartTime resumes just past the last event seen", () => {
  const sentAtMs = Date.UTC(2026, 10, 4, 12, 0, 0);
  const lastSeen = sentAtMs + 5_000;
  assert.equal(logReadStartTime(lastSeen, sentAtMs), lastSeen + 1);
});

test("partitionLogEvents keeps stdout free of stderr", () => {
  const out = partitionLogEvents([
    { message: "couchbase2://cng-host:443\n", logStreamName: stdoutStream },
    { message: "INFO logger initialized\n", logStreamName: stderrStream },
  ]);
  assert.equal(out.stdout, "couchbase2://cng-host:443\n");
  assert.equal(out.stderr, "INFO logger initialized\n");
});

// The regression this guards: a connection string on stdout with cbdinocluster's
// diagnostics folded in after it parses as a malformed multi-line connection string.
test("partitionLogEvents does not fold interleaved stderr into the captured value", () => {
  const out = partitionLogEvents([
    { message: "INFO attempting to identify cluster\n", logStreamName: stderrStream },
    { message: "couchbase2://cng-host:443", logStreamName: stdoutStream },
    { message: "\n2026/08/12 cngHost: cng-host <nil>\n", logStreamName: stderrStream },
  ]);
  assert.equal(out.stdout, "couchbase2://cng-host:443");
  assert.ok(!out.stdout.includes("cngHost"));
});

test("partitionLogEvents preserves both streams, in event order, in combined", () => {
  const out = partitionLogEvents([
    { message: "one\n", logStreamName: stdoutStream },
    { message: "two\n", logStreamName: stderrStream },
    { message: "three\n", logStreamName: stdoutStream },
  ]);
  assert.equal(out.combined, "one\ntwo\nthree\n");
});

test("partitionLogEvents keeps unclassified events with the data rather than dropping them", () => {
  const out = partitionLogEvents([
    { message: "value\n" },
    { message: "other\n", logStreamName: "cmd-1/i-abc/aws-runShellScript/somethingelse" },
  ]);
  assert.equal(out.stdout, "value\nother\n");
  assert.equal(out.stderr, "");
});

test("partitionLogEvents skips events with no message", () => {
  const out = partitionLogEvents([
    { logStreamName: stdoutStream },
    { message: "kept\n", logStreamName: stdoutStream },
  ]);
  assert.equal(out.stdout, "kept\n");
  assert.equal(out.combined, "kept\n");
});

test("partitionLogEvents handles an empty read", () => {
  const out = partitionLogEvents([]);
  assert.deepEqual(out, { stdout: "", stderr: "", combined: "" });
});

const inline = (stdout: string, stderr = "") => ({ stdout, stderr, combined: stdout + stderr });

test("inlineOutputIsComplete accepts ordinary short output", () => {
  assert.equal(inlineOutputIsComplete(inline("true\n")), true);
  assert.equal(inlineOutputIsComplete(inline("")), true);
});

test("inlineOutputIsComplete rejects output SSM marked as truncated", () => {
  assert.equal(inlineOutputIsComplete(inline("lots of stuff\n---output truncated---\n")), false);
  // The marker can land on either stream, and `combined` is what we scan.
  assert.equal(inlineOutputIsComplete(inline("fine\n", "Output truncated")), false);
});

test("inlineOutputIsComplete rejects a stream sitting at its cap even with no marker", () => {
  // Belt-and-braces: output landing exactly on the boundary without a marker must not be
  // mistaken for whole, since capture()'s callers parse it as data.
  assert.equal(inlineOutputIsComplete(inline("x".repeat(24_000))), false);
  assert.equal(inlineOutputIsComplete(inline("ok", "e".repeat(8_000))), false);
  assert.equal(inlineOutputIsComplete(inline("x".repeat(23_999))), true);
});

test("parseLivenessProbe splits the size marker from the log line", () => {
  assert.deepEqual(parseLivenessProbe("FITSTAT 4096\n11:19:25.961 INFO Execution of Replace\n"), {
    sizeBytes: 4096,
    line: "11:19:25.961 INFO Execution of Replace",
  });
});

test("parseLivenessProbe reports a size of zero for a file that exists but is empty", () => {
  // Distinct from an absent size: 0 that stays 0 is a command producing nothing, which the
  // stall warning should notice, whereas an unknown size says nothing either way.
  assert.deepEqual(parseLivenessProbe("FITSTAT 0\n"), { sizeBytes: 0, line: undefined });
});

test("parseLivenessProbe survives stat failing", () => {
  assert.deepEqual(parseLivenessProbe("FITSTAT \nlast line\n"), { sizeBytes: undefined, line: "last line" });
});

test("parseLivenessProbe keeps unmarked output whole rather than eating its first line", () => {
  assert.deepEqual(parseLivenessProbe("sudo: unknown user\n"), { line: "sudo: unknown user" });
});

/** The shape Bun gives a connect failure, as seen killing a run on 2026-12-11. */
function socketError(code: string): Error {
  return Object.assign(new Error("Was there a typo in the url or port?"), { code, path: "https://ssm.us-west-2.amazonaws.com/" });
}

test("isTransientSsmError retries a request that never reached SSM", () => {
  assert.equal(isTransientSsmError(socketError("FailedToOpenSocket")), true);
  assert.equal(isTransientSsmError(socketError("ECONNREFUSED")), true);
  assert.equal(isTransientSsmError(socketError("EAI_AGAIN")), true);
});

test("isTransientSsmError doesn't retry a reset, where the request may already have run", () => {
  assert.equal(isTransientSsmError(socketError("ECONNRESET")), false);
});

test("isTransientSsmError still retries throttling and still fails on other errors", () => {
  assert.equal(isTransientSsmError(Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" })), true);
  assert.equal(isTransientSsmError(Object.assign(new Error("denied"), { name: "AccessDeniedException" })), false);
});
