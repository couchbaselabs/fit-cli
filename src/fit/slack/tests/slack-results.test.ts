import assert from "node:assert/strict";
import { test } from "node:test";
import { capSectionText, groupFailingTests, renderSlackRunSummary } from "../util/slack-results.js";

/** Every section's mrkdwn text, for checking Slack's per-section limit. */
function sectionTexts(blocks: unknown[]): string[] {
  return (blocks as { type: string; text?: { text: string } }[])
    .filter((b) => b.type === "section" && b.text)
    .map((b) => b.text!.text);
}

test("renderSlackRunSummary marks an all-pass run with a ✅ header and fallback", () => {
  const { text, blocks } = renderSlackRunSummary({
    title: "op-func-lite",
    passed: true,
    results: [
      { label: "aws1 / java:main / func", sdk: "java:main", ok: true, testsRun: 412, failures: 0, errors: 0, skipped: 0, durationMs: 842000 },
    ],
  });
  assert.match(text, /^✅ op-func-lite/);
  const header = blocks[0] as { type: string; text: { text: string } };
  assert.equal(header.type, "header");
  assert.match(header.text.text, /^✅ op-func-lite/);
});

test("renderSlackRunSummary formats durations with hours and rounds to the minute", () => {
  const durations = [
    { durationMs: 45_000, expect: "45s" },
    { durationMs: 71 * 60_000 + 59_000, expect: "1h12m" }, // 71m59s rounds up to 1h12m
    { durationMs: 35 * 60_000 + 6_000, expect: "35m" },
    { durationMs: 3 * 60 * 60_000, expect: "3h00m" },
  ];
  for (const { durationMs, expect } of durations) {
    const { blocks } = renderSlackRunSummary({
      title: "x",
      passed: true,
      results: [{ label: "l", sdk: "s", ok: true, durationMs }],
    });
    assert.match(JSON.stringify(blocks), new RegExp(expect), `durationMs=${durationMs} should render "${expect}"`);
  }
});

