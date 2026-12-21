/**
 * `bun run preset generate` — emit a ready-to-run definition file from a named
 * preset template, parameterised by performer image.
 *
 * Usage:
 *   bun run preset generate op-onprem-func-lite --performer java-fit-performer:refs-changes-67-246067-3
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import JSON5 from "json5";
import { printFileContent } from "../../../util/non-fit/fit-cli-log.js";
import { resolveOutputFormat } from "../../util/config.js";
import { analysePerformerImage, performerImageShortName } from "../../performers/util/performer-image.js";
import {
  formatFitDefinition,
  writeFitDefinition,
  type DefinitionFormat,
} from "../../shared/definition/generate-definition.js";
import { describeDefinition } from "../../shared/definition/generate-desc.js";
import type { FitDefinition, FitRun } from "../../shared/definition/types.js";
import { isAnalyticsSituationalRun } from "../../shared/definition/parse-definition.js";
import { printDefinitionRunGuidance } from "../../shared/definition/run-guidance.js";
import { pushGist, type GistVisibility } from "../../shared/definition/push-gist.js";
import { loadEnvironments } from "../../util/environments.js";

/** `presets/tags.json5` holds tag metadata, not a preset — never treat it as one. */
const TAGS_FILENAME = "tags.json5";
/** `presets/groups.json5` holds preset-group definitions (see preset-groups.ts), not a preset. */
const GROUPS_FILENAME = "groups.json5";
const NON_PRESET_FILENAMES = new Set([TAGS_FILENAME, GROUPS_FILENAME]);

/**
 * Returns a map of { "<name>": "<contents>" } for every preset in `presets/`.
 *
 * Dev mode (bun run): reads `presets/` from disk — any .json5 file (other than
 * `tags.json5` / `groups.json5`) is picked up automatically.
 *
 * Compiled binary (/$bunfs/): `bun build --compile` embeds files referenced by static import()
 * calls at bundle time; import.meta.glob is not supported in compiled binaries. Add one line
 * here per preset so the compiler knows to include it.
 */
