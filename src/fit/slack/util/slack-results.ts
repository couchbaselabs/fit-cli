/**
 * Pure Block Kit renderer for a FIT run summary posted to a Slack thread. Takes a
 * plain, IO-free input shape (the orchestrator in ../post-run-summary.ts maps the
 * run's RunResultSummary[] + parsed JUnit data into it) so this stays unit
 * testable — see ../tests/slack-results.test.ts.
 *
 * Slack has no native multi-column table for chat.postMessage, so the failing-test
 * list uses a monospace code block (aligned columns); the rest is proper Block Kit
 * (header, section fields, context) so it reads as a polished message, not raw text.
 */

/** One run's outcome (one row of the definition's run matrix). */
export interface SlackRunResult {
  /** Rich path label, e.g. "aws1 / cbdino1 / java:main / func". */
  label: string;
  sdk: string;
  ok: boolean;
  testsRun?: number;
  failures?: number;
  errors?: number;
  skipped?: number;
  durationMs?: number;
  /** Failing test cases, most useful first; rendered as an aligned code block. */
  failingTests?: { name: string; detail?: string }[];
  /**
   * One-line "why", hunted out of the failing terminal output's tail (see
   * `extractFailureTail`/`likelyCauseLine` in `../../util/gha.ts`) for a preset that
   * crashed before producing any test counts. Shown in place of the bare "see logs".
   */
  failureSnippet?: string;
}

export interface SlackRunSummaryInput {
  /** Header label — the preset or definition name, e.g. "op-capella-sit-lite". */
  title: string;
  results: SlackRunResult[];
  /** Overall pass/fail across all results. */
  passed: boolean;
  /** Link back to the GitHub Actions run, when running under CI. */
  ghaRunUrl?: string;
}

// Counted after merging repeats of the same test, so this is distinct tests shown.
const MAX_FAILING_TESTS = 15;
// Slack's chat.postMessage hard-rejects a message over 50 blocks (invalid_blocks) — leave
// headroom for the header/footer and stay well clear of that, rather than risk a preset
// group with many presets/failures silently failing to post at all.
const MAX_TOTAL_BLOCKS = 48;

/** Formats e.g. "1h12m", "16m", "45s" — seconds are dropped once a run runs a minute or more. */
function fmtDuration(ms?: number): string {
  if (ms === undefined) return "";
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.round(totalSeconds / 60);
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return h > 0 ? `${h}h${String(m).padStart(2, "0")}m` : `${m}m`;
}

/** One-line count summary for a single run, e.g. "412 run · 3 failed · 0 skipped · 16m41s". */
function countsLine(result: SlackRunResult): string {
  // A preset that crashed or was never reached (e.g. a group member that threw before
  // producing a RunResultSummary) has no counts at all — "0 failed" next to a ❌ would
  // misleadingly read as "ran clean".
  if (!result.ok && result.testsRun === undefined && result.failures === undefined && result.errors === undefined) {
    return result.failureSnippet
      ? `no results — likely cause: \`${shorten(result.failureSnippet).replace(/`/g, "'")}\``
      : "no results — see logs";
  }
  const parts: string[] = [];
  if (result.testsRun !== undefined) parts.push(`${result.testsRun} run`);
  const failed = (result.failures ?? 0) + (result.errors ?? 0);
  parts.push(`${failed} failed`);
  if (result.skipped) parts.push(`${result.skipped} skipped`);
  const dur = fmtDuration(result.durationMs);
  if (dur) parts.push(dur);
  return parts.join(" · ");
}

// Detail text is capped, not dropped, so the whole failure reason usually shows rather
// than being cut off mid-sentence. MAX_FAILING_TESTS full-length lines can still exceed
// Slack's per-section limit, so failingTestsBlock stops adding lines before that.
const MAX_DETAIL_CHARS = 300;

// Slack rejects the whole message (invalid_blocks) if any section's text exceeds 3000 chars.
const MAX_SECTION_CHARS = 2900;

// Failing-test names longer than this aren't used to set the column width.
const MAX_NAME_WIDTH = 80;

// Failing-test names, run labels and failure snippets are shortened to this many chars,
// so one oversized input can't crowd out the rest of its section.
const MAX_INLINE_CHARS = 200;

/** Shorten text to at most `max` chars, marking a cut with "…". */
function shorten(text: string, max = MAX_INLINE_CHARS): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Cut a section's mrkdwn text to fit Slack's per-section limit, closing a code block the
 * cut left open. A safety net: long inputs are shortened before they get here, but one
 * oversized section would otherwise lose the whole message.
 */
export function capSectionText(text: string): string {
  if (text.length <= MAX_SECTION_CHARS) return text;
  const fence = "\n```";
  // Drop trailing backticks so a cut through a fence doesn't leave a stray "``".
  let cut = text.slice(0, MAX_SECTION_CHARS - fence.length - 1).replace(/`+$/, "") + "…";
  if ((cut.match(/```/g) ?? []).length % 2 === 1) cut += fence;
  return cut;
}

/**
 * Merge repeats of the same test (a test can fail once per retry or per parameter set),
 * keeping first-seen order and the first non-empty detail (a repeat with a detail fills in
 * one the first occurrence lacked).
 */