test("renderSlackRunSummary marks failures with ❌ and includes a failing-tests code block", () => {
  const { text, blocks } = renderSlackRunSummary({
    title: "op-capella-sit-lite",
    passed: false,
    results: [
      {
        label: "aws1 / java:main / func",
        sdk: "java:main",
        ok: false,
        testsRun: 388,
        failures: 3,
        errors: 0,
        skipped: 0,
        durationMs: 1001000,
        failingTests: [{ name: "ReplaceTest.concurrentReplace", detail: "assertion failed" }],
      },
    ],
  });
  assert.match(text, /^❌ op-capella-sit-lite — 1\/1 run failed/);
  const serialized = JSON.stringify(blocks);
  assert.match(serialized, /ReplaceTest\.concurrentReplace/);
  assert.match(serialized, /```/);
});

test("renderSlackRunSummary shows a failing test's full detail rather than cutting it off at 80 chars", () => {
  const longDetail =
    "Situational test 'Rebalance from 5 to 3 nodes' scored -100 (reasons: [\"-100 for exceeding the maximum allowed duration of 600s\"])";
  assert.ok(longDetail.length > 80, "fixture must exceed the old 80-char cutoff to be a meaningful test");
  const { blocks } = renderSlackRunSummary({
    title: "op-multi-lite",
    passed: false,
    results: [
      {
        label: "aws1 / java:main / situational:standard-qe+PE",
        sdk: "java:main",
        ok: false,
        testsRun: 5,
        failures: 1,
        errors: 0,
        skipped: 0,
        failingTests: [{ name: "CbDinoRebalanceTest.horizontalScaleInFrom5To3Nodes", detail: longDetail }],
      },
    ],
  });
  assert.match(JSON.stringify(blocks), /scored -100 \(reasons: \[\\"-100 for exceeding the maximum allowed duration of 600s\\"\]\)/);
});

test("renderSlackRunSummary adds a GitHub Actions run link when provided", () => {
  const { blocks } = renderSlackRunSummary({
    title: "x",
    passed: true,
    results: [{ label: "l", sdk: "s", ok: true }],
    ghaRunUrl: "https://github.com/o/r/actions/runs/42",
  });
  assert.match(JSON.stringify(blocks), /actions\/runs\/42/);
});

test("renderSlackRunSummary combines rows from multiple presets into one message", () => {
  // This is the shape a preset-group run (run.ts) produces: rows from several
  // presets, gathered into a single SlackRunSummaryInput rather than one per preset.
  const { text, blocks } = renderSlackRunSummary({
    title: "op-multi-lite",
    passed: false,
    results: [
      { label: "aws1 / java:main / func", sdk: "java:main", ok: true, testsRun: 412, failures: 0, errors: 0, skipped: 0 },
      {
        label: "aws2 / go:main / func",
        sdk: "go:main",
        ok: false,
        testsRun: 200,
        failures: 1,
        errors: 0,
        skipped: 0,
        failingTests: [{ name: "TxnTest.timeout" }],
      },
      // A preset that crashed before producing any test results (run.ts's catch branch).
      { label: "op-crashed-preset", sdk: "op-crashed-preset", ok: false },
    ],
  });
  assert.match(text, /^❌ op-multi-lite — 2\/3 runs failed/);
  const serialized = JSON.stringify(blocks);
  assert.match(serialized, /java:main/);
  assert.match(serialized, /go:main/);
  assert.match(serialized, /op-crashed-preset/);
  assert.match(serialized, /TxnTest\.timeout/);
});

test("renderSlackRunSummary drops failing-test detail once a large failing group nears the block limit", () => {
  // Slack's chat.postMessage hard-rejects a message over 50 blocks (invalid_blocks). A
  // preset group with many failing presets must degrade (drop failing-test detail first)
  // rather than build a message that fails to post at all.
  const results = Array.from({ length: 40 }, (_, i) => ({
    label: `preset-${i}`,
    sdk: `sdk-${i}`,
    ok: false,
    testsRun: 10,
    failures: 2,
    errors: 0,
    skipped: 0,
    failingTests: [{ name: `Test${i}.case`, detail: "assertion failed" }],
  }));
  const { blocks } = renderSlackRunSummary({ title: "big-group", passed: false, results });
  assert.ok(blocks.length <= 48, `expected <= 48 blocks, got ${blocks.length}`);
  // Every result must still be represented once detail is dropped — none silently lost.
  assert.equal(blocks.length, 1 + results.length);
  assert.doesNotMatch(JSON.stringify(blocks), /Test0\.case/);
});

test("renderSlackRunSummary truncates rows once even dropping failing-test detail isn't enough", () => {
  // With MAX_TOTAL_BLOCKS=48 and no footer, budget for rows is 47 — one block per row
  // after detail is dropped, so 60 rows must trigger truncation.
  const results = Array.from({ length: 60 }, (_, i) => ({
    label: `preset-${i}`,
    sdk: `sdk-${i}`,
    ok: false,
    testsRun: 10,
    failures: 2,
    errors: 0,
    skipped: 0,
    failingTests: [{ name: `Test${i}.case`, detail: "assertion failed" }],
  }));
  const { blocks } = renderSlackRunSummary({ title: "huge-group", passed: false, results });
  assert.ok(blocks.length <= 48, `expected <= 48 blocks, got ${blocks.length}`);
  const serialized = JSON.stringify(blocks);
  assert.match(serialized, /and \d+ more result/);
  // First row present, last row dropped — confirms truncation, not just detail-dropping.
  assert.match(serialized, /`preset-0`/);
  assert.doesNotMatch(serialized, /`preset-59`/);
});

test("renderSlackRunSummary flags a crashed/no-result row without a misleading '0 failed'", () => {
  const { blocks } = renderSlackRunSummary({
    title: "op-multi-lite",
    passed: false,
    results: [{ label: "op-crashed-preset", sdk: "op-crashed-preset", ok: false }],
  });
  const serialized = JSON.stringify(blocks);
  assert.doesNotMatch(serialized, /0 failed/);
  assert.match(serialized, /no results/);
});

test("renderSlackRunSummary shows the likely cause on a crashed row when one was found", () => {
  const { blocks } = renderSlackRunSummary({
    title: "op-multi-lite",
    passed: false,
    results: [
      { label: "op-crashed-preset", sdk: "op-crashed-preset", ok: false, failureSnippet: "unknown flag: --capella-create-pool" },
    ],
  });
  const serialized = JSON.stringify(blocks);
  assert.match(serialized, /likely cause/);
  assert.match(serialized, /unknown flag: --capella-create-pool/);
});

test("renderSlackRunSummary falls back to 'see logs' when no cause was found, without a stray 'undefined'", () => {
  const { blocks } = renderSlackRunSummary({
    title: "op-multi-lite",
    passed: false,
    results: [{ label: "op-crashed-preset", sdk: "op-crashed-preset", ok: false }],
  });
  const serialized = JSON.stringify(blocks);
  assert.match(serialized, /see logs/);
  assert.doesNotMatch(serialized, /undefined/);
});

test("groupFailingTests merges repeats of a test, keeping first-seen order and the first detail", () => {
  const grouped = groupFailingTests([
    { name: "A.one" },
    { name: "B.two", detail: "first" },
    { name: "A.one", detail: "late detail" },
    { name: "B.two", detail: "second" },
    { name: "B.two" },
  ]);
  assert.deepEqual(grouped, [
    { name: "A.one", detail: "late detail", count: 2 },
    { name: "B.two", detail: "first", count: 3 },
  ]);
});

test("renderSlackRunSummary merges repeated failing tests with a count, then lists 'and N more'", () => {
  // Shaped like a real nightly run: many failures that were mostly the same tests repeated.
  const failingTests = Array.from({ length: 80 }, (_, i) => ({
    name: `ObservabilityTest.case${i % 20}`,
    detail: "Condition was not fulfilled within 30 seconds.",
  }));
  const { blocks } = renderSlackRunSummary({
    title: "op-onprem-func-lite",
    passed: false,
    results: [{ label: "aws1 / java:main / functional", sdk: "Java", ok: false, testsRun: 6310, failures: 0, errors: 80, failingTests }],
  });
  const failing = sectionTexts(blocks).find((t) => t.startsWith("```"));
  assert.ok(failing, "expected a failing-tests block");
  assert.match(failing, /ObservabilityTest\.case0 ×4/);
  assert.match(failing, /ObservabilityTest\.case14 ×4/);
  assert.doesNotMatch(failing, /ObservabilityTest\.case15 /);
  assert.match(failing, /and 5 more/);
});

test("renderSlackRunSummary keeps every section within Slack's 3000-char limit, even with huge test names", () => {
  // Slack rejects the whole message (invalid_blocks) if any one section is over 3000 chars.
  const failingTests = Array.from({ length: 5 }, (_, i) => ({ name: `Test${i}.${"x".repeat(1000)}`, detail: "d".repeat(400) }));
  const { blocks } = renderSlackRunSummary({
    title: "x",
    passed: false,
    results: [
      { label: "l".repeat(4000), sdk: "s", ok: false, failureSnippet: "f".repeat(4000) },
      { label: "l", sdk: "s", ok: false, testsRun: 5, failures: 5, errors: 0, failingTests },
    ],
  });
  for (const text of sectionTexts(blocks)) {
    assert.ok(text.length <= 3000, `section of ${text.length} chars exceeds Slack's limit`);
    assert.equal((text.match(/```/g) ?? []).length % 2, 0, "a cut code block must still be closed");
  }
});

test("capSectionText leaves short text alone and closes a code block it cuts open", () => {
  assert.equal(capSectionText("short"), "short");
  const cut = capSectionText("```\n" + "y".repeat(5000) + "\n```");
  assert.ok(cut.length <= 3000);
  assert.match(cut, /…\n```$/);
});

const REALISTIC_DETAIL =
  "Condition com.couchbase.client.observability.util.ObservabilityUtil$$Lambda/0x00007a8f10b0c298 was not fulfilled within 30 seconds.";

test("renderSlackRunSummary keeps the 'and N more' line when the failing tests don't all fit in one section", () => {
  // 15 lines like these would exceed Slack's per-section limit; the reader must still be
  // told that failures are missing from the list.
  const failingTests = Array.from({ length: 20 }, (_, i) => ({
    name: `GetOrNullObservabilityTest.documentNotFoundExceptionIsNotAttached${i}`,
    detail: REALISTIC_DETAIL,
  }));
  const { blocks } = renderSlackRunSummary({
    title: "x",
    passed: false,
    results: [{ label: "l", sdk: "s", ok: false, testsRun: 20, failures: 20, errors: 0, failingTests }],
  });
  const failing = sectionTexts(blocks).find((t) => t.startsWith("```"));
  assert.ok(failing, "expected a failing-tests block");
  assert.ok(failing.length <= 3000, `section of ${failing.length} chars exceeds Slack's limit`);
  const lines = failing.split("\n").slice(1, -1);
  const more = /^… and (\d+) more/.exec(lines.at(-1) ?? "");
  assert.ok(more, "expected the last line to be 'and N more'");
  const testLines = lines.slice(0, -1);
  assert.equal(testLines.length + Number(more[1]), 20, "shown + 'more' must account for every failing test");
  for (const line of testLines) assert.ok(line.endsWith("30 seconds."), `line was cut off: ${line}`);
});

test("renderSlackRunSummary doesn't pad every failing test out to one very long name", () => {
  const failingTests = [
    { name: `ParamTest.${"x".repeat(600)}`, detail: REALISTIC_DETAIL },
    ...Array.from({ length: 14 }, (_, i) => ({ name: `T.t${i}`, detail: REALISTIC_DETAIL })),
  ];
  const { blocks } = renderSlackRunSummary({
    title: "x",
    passed: false,
    results: [{ label: "l", sdk: "s", ok: false, testsRun: 15, failures: 15, errors: 0, failingTests }],
  });
  const failing = sectionTexts(blocks).find((t) => t.startsWith("```"));
  assert.ok(failing, "expected a failing-tests block");
  assert.match(failing, /^T\.t13 +Condition/m);
  assert.doesNotMatch(failing, /and \d+ more/, "all 15 tests should fit once short names aren't padded");
});

test("capSectionText doesn't leave stray backticks when the cut lands inside a closing fence", () => {
  // The cut point (2895) falls on the first backtick of the closing fence.
  const text = "```\n" + "y".repeat(2889) + "\n```" + "z".repeat(100);
  const cut = capSectionText(text);
  assert.ok(cut.length <= 3000);
  assert.doesNotMatch(cut, /`…/);
  assert.match(cut, /y\n…\n```$/);
});

test("renderSlackRunSummary keeps the 'and N more' line even when the first failing test's name is huge", () => {
  const failingTests = [
    { name: `ParamTest.${"x".repeat(3000)}`, detail: REALISTIC_DETAIL },
    ...Array.from({ length: 10 }, (_, i) => ({ name: `T.t${i}`, detail: REALISTIC_DETAIL })),
  ];
  const { blocks } = renderSlackRunSummary({
    title: "x",
    passed: false,
    results: [{ label: "l", sdk: "s", ok: false, testsRun: 11, failures: 11, errors: 0, failingTests }],
  });
  const failing = sectionTexts(blocks).find((t) => t.startsWith("```"));
  assert.ok(failing, "expected a failing-tests block");
  assert.ok(failing.length <= 3000, `section of ${failing.length} chars exceeds Slack's limit`);
  assert.match(failing, /^ParamTest\.x+… +Condition/m, "the huge name should be shortened, not dropped");
  // Every test is accounted for: either listed or counted in "and N more".
  const lines = failing.split("\n").slice(1, -1);
  const more = /^… and (\d+) more/.exec(lines.at(-1) ?? "");
  const shown = more ? lines.length - 1 : lines.length;
  assert.equal(shown + Number(more?.[1] ?? 0), 11);
});

test("renderSlackRunSummary shortens a huge label without losing the counts line or its code span", () => {
  const { blocks } = renderSlackRunSummary({
    title: "x",
    passed: false,
    results: [
      { label: "l".repeat(4000), sdk: "s", ok: false, testsRun: 3, failures: 1, errors: 0 },
      { label: "l".repeat(4000), sdk: "s", ok: false, failureSnippet: "f".repeat(4000) },
    ],
  });
  const [counts, crashed] = sectionTexts(blocks);
  assert.match(counts, /`l+…`\n3 run · 1 failed$/);
  assert.match(crashed, /`l+…`\nno results — likely cause: `f+…`$/);
  for (const text of [counts, crashed]) assert.equal((text.match(/`/g) ?? []).length % 2, 0, "unmatched backtick");
});