async function loadPresetMap(): Promise<Record<string, string>> {
  if (!import.meta.url.includes("/$bunfs/")) {
    const presetsDir = join(dirname(fileURLToPath(import.meta.url)), "../../../../presets");
    return Object.fromEntries(
      readdirSync(presetsDir)
        .filter(f => f.endsWith(".json5") && !NON_PRESET_FILENAMES.has(f))
        .map(f => [f.replace(/\.json5$/, ""), readFileSync(join(presetsDir, f), "utf8")]),
    );
  }
  // Path AND import options must be literals — bun build --compile only embeds modules it can
  // see as static references; passing either through a variable hides them from the bundler.
  return {
    "op-onprem-func-sanity":       ((await import("../../../../presets/op-onprem-func-sanity.json5",       { with: { type: "text" } })) as { default: string }).default,
    "op-onprem-func-lite":         ((await import("../../../../presets/op-onprem-func-lite.json5",         { with: { type: "text" } })) as { default: string }).default,
    "op-onprem-func-release":      ((await import("../../../../presets/op-onprem-func-release.json5",      { with: { type: "text" } })) as { default: string }).default,
    "op-onprem-perf-sanity":       ((await import("../../../../presets/op-onprem-perf-sanity.json5",       { with: { type: "text" } })) as { default: string }).default,
    "op-onprem-perf-lite":         ((await import("../../../../presets/op-onprem-perf-lite.json5",         { with: { type: "text" } })) as { default: string }).default,
    "op-cng-func-sanity":          ((await import("../../../../presets/op-cng-func-sanity.json5",          { with: { type: "text" } })) as { default: string }).default,
    "op-cng-func-lite":            ((await import("../../../../presets/op-cng-func-lite.json5",            { with: { type: "text" } })) as { default: string }).default,
    "op-cng-func-release":         ((await import("../../../../presets/op-cng-func-release.json5",         { with: { type: "text" } })) as { default: string }).default,
    "op-cng-sit-sanity":           ((await import("../../../../presets/op-cng-sit-sanity.json5",           { with: { type: "text" } })) as { default: string }).default,
    "op-cng-sit-lite":             ((await import("../../../../presets/op-cng-sit-lite.json5",             { with: { type: "text" } })) as { default: string }).default,
    "op-cng-sit-release":          ((await import("../../../../presets/op-cng-sit-release.json5",          { with: { type: "text" } })) as { default: string }).default,
    "op-capella-func-sanity":      ((await import("../../../../presets/op-capella-func-sanity.json5",      { with: { type: "text" } })) as { default: string }).default,
    "op-capella-func-lite":        ((await import("../../../../presets/op-capella-func-lite.json5",        { with: { type: "text" } })) as { default: string }).default,
    "op-capella-func-release":     ((await import("../../../../presets/op-capella-func-release.json5",     { with: { type: "text" } })) as { default: string }).default,
    "op-capella-sit-sanity":       ((await import("../../../../presets/op-capella-sit-sanity.json5",       { with: { type: "text" } })) as { default: string }).default,
    "op-capella-sit-lite":         ((await import("../../../../presets/op-capella-sit-lite.json5",         { with: { type: "text" } })) as { default: string }).default,
    "op-capella-sit-release":      ((await import("../../../../presets/op-capella-sit-release.json5",      { with: { type: "text" } })) as { default: string }).default,
    "op-capella-pe-func-sanity":   ((await import("../../../../presets/op-capella-pe-func-sanity.json5",   { with: { type: "text" } })) as { default: string }).default,
    "op-capella-pe-func-lite":     ((await import("../../../../presets/op-capella-pe-func-lite.json5",     { with: { type: "text" } })) as { default: string }).default,
    "op-capella-pe-func-release":  ((await import("../../../../presets/op-capella-pe-func-release.json5",  { with: { type: "text" } })) as { default: string }).default,
    "op-capella-pe-sit-sanity":    ((await import("../../../../presets/op-capella-pe-sit-sanity.json5",    { with: { type: "text" } })) as { default: string }).default,
    "op-capella-pe-sit-lite":      ((await import("../../../../presets/op-capella-pe-sit-lite.json5",      { with: { type: "text" } })) as { default: string }).default,
    "op-capella-pe-sit-release-current":  ((await import("../../../../presets/op-capella-pe-sit-release-current.json5",  { with: { type: "text" } })) as { default: string }).default,
    "op-capella-pe-sit-release-previous": ((await import("../../../../presets/op-capella-pe-sit-release-previous.json5", { with: { type: "text" } })) as { default: string }).default,
    "enterprise-analytics-func-sanity":  ((await import("../../../../presets/enterprise-analytics-func-sanity.json5",  { with: { type: "text" } })) as { default: string }).default,
    "enterprise-analytics-func-lite":    ((await import("../../../../presets/enterprise-analytics-func-lite.json5",    { with: { type: "text" } })) as { default: string }).default,
    "enterprise-analytics-func-release": ((await import("../../../../presets/enterprise-analytics-func-release.json5", { with: { type: "text" } })) as { default: string }).default,
    "enterprise-analytics-sit-sanity":   ((await import("../../../../presets/enterprise-analytics-sit-sanity.json5",   { with: { type: "text" } })) as { default: string }).default,
    "enterprise-analytics-sit-lite":     ((await import("../../../../presets/enterprise-analytics-sit-lite.json5",     { with: { type: "text" } })) as { default: string }).default,
    "enterprise-analytics-sit-release":  ((await import("../../../../presets/enterprise-analytics-sit-release.json5",  { with: { type: "text" } })) as { default: string }).default,
    "columnar-func-sanity":              ((await import("../../../../presets/columnar-func-sanity.json5",              { with: { type: "text" } })) as { default: string }).default,
    "columnar-func-lite":                ((await import("../../../../presets/columnar-func-lite.json5",                { with: { type: "text" } })) as { default: string }).default,
    "columnar-func-release":             ((await import("../../../../presets/columnar-func-release.json5",             { with: { type: "text" } })) as { default: string }).default,
    "columnar-sit-sanity":               ((await import("../../../../presets/columnar-sit-sanity.json5",               { with: { type: "text" } })) as { default: string }).default,
    "columnar-sit-lite":                 ((await import("../../../../presets/columnar-sit-lite.json5",                 { with: { type: "text" } })) as { default: string }).default,
    "columnar-sit-release":              ((await import("../../../../presets/columnar-sit-release.json5",              { with: { type: "text" } })) as { default: string }).default,
    "columnar-pe-sit-sanity":            ((await import("../../../../presets/columnar-pe-sit-sanity.json5",            { with: { type: "text" } })) as { default: string }).default,
    "columnar-pe-sit-lite":              ((await import("../../../../presets/columnar-pe-sit-lite.json5",              { with: { type: "text" } })) as { default: string }).default,
    "columnar-pe-sit-release":           ((await import("../../../../presets/columnar-pe-sit-release.json5",           { with: { type: "text" } })) as { default: string }).default,
    "insights-func-sanity":              ((await import("../../../../presets/insights-func-sanity.json5",              { with: { type: "text" } })) as { default: string }).default,
    "insights-func-lite":                ((await import("../../../../presets/insights-func-lite.json5",                { with: { type: "text" } })) as { default: string }).default,
    "insights-func-release":             ((await import("../../../../presets/insights-func-release.json5",             { with: { type: "text" } })) as { default: string }).default,
    "insights-sit-sanity":               ((await import("../../../../presets/insights-sit-sanity.json5",               { with: { type: "text" } })) as { default: string }).default,
    "insights-sit-lite":                 ((await import("../../../../presets/insights-sit-lite.json5",                 { with: { type: "text" } })) as { default: string }).default,
    "insights-sit-release":              ((await import("../../../../presets/insights-sit-release.json5",              { with: { type: "text" } })) as { default: string }).default,
  };
}

const PRESET_MAP = await loadPresetMap();

interface TagMeta {
  order: number;
  description: string;
  /** When true, this tag's heading is suppressed from `list-presets` (e.g. `functional`/
   * `situational` — every entry already carries a more specific axis tag too). Items with
   * only hidden tags still show under an `(untagged)` fallback; the terse `--help` listing
   * (`formatKnownPresetsByTag`) ignores this and shows everything. */
  hiddenFromList?: boolean;
}