export function groupFailingTests(
  tests: { name: string; detail?: string }[],
): { name: string; detail?: string; count: number }[] {
  const byName = new Map<string, { name: string; detail?: string; count: number }>();
  for (const t of tests) {
    const existing = byName.get(t.name);
    if (existing) {
      existing.count++;
      existing.detail ??= t.detail;
    } else {
      byName.set(t.name, { name: t.name, ...(t.detail ? { detail: t.detail } : {}), count: 1 });
    }
  }
  return [...byName.values()];
}

/** Render the failing tests of one result as an aligned monospace code block, or "" if none. */
function failingTestsBlock(result: SlackRunResult): string {
  const tests = groupFailingTests(result.failingTests ?? []);
  if (tests.length === 0) return "";
  const candidates = tests
    .slice(0, MAX_FAILING_TESTS)
    .map((t) => ({ ...t, name: t.count > 1 ? `${shorten(t.name)} ×${t.count}` : shorten(t.name) }));
  // Align on the names that fit in a normal column; a longer name runs past it rather
  // than padding every other line out to its width.
  const nameWidth = Math.max(...candidates.map((t) => t.name.length).filter((n) => n <= MAX_NAME_WIDTH), 0);
  const allLines = candidates.map((t) => {
    if (!t.detail) return t.name.padEnd(nameWidth);
    const normalized = t.detail.replace(/\s+/g, " ");
    return `${t.name.padEnd(nameWidth)}  ${shorten(normalized, MAX_DETAIL_CHARS)}`;
  });

  // Add whole lines while they fit in one Slack section, always leaving room for the
  // "and N more" line, so the reader can tell when failures are missing from the list.
  // Names and details are shortened above, so even the first line always fits.
  const moreLine = (n: number): string => `… and ${n} more — see the run`;
  const budget = MAX_SECTION_CHARS - "```\n".length - "\n```".length - moreLine(tests.length).length - 1;
  const lines: string[] = [];
  let used = 0;
  for (const line of allLines) {
    const cost = line.length + (lines.length > 0 ? 1 : 0);
    if (used + cost > budget) break;
    lines.push(line);
    used += cost;
  }
  if (tests.length > lines.length) {
    lines.push(moreLine(tests.length - lines.length));
  }
  return "```\n" + lines.join("\n") + "\n```";
}

/**
 * Build the Block Kit blocks + a plain-text fallback for a run summary. The
 * fallback text is what shows in notifications and in any client that can't
 * render blocks.
 */
export function renderSlackRunSummary(input: SlackRunSummaryInput): { text: string; blocks: unknown[] } {
  const overallEmoji = input.passed ? "✅" : "❌";
  const failedRuns = input.results.filter((r) => !r.ok).length;
  const fallback = input.passed
    ? `${overallEmoji} ${input.title} — passed (${input.results.length} run${input.results.length === 1 ? "" : "s"})`
    : `${overallEmoji} ${input.title} — ${failedRuns}/${input.results.length} run${input.results.length === 1 ? "" : "s"} failed`;

  const header = {
    type: "header",
    text: { type: "plain_text", text: `${overallEmoji} ${input.title}`.slice(0, 150), emoji: true },
  };

  const footerBlocks: unknown[] = input.ghaRunUrl
    ? [{ type: "context", elements: [{ type: "mrkdwn", text: `🔗 <${input.ghaRunUrl}|GitHub Actions run>` }] }]
    : [];

  // Each result renders as one or two blocks (a summary section, plus an optional
  // failing-tests block) — grouped so dropping/truncating below can't split a result
  // across a boundary.
  let resultGroups: unknown[][] = input.results.map((result) => {
    const emoji = result.ok ? "✅" : "❌";
    const group: unknown[] = [
      {
        type: "section",
        // The label and snippet are shortened on their own, so capSectionText only cuts
        // here if `sdk` is huge, and the code spans and counts line normally survive.
        text: {
          type: "mrkdwn",
          text: capSectionText(`${emoji} *${result.sdk}* · \`${shorten(result.label)}\`\n${countsLine(result)}`),
        },
      },
    ];
    const failing = failingTestsBlock(result);
    if (failing) group.push({ type: "section", text: { type: "mrkdwn", text: capSectionText(failing) } });
    return group;
  });

  const totalBlocks = (groups: unknown[][]): number => groups.reduce((n, g) => n + g.length, 0);
  const budget = MAX_TOTAL_BLOCKS - 1 /* header */ - footerBlocks.length;

  // A large preset group (many presets, several failing) can otherwise exceed Slack's
  // 50-block limit and have chat.postMessage reject the whole message outright — worse
  // than the per-preset noise this is meant to replace. Degrade gracefully instead:
  // drop failing-test detail first, then truncate the result list itself.
  if (totalBlocks(resultGroups) > budget) {
    resultGroups = resultGroups.map((g) => (g.length > 1 ? [g[0]] : g));
  }
  let truncatedBlock: unknown;
  if (totalBlocks(resultGroups) > budget) {
    const keep = Math.max(0, budget - 1);
    truncatedBlock = {
      type: "section",
      text: { type: "mrkdwn", text: `… and ${resultGroups.length - keep} more result(s) not shown — see the full run for details.` },
    };
    resultGroups = resultGroups.slice(0, keep);
  }

  const blocks: unknown[] = [header, ...resultGroups.flat(), ...(truncatedBlock ? [truncatedBlock] : []), ...footerBlocks];

  return { text: fallback, blocks };
}