/**
 * Returns { "<tag>": { order, description, hiddenFromList } } from `presets/tags.json5` —
 * metadata for the tags referenced by presets' `preset.tags`. A tag used by a preset but
 * missing here simply displays without a description and sorts after every tag that is listed.
 */
async function loadTagMeta(): Promise<Record<string, TagMeta>> {
  const raw = !import.meta.url.includes("/$bunfs/")
    ? readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../../presets", TAGS_FILENAME), "utf8")
    : ((await import("../../../../presets/tags.json5", { with: { type: "text" } })) as { default: string }).default;
  return JSON5.parse<Record<string, TagMeta>>(raw);
}

const TAG_META = await loadTagMeta();

/** Tags without an `order` in `presets/tags.json5` sort after every tag that has one. */
const UNKNOWN_TAG_ORDER = Number.MAX_SAFE_INTEGER;

/** Long-form description of a tag from `presets/tags.json5`, if one is defined. */
export function describeTag(tag: string): string | undefined {
  return TAG_META[tag]?.description;
}

/** Display order of a tag from `presets/tags.json5`; unlisted tags sort last. */
function tagOrder(tag: string): number {
  return TAG_META[tag]?.order ?? UNKNOWN_TAG_ORDER;
}

function isTagHiddenFromList(tag: string): boolean {
  return TAG_META[tag]?.hiddenFromList ?? false;
}

// `preset.order` (and a group's `order` in groups.json5) is currently unused for
// sorting — display order is alphabetical everywhere now, since with the
// axis/type/tier naming convention alphabetical already reads cleanly (unlike
// the old hand-picked preset names, where order carried real meaning). The field
// stays in the schema/files rather than being ripped out, in case fine-grained
// ordering is worth reintroducing later; `tags.json5`'s `order` is a *different*
// field and is still very much live — it's the only thing controlling heading order.
export const PRESET_TYPES: string[] = Object.keys(PRESET_MAP).sort();

export type PresetType = string;

export function isPresetType(value: string): value is PresetType {
  return PRESET_TYPES.includes(value);
}

interface PresetMeta {
  order: number;
  /** Hand-authored description, if the preset template has one — see `autoDescribeName` for the fallback. */
  description?: string;
  tags: string[];
}

/** Extract metadata from a preset template's `preset` block. */
function extractPresetMeta(raw: string): PresetMeta {
  try {
    const filled = raw.replace(/\{\{PERFORMER_IMAGE\}\}/g, "placeholder");
    const parsed = JSON5.parse<{
      preset?: { order?: number; description?: string; tags?: string[] };
    }>(filled);
    return {
      order: parsed.preset?.order ?? 50,
      description: parsed.preset?.description,
      tags: parsed.preset?.tags ?? [],
    };
  } catch {
    return { order: 50, tags: [] };
  }
}

const TIER_PHRASES: Record<string, string> = {
  sanity: "quick sanity testing",
  lite: "lite-tier testing",
  release: "release sign-off testing",
};
const AXIS_PHRASES: Record<string, string> = {
  "op-onprem": "an on-prem cluster",
  "op-cng": "a CNG cluster",
  "op-capella": "a real Capella cluster",
  "enterprise-analytics": "a self-managed Enterprise Analytics cluster",
  columnar: "a Capella Analytics (cloud) cluster",
  insights: "a self-managed Operational Insights cluster",
};

/** Capitalizes the first letter — used to make a mid-sentence phrase (like an SDK-family
 * name) read correctly when it opens the sentence instead. */
function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Which performer image family (and so which `--performer` a preset/group needs)
 * each axis token belongs to. `op-onprem`/`op-cng`/`op-capella` all use the same
 * operational SDK performer (PrivateLink doesn't change that); `enterprise-analytics`
 * and `columnar` each need their own Analytics-driver performer image — see
 * `presetUsesAnalyticsDriver`. This is why the `<family>-multi-*` groups (below) are
 * scoped per family rather than one universal group: mixing families would mean
 * a single `--performer` value is wrong for some of the group's members.
 *
 * The bare `op` entry is for the `op-multi-*` cross-cluster groups specifically —
 * their name has no cluster token at all (e.g. `op-multi-func-sanity`), so once
 * `multi` is popped in `autoDescribeName`, the remaining axis is just `op`.
 */
const SDK_FAMILY_PHRASES: Record<string, string> = {
  op: "operational SDK",
  "op-onprem": "operational SDK",
  "op-cng": "operational SDK",
  "op-capella": "operational SDK",
  "enterprise-analytics": "Enterprise Analytics SDK",
  columnar: "Columnar SDK",
  // Matches the SDK values in sdks.ts (the insights-* entries) and so the performer
  // image basenames, e.g. insights-python-fit-performer.
  insights: "Operational Insights SDK",
};

/**
 * Generate a human-readable description from a preset/group name, for entries that
 * don't hand-author a `description` — the `<axis>[-pe]-<func|sit>-<tier>` naming
 * convention, and its `<family>-multi-<func|sit>-<tier>` / `<family>-multi-<tier>`
 * cross-axis variant (see presets/groups.json5's header comment), are regular
 * enough to describe automatically. Whether it reads as functional, situational,
 * or both comes from `tags` (the entry's real composition), not from parsing the
 * name's func/sit token — that matters for groups, where the name alone can't
 * tell you what's inside.
 */
export function autoDescribeName(name: string, tags: string[]): string {
  const tokens = name.split("-");
  const tier = tokens.pop();
  if (!tier || !(tier in TIER_PHRASES)) return name;
  // Strip the func/sit/perf token (closest to the tier) before the `pe` sub-axis token
  // (closer to the axis) — matches the `<axis>-pe-<func|sit|perf>-<tier>` naming order.
  if (tokens.at(-1) === "func" || tokens.at(-1) === "sit" || tokens.at(-1) === "perf") tokens.pop();
  let isPe = false;
  if (tokens.at(-1) === "pe") {
    isPe = true;
    tokens.pop();
  }
  let crossAxis = false;
  if (tokens.at(-1) === "multi") {
    crossAxis = true;
    tokens.pop();
  }
  const axis = tokens.join("-");
  const testTypes = ["functional", "situational", "performance"].filter((type) => tags.includes(type));
  const typeWord = testTypes.length === 0
    ? "general"
    : testTypes.length === 1
      ? testTypes[0]
      : `${testTypes.slice(0, -1).join(", ")} and ${testTypes.at(-1)}`;
  const peSuffix = isPe ? " via Private Endpoint (PrivateLink)" : "";
  const tierPhrase = TIER_PHRASES[tier];
  const familyPhrase = capitalize(SDK_FAMILY_PHRASES[axis] ?? axis);
  if (crossAxis) {
    return `${familyPhrase} ${typeWord} testing across every axis (${tierPhrase}).`;
  }
  return `${familyPhrase} ${typeWord} testing against ${AXIS_PHRASES[axis] ?? axis}${peSuffix} (${tierPhrase}).`;
}

/**
 * Whether a preset has any `analytics-functional` run (Analytics tests via the
 * Analytics test-driver) or Analytics situational run. Such presets need an Analytics SDK performer image
 * (Columnar SDK or Enterprise Analytics SDK), so the interactive flow offers
 * those rather than the operational SDKs.
 */
export function presetUsesAnalyticsDriver(type: PresetType): boolean {
  return presetHasRunOfType(type, "analytics-functional") || presetHasRun(type, isAnalyticsSituationalRun);
}

/** Whether a preset has any `performance` run, which is what a perf run setting applies to. */
export function presetHasPerformanceRun(type: PresetType): boolean {
  return presetHasRunOfType(type, "performance");
}

function presetHasRunOfType(type: PresetType, runType: FitRun["type"]): boolean {
  return presetHasRun(type, (run) => run.type === runType);
}

function presetHasRun(type: PresetType, matches: (run: FitRun) => boolean): boolean {
  try {
    const filled = loadPresetTemplate(type).replace(/\{\{PERFORMER_IMAGE\}\}/g, "placeholder");
    return definitionRuns(JSON5.parse<FitDefinition>(filled)).some(matches);
  } catch {
    return false;
  }
}

/** Every run in a definition, across all instances and sessions. */
function definitionRuns(definition: FitDefinition): FitRun[] {
  return (definition.instances ?? []).flatMap((instance) =>
    [...(instance.clusterlessSessions ?? []), ...(instance.clusters ?? []).flatMap((c) => c.sessions)].flatMap((s) => s.runs),
  );
}

/**
 * Alphabetical by name (see the comment on `PRESET_TYPES` for why `order` isn't
 * used here) — but plain presets always sort before groups, so a tag heading reads
 * as "here are the presets, here are the groups that combine them" rather than
 * interleaving the two by name.
 */
function sortedPresetItems<T extends { type: PresetType; isGroup?: boolean }>(items: T[]): T[] {
  return [...items].sort((a, b) => Number(a.isGroup ?? false) - Number(b.isGroup ?? false) || a.type.localeCompare(b.type));
}

const UNTAGGED = "(untagged)";

/**
 * Group presets by tag for display. A preset with multiple tags (e.g. a
 * private-endpoint preset that's also functional) appears under each of its
 * tags' groups, since tags here represent cross-cutting concerns rather than
 * a strict single category.
 *
 * `showHidden` (default false) controls whether tags marked `hiddenFromList` in
 * presets/tags.json5 get their own heading — off for the curated `list-presets`
 * view, on for "unknown preset" error text, which should show everything.
 */
export function groupPresetsByTag<T extends { type: PresetType; tags: string[]; isGroup?: boolean }>(
  items: T[],
  { showHidden = false }: { showHidden?: boolean } = {},
): { tag: string; items: T[] }[] {
  const byTag = new Map<string, T[]>();
  for (const item of items) {
    const tags = showHidden ? item.tags : item.tags.filter((t) => !isTagHiddenFromList(t));
    for (const tag of tags.length > 0 ? tags : [UNTAGGED]) {
      const list = byTag.get(tag) ?? [];
      list.push(item);
      byTag.set(tag, list);
    }
  }
  // Groups are ordered by each tag's `order` in presets/tags.json5 (ties broken
  // alphabetically); tags with no metadata there sort after every known tag, and
  // the untagged bucket always sorts last.
  return [...byTag.entries()]
    .map(([tag, tagItems]) => ({ tag, items: sortedPresetItems(tagItems) }))
    .sort((a, b) => {
      if (a.tag === UNTAGGED) return 1;
      if (b.tag === UNTAGGED) return -1;
      return tagOrder(a.tag) - tagOrder(b.tag) || a.tag.localeCompare(b.tag);
    });
}

interface PresetDescription {
  type: PresetType;
  description: string;
  tags: string[];
  order: number;
}

function allPresetDescriptions(): PresetDescription[] {
  const items = PRESET_TYPES.map((type) => {
    const { order, description, tags } = extractPresetMeta(loadPresetTemplate(type));
    return { type, description: description ?? autoDescribeName(type, tags), tags, order };
  });
  return sortedPresetItems(items);
}

/** Available preset types paired with their descriptions and tags, for menus. */
export function presetDescriptions(): PresetDescription[] {
  return allPresetDescriptions();
}

/**
 * Render a set of tag-grouped items as `fit preset list` does: one heading per
 * tag (with its description, if any), then each item indented with its own
 * description, padded to a common column. Shared by `formatKnownPresetsWithDescriptions`
 * below and `preset-groups.ts`'s `formatPresetsAndGroupsListing`, which adds
 * preset groups into the same item list before calling this.
 */
export function formatTaggedListing<T extends { type: PresetType; tags: string[]; description: string; isGroup?: boolean }>(
  items: T[],
  { showHidden = false }: { showHidden?: boolean } = {},
): string {
  const groups = groupPresetsByTag(items, { showHidden });
  const col = groups.reduce((max, { items: groupItems }) => groupItems.reduce((m, { type }) => Math.max(m, type.length), max), 0);
  const lines: string[] = [];
  for (const { tag, items: groupItems } of groups) {
    const tagDescription = describeTag(tag);
    lines.push(tagDescription ? `${tag}: ${tagDescription}` : `${tag}:`);
    for (const { type, description } of groupItems) {
      lines.push(`  ${type.padEnd(col)}  ${description}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

/**
 * Bare preset names grouped by tag (no descriptions) — for the terse `--help`
 * text, which already points readers at `fit preset list` for full detail.
 */
export function formatKnownPresetsByTag(): string {
  const groups = groupPresetsByTag(allPresetDescriptions(), { showHidden: true });
  return groups.map(({ tag, items }) => `  ${tag}: ${items.map(({ type }) => type).join(", ")}`).join("\n");
}

/**
 * Every known preset, grouped by tag with its description — for embedding in
 * "unknown preset" error messages, matching `fit preset list`'s format.
 */
export function formatKnownPresetsWithDescriptions(): string {
  return formatTaggedListing(allPresetDescriptions());
}

function resolvePresetOutputFormat(outputPath: string | undefined, format: DefinitionFormat | undefined): DefinitionFormat {
  if (format) {
    return format;
  }
  const extension = outputPath ? extname(outputPath).toLowerCase() : "";
  if (extension === ".yaml" || extension === ".yml") {
    return "yaml";
  }
  if (extension === ".json5") {
    return "json5";
  }
  return resolveOutputFormat();
}

function loadPresetTemplate(type: string): string {
  const content = PRESET_MAP[type];
  if (content === undefined) throw new Error(`Unknown preset: ${type}\nKnown presets:\n${formatKnownPresetsWithDescriptions()}`);
  return content;
}

/**
 * Look up a dot-path in `environments.json5`, e.g. `defaults.clusterVersion`.
 * Returns undefined if any segment is missing.
 */
function lookupEnvironmentsPath(dotPath: string): unknown {
  let cursor: unknown = loadEnvironments();
  for (const key of dotPath.split(".")) {
    if (cursor === null || typeof cursor !== "object" || !(key in cursor)) {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return cursor;
}

/**
 * An `--env-override` key that is not an `environments.json5` placeholder. It writes one
 * field on every performance run of the generated definition, so the file alone still
 * reproduces the run.
 */
interface PerfRunSetting {
  field: "performerVer";
  parse: (dotPath: string, raw: string) => number;
}

const PERF_RUN_SETTINGS: Readonly<Record<string, PerfRunSetting>> = {
  "perf.performerVer": { field: "performerVer", parse: positiveIntOverride },
};

function perfRunSetting(dotPath: string): PerfRunSetting | undefined {
  return Object.hasOwn(PERF_RUN_SETTINGS, dotPath) ? PERF_RUN_SETTINGS[dotPath] : undefined;
}

function numberOverride(dotPath: string, raw: string): number {
  if (!/^-?\d+(\.\d+)?$/.test(raw)) {
    throw new Error(`--env-override "${dotPath}" must be a number, but got ${JSON.stringify(raw)}.`);
  }
  return Number(raw);
}

function positiveIntOverride(dotPath: string, raw: string): number {
  const value = numberOverride(dotPath, raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`--env-override "${dotPath}" must be an integer of 1 or more, but got ${JSON.stringify(raw)}.`);
  }
  return value;
}

/**
 * Give an `--env-override` value the type of the `environments.json5` value it replaces.
 * A number stays a number, because the definition parser rejects a quoted one. Any other
 * value is used as the raw string, so the version `8.0` does not become the number 8.
 */
function typedEnvOverride(dotPath: string, existing: unknown, override: string): string | number {
  return typeof existing === "number" ? numberOverride(dotPath, override) : override;
}

/**
 * Validate `--env-override` dot-paths against `environments.json5`, so a typo
 * (`defualts.clusterVersion`) fails loudly rather than silently doing nothing.
 *
 * A path only has to exist — it does NOT have to be referenced by the preset(s)
 * being generated. A group run deliberately applies one override across presets
 * that use different keys (`defaults.clusterVersion` on-prem vs
 * `defaults.capellaClusterVersion` on Capella), so an override that no-ops for
 * some members of the group is expected, not an error.
 *
 * An override of a number must also be a number. A perf run setting such as
 * `perf.performerVer` is not in environments.json5 and is checked by its own parser.
 */
export function validateEnvOverrides(envOverrides: Record<string, string>): void {
  for (const [dotPath, override] of Object.entries(envOverrides)) {
    const runSetting = perfRunSetting(dotPath);
    if (runSetting) {
      runSetting.parse(dotPath, override);
      continue;
    }
    const existing = lookupEnvironmentsPath(dotPath);
    if (existing === undefined) {
      throw new Error(
        `--env-override "${dotPath}" is not a path in environments.json5. ` +
          `Expected something like: defaults.clusterVersion, defaults.capellaClusterVersion, defaults.cngClusterVersion.`,
      );
    }
    if (typeof existing !== "string" && typeof existing !== "number") {
      throw new Error(
        `--env-override "${dotPath}" must target a string or number in environments.json5, but it is: ${JSON.stringify(existing)}.`,
      );
    }
    typedEnvOverride(dotPath, existing, override);
  }
}

/** Every `{{environments.<dot.path>}}` path the given presets template in. */
export function envPlaceholderPaths(types: PresetType[]): Set<string> {
  const paths = new Set<string>();
  for (const type of types) {
    for (const [, dotPath] of loadPresetTemplate(type).matchAll(/\{\{environments\.([\w.]+)\}\}/g)) {
      paths.add(dotPath);
    }
  }
  return paths;
}

/**
 * Reject an `--env-override` that no preset in this run actually templates in — it
 * would otherwise be a silent no-op, which is the worst possible outcome for a flag
 * whose whole job is to change the cluster under test. The classic trap: passing
 * `defaults.clusterVersion` (the on-prem key, and a perfectly valid path in
 * environments.json5, so `validateEnvOverrides` is happy) to a Capella preset, which
 * templates `defaults.capellaClusterVersion` instead.
 *
 * Checked against the whole expanded preset set, and satisfied by ANY one of them: a
 * group legitimately spans presets keyed on different versions, so an override that
 * applies to only some members is fine — one that applies to none is not.
 *
 * A perf run setting such as `perf.performerVer` is used when any preset has a performance run.
 */
export function assertEnvOverridesUsed(types: PresetType[], envOverrides: Record<string, string>): void {
  const runSettings = Object.keys(envOverrides).filter((dotPath) => perfRunSetting(dotPath));
  if (runSettings.length > 0 && !types.some(presetHasPerformanceRun)) {
    const target = types.length === 1 ? `preset "${types[0]}" has` : `presets ${types.join(", ")} have`;
    throw new Error(
      `--env-override ${runSettings.map((p) => `"${p}"`).join(", ")} would have no effect, as ${target} no performance run.`,
    );
  }
  const used = envPlaceholderPaths(types);
  const unused = Object.keys(envOverrides).filter((dotPath) => !perfRunSetting(dotPath) && !used.has(dotPath));
  if (unused.length === 0) {
    return;
  }
  const target = types.length === 1 ? `preset "${types[0]}"` : `presets: ${types.join(", ")}`;
  throw new Error(
    `--env-override ${unused.map((p) => `"${p}"`).join(", ")} would have no effect: not templated by the ${target}.\n` +
      `That ${target.startsWith("preset") ? "preset templates" : "set templates"} in: ${[...used].sort().join(", ") || "(nothing)"}.`,
  );
}

/**
 * Resolve every `{{environments.<dot.path>}}` placeholder in a preset template
 * against `environments.json5`, e.g. `{{environments.defaults.clusterVersion}}`
 * → `8.0-stable`. This is the single source of truth for cluster/tool versions —
 * bumping a version in `environments.json5` updates every preset that references it.
 *
 * `envOverrides` (from `--env-override <dot.path>=<value>`) takes precedence for
 * the paths it names, letting a run pin e.g. a different cluster version without
 * editing `environments.json5`. The resolved value is baked into the generated
 * definition file, so the run stays reproducible from that file alone.
 *
 * An override takes the type of the value it replaces, see {@link typedEnvOverride}.
 *
 * A quoted string that is *only* a placeholder, e.g. `'{{environments.perf.kvVariables}}'`,
 * is replaced by the value itself, quotes and all — so it can carry a number, boolean or
 * object as its own type. Templates must stay valid JSON5 before substitution (preset
 * metadata is read from them unfilled), which is why such placeholders are quoted at all.
 * A placeholder inside a longer string is interpolated as text, and must be a string or number.
 */
export function resolveEnvironmentsPlaceholders(
  template: string,
  envOverrides: Record<string, string> = {},
  lookup: (dotPath: string) => unknown = lookupEnvironmentsPath,
): string {
  const resolve = (match: string, dotPath: string): unknown => {
    const value = lookup(dotPath);
    const override = envOverrides[dotPath];
    if (override !== undefined) {
      return typedEnvOverride(dotPath, value, override);
    }
    if (value === undefined) {
      throw new Error(`Unknown environments.json5 path in preset placeholder: ${match}`);
    }
    return value;
  };
  const wholeValues = template.replace(/(['"])\{\{environments\.([\w.]+)\}\}\1/g, (match, _quote: string, dotPath: string) =>
    JSON.stringify(resolve(match, dotPath)),
  );
  return wholeValues.replace(/\{\{environments\.([\w.]+)\}\}/g, (match, dotPath: string) => {
    const value = resolve(match, dotPath);
    if (typeof value !== "string" && typeof value !== "number") {
      throw new Error(`Preset placeholder ${match} must resolve to a string or number, got: ${JSON.stringify(value)}`);
    }
    return String(value);
  });
}

/**
 * Fill the `{{PERFORMER_IMAGE}}` and `{{environments.*}}` placeholders and
 * return a parsed FitDefinition. `image` is the short-form `<sdk>-fit-performer:<tag>`.
 */
function applyPresetParams(template: string, image: string, envOverrides: Record<string, string> = {}): FitDefinition {
  const filled = resolveEnvironmentsPlaceholders(template.replace(/\{\{PERFORMER_IMAGE\}\}/g, image), envOverrides);
  const definition = JSON5.parse<FitDefinition & { preset?: unknown }>(filled);
  delete definition.preset;
  // `preset.description` above is menu-only and already stripped; this is the separate,
  // optional file-level `description`. Synthesize one if the template didn't hand-author it.
  definition.description ??= describeDefinition(definition);
  return definition;
}

export interface GeneratePresetArgs {
  type: PresetType;
  /** Short-form performer image written into every session, e.g. java-fit-performer:main. */
  image: string;
  outputPath?: string;
  format?: DefinitionFormat;
  pushGistVisibility?: GistVisibility;
  /** When true, skip printing the "Run it later with…" guidance (used by `fit run <preset>` which runs it immediately). */
  skipGuidance?: boolean;
  /**
   * Dot-path overrides applied after template substitution, e.g.
   * `{ "setup.repos.transactions-fit-performer.gerritRef": "refs/changes/32/247532/1" }`.
   * Values are JSON-parsed where possible so booleans and numbers work naturally.
   */
  overrides?: Record<string, string>;
  /**
   * `environments.json5` overrides applied *during* template substitution, keyed by
   * the same dot-path the preset's `{{environments.<dot.path>}}` placeholder uses, e.g.
   * `{ "defaults.clusterVersion": "7.6-stable" }`. Unlike `overrides`, values are not
   * JSON-parsed. Each takes the type of the value it replaces, so a version like `8.0` stays a string.
   * A perf run setting such as `perf.performerVer` is written on every performance run instead.
   */
  envOverrides?: Record<string, string>;
}

/**
 * Write each perf run setting in `envOverrides` on every performance run of the definition.
 * A definition with no performance run is left as it is, as a group passes the same
 * overrides to all its presets.
 */
export function applyPerfRunSettings(definition: FitDefinition, envOverrides: Record<string, string>): void {
  const perfRuns = definitionRuns(definition).flatMap((run) => (run.type === "performance" ? [run] : []));
  for (const [dotPath, raw] of Object.entries(envOverrides)) {
    const runSetting = perfRunSetting(dotPath);
    if (!runSetting || perfRuns.length === 0) continue;
    const value = runSetting.parse(dotPath, raw);
    console.log(`Overriding ${runSetting.field} = ${value} on ${perfRuns.length} performance run(s) (${dotPath})`);
    for (const run of perfRuns) {
      run.performance[runSetting.field] = value;
    }
  }
}

/**
 * Apply a dot-path override to an object in place.
 * `"setup.repos.transactions-fit-performer.gerritRef"` splits on `.` and creates
 * any missing intermediate objects. The value string is JSON-parsed where possible
 * so `true`/`false` and numbers work naturally; falls back to a raw string.
 */
export function applyDotPathOverride(obj: Record<string, unknown>, dotPath: string, rawValue: string): void {
  const parts = dotPath.split(".");
  let cursor: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (cursor[key] === undefined || cursor[key] === null || typeof cursor[key] !== "object") {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1];
  let value: unknown;
  try {
    value = JSON.parse(rawValue);
  } catch {
    value = rawValue;
  }
  cursor[leaf] = value;
}

export async function generatePreset(args: GeneratePresetArgs): Promise<{ path: string }> {
  const { type, image, outputPath, format, pushGistVisibility, skipGuidance, overrides, envOverrides } = args;

  const template = loadPresetTemplate(type);
  if (envOverrides && Object.keys(envOverrides).length > 0) {
    validateEnvOverrides(envOverrides);
    for (const [dotPath, value] of Object.entries(envOverrides)) {
      if (!perfRunSetting(dotPath)) console.log(`Overriding environments.${dotPath} = ${value}`);
    }
  }
  const definition = applyPresetParams(template, image, envOverrides ?? {});
  applyPerfRunSettings(definition, envOverrides ?? {});
  if (overrides) {
    for (const [dotPath, rawValue] of Object.entries(overrides)) {
      applyDotPathOverride(definition as unknown as Record<string, unknown>, dotPath, rawValue);
    }
  }
  const outputFormat = resolvePresetOutputFormat(outputPath, format);
  const formatted = formatFitDefinition(definition, outputFormat);
  const result = outputPath
    ? (() => {
        const path = resolve(outputPath);
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        writeFileSync(path, formatted);
        return { path };
      })()
    : writeFitDefinition(definition, undefined, outputFormat);

  console.log(`\nWriting ${result.path}:\n`);
  printFileContent(formatted);
  console.log(`\n✓ Wrote ${result.path}`);

  if (pushGistVisibility) {
    console.log(`\nPushing ${pushGistVisibility} gist…`);
    const gist = await pushGist(result.path, formatted, pushGistVisibility);
    console.log(`✓ Gist created: ${gist.url}`);
  }

  if (!skipGuidance) {
    printDefinitionRunGuidance(result.path);
  }

  return { path: result.path };
}

/** Split a `key=value` flag value, e.g. `defaults.clusterVersion=7.6-stable`. */
export function parseKeyValueFlag(flag: string, kv: string): [key: string, value: string] {
  const eq = kv.indexOf("=");
  if (eq === -1) throw new Error(`${flag} value must be in key=value form, got: ${kv}`);
  return [kv.slice(0, eq), kv.slice(eq + 1)];
}

/** Parse `generate-preset` flags out of a positional-free argv slice. */
export function parseGeneratePresetArgs(argv: string[]): GeneratePresetArgs {
  let type: string | undefined;
  let performerImageName: string | undefined;
  let outputPath: string | undefined;
  let pushGistVisibility: GistVisibility | undefined;
  const overrides: Record<string, string> = {};
  const envOverrides: Record<string, string> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--env-override") {
      const [key, value] = parseKeyValueFlag("--env-override", argv[++i]);
      envOverrides[key] = value;
    } else if (arg.startsWith("--env-override=")) {
      const [key, value] = parseKeyValueFlag("--env-override", arg.slice("--env-override=".length));
      envOverrides[key] = value;
    } else if (arg === "--type") {
      type = argv[++i];
    } else if (arg.startsWith("--type=")) {
      type = arg.slice("--type=".length);
    } else if (arg === "--performer-image-name") {
      performerImageName = argv[++i];
    } else if (arg.startsWith("--performer-image-name=")) {
      performerImageName = arg.slice("--performer-image-name=".length);
    } else if (arg === "--output") {
      outputPath = argv[++i];
    } else if (arg.startsWith("--output=")) {
      outputPath = arg.slice("--output=".length);
    } else if (arg === "--override") {
      const kv = argv[++i];
      const eq = kv.indexOf("=");
      if (eq === -1) throw new Error(`--override value must be in key=value form, got: ${kv}`);
      overrides[kv.slice(0, eq)] = kv.slice(eq + 1);
    } else if (arg.startsWith("--override=")) {
      const kv = arg.slice("--override=".length);
      const eq = kv.indexOf("=");
      if (eq === -1) throw new Error(`--override value must be in key=value form, got: ${kv}`);
      overrides[kv.slice(0, eq)] = kv.slice(eq + 1);
    } else if (arg === "--push-gist") {
      // Optional value: --push-gist [public|private]; default public.
      const next = argv[i + 1];
      if (next === "public" || next === "private") {
        pushGistVisibility = next;
        i++;
      } else {
        pushGistVisibility = "public";
      }
    } else if (arg.startsWith("--push-gist=")) {
      const val = arg.slice("--push-gist=".length);
      if (val !== "public" && val !== "private") {
        throw new Error(`--push-gist value must be "public" or "private", got: ${val}`);
      }
      pushGistVisibility = val;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  if (!type) throw new Error(`--type is required.\nAvailable presets:\n${formatKnownPresetsWithDescriptions()}`);
  if (!isPresetType(type)) {
    // `PresetType` is just `string`, so this branch narrows `type` to `never` — the `String()`
    // wrap is only to satisfy the linter, `type` is still a plain string here.
    throw new Error(`Unknown preset type: ${String(type)}\nKnown types:\n${formatKnownPresetsWithDescriptions()}`);
  }
  if (!performerImageName) {
    throw new Error("--performer-image-name is required, e.g. java-fit-performer:main");
  }
  const parsed = analysePerformerImage(performerImageName);
  if ("error" in parsed) {
    throw new Error(`--performer-image-name: ${parsed.error}`);
  }
  validateEnvOverrides(envOverrides);
  assertEnvOverridesUsed([type], envOverrides);

  return {
    type,
    image: performerImageShortName(parsed.sdk, parsed.tag),
    outputPath,
    pushGistVisibility,
    ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
    ...(Object.keys(envOverrides).length > 0 ? { envOverrides } : {}),
  };
}
