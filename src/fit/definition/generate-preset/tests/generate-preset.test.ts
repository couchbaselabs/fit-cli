import assert from "node:assert/strict";
import test from "node:test";
import {
  applyDotPathOverride,
  assertEnvOverridesUsed,
  autoDescribeName,
  describeTag,
  envPlaceholderPaths,
  generatePreset,
  groupPresetsByTag,
  parseGeneratePresetArgs,
  presetDescriptions,
  presetHasPerformanceRun,
  presetUsesAnalyticsDriver,
  resolveEnvironmentsPlaceholders,
  validateEnvOverrides,
} from "../generate-preset.js";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import JSON5 from "json5";
import { loadDefinition } from "../../../shared/definition/parse-definition.js";
import type { PerformanceSection } from "../../../shared/definition/types.js";

test("parseGeneratePresetArgs derives sdk from performer image and accepts output", () => {
  const args = parseGeneratePresetArgs([
    "--type",
    "op-onprem-func-lite",
    "--performer-image-name",
    "java-fit-performer:refs-changes-67-246067-3",
    "--output",
    "/tmp/generated-fit.yaml",
  ]);

  assert.deepEqual(args, {
    type: "op-onprem-func-lite",
    image: "java-fit-performer:refs-changes-67-246067-3",
    outputPath: "/tmp/generated-fit.yaml",
    pushGistVisibility: undefined,
  });
});

test("parseGeneratePresetArgs normalises a fully-qualified GHCR image to short form", () => {
  const args = parseGeneratePresetArgs([
    "--type=op-onprem-func-lite",
    "--performer-image-name=ghcr.io/couchbase/java-fit-performer:refs-changes-67-246067-3",
    "--output=/tmp/generated-fit.yaml",
  ]);

  assert.equal(args.type, "op-onprem-func-lite");
  assert.equal(args.image, "java-fit-performer:refs-changes-67-246067-3");
  assert.equal(args.outputPath, "/tmp/generated-fit.yaml");
});

test("parseGeneratePresetArgs requires a performer image name", () => {
  assert.throws(
    () =>
      parseGeneratePresetArgs([
        "--type=op-onprem-func-lite",
      ]),
    /--performer-image-name is required/,
  );
});

test("parseGeneratePresetArgs accepts supported SDKs", () => {
  for (const sdk of ["java", "scala", "kotlin", "cxx", "dotnet", "go", "node", "python", "ruby", "rust"]) {
    const args = parseGeneratePresetArgs([
      "--type=op-onprem-func-lite",
      `--performer-image-name=${sdk}-fit-performer:main`,
    ]);

    assert.equal(args.image, `${sdk}-fit-performer:main`);
  }
});

test("parseGeneratePresetArgs rejects an SDK that does not support FIT", () => {
  assert.throws(
    () =>
      parseGeneratePresetArgs([
        "--type=op-onprem-func-lite",
        "--performer-image-name=cobol-fit-performer:main",
      ]),
    /Unknown SDK "cobol"/,
  );
});

test("parseGeneratePresetArgs rejects the removed sdk flag", () => {
  assert.throws(
    () =>
      parseGeneratePresetArgs([
        "--type=op-onprem-func-lite",
        "--sdk=java",
        "--performer-image-name=java-fit-performer:refs-changes-67-246067-3",
      ]),
    /Unexpected argument: --sdk=java/,
  );
});

test("parseGeneratePresetArgs rejects the removed cluster-version flag", () => {
  assert.throws(
    () =>
      parseGeneratePresetArgs([
        "--type=op-onprem-func-lite",
        "--cluster-version=8.0-stable",
        "--performer-image-name=java-fit-performer:refs-changes-67-246067-3",
      ]),
    /Unexpected argument: --cluster-version=8\.0-stable/,
  );
});

test("applyDotPathOverride sets a nested string value", () => {
  const obj: Record<string, unknown> = {};
  applyDotPathOverride(obj, "setup.repos.transactions-fit-performer.gerritRef", "refs/changes/32/247532/1");
  assert.deepEqual(obj, {
    setup: { repos: { "transactions-fit-performer": { gerritRef: "refs/changes/32/247532/1" } } },
  });
});

test("applyDotPathOverride coerces boolean and numeric strings", () => {
  const obj: Record<string, unknown> = {};
  applyDotPathOverride(obj, "a.b", "true");
  applyDotPathOverride(obj, "a.c", "42");
  assert.equal((obj.a as Record<string, unknown>).b, true);
  assert.equal((obj.a as Record<string, unknown>).c, 42);
});

test("applyDotPathOverride overwrites an existing leaf", () => {
  const obj = { setup: { repos: { "transactions-fit-performer": { gerritRef: "old" } } } };
  applyDotPathOverride(obj, "setup.repos.transactions-fit-performer.gerritRef", "new");
  assert.equal(obj.setup.repos["transactions-fit-performer"].gerritRef, "new");
});

test("applyDotPathOverride handles a single-segment path", () => {
  const obj: Record<string, unknown> = { existing: 1 };
  applyDotPathOverride(obj, "version", "2");
  assert.equal(obj.version, 2);
  assert.equal(obj.existing, 1);
});

test("parseGeneratePresetArgs collects --override flags", () => {
  const args = parseGeneratePresetArgs([
    "--type=op-onprem-func-lite",
    "--performer-image-name=java-fit-performer:main",
    "--override",
    "setup.repos.transactions-fit-performer.gerritRef=refs/changes/32/247532/1",
    "--override=setup.repos.transactions-fit-performer.otherField=hello",
  ]);
  assert.deepEqual(args.overrides, {
    "setup.repos.transactions-fit-performer.gerritRef": "refs/changes/32/247532/1",
    "setup.repos.transactions-fit-performer.otherField": "hello",
  });
});

test("generatePreset writes YAML when the output path ends in .yaml", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fit-generate-preset-"));
  const outputPath = join(dir, "generated.yaml");

  await generatePreset({
    type: "op-onprem-func-lite",
    image: "java-fit-performer:refs-changes-67-246067-3",
    outputPath,
  });

  const written = readFileSync(outputPath, "utf8");
  assert.match(written, /^version: 1$/m);
  assert.match(written, /^type: fit$/m);
  assert.doesNotMatch(written, /^\{$/m);
});

test("generatePreset applies overrides to the written file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fit-generate-preset-"));
  const outputPath = join(dir, "generated.yaml");

  await generatePreset({
    type: "op-onprem-func-lite",
    image: "java-fit-performer:refs-changes-67-246067-3",
    outputPath,
    overrides: { "setup.repos.transactions-fit-performer.gerritRef": "refs/changes/32/247532/1" },
  });

  const written = readFileSync(outputPath, "utf8");
  assert.match(written, /gerritRef: refs\/changes\/32\/247532\/1/);
});

test("presetUsesAnalyticsDriver detects analytics presets but not operational ones", () => {
  assert.equal(presetUsesAnalyticsDriver("enterprise-analytics-func-lite"), true);
  assert.equal(presetUsesAnalyticsDriver("enterprise-analytics-func-sanity"), true);
  assert.equal(presetUsesAnalyticsDriver("op-onprem-func-lite"), false);
});

test("presetDescriptions reports every preset with at least one tag", () => {
  const presets = presetDescriptions();
  assert.ok(presets.length > 0);
  for (const preset of presets) {
    assert.ok(preset.tags.length > 0, `${preset.type} has no tags`);
  }
});

test("every tag used by a preset has a description in presets/tags.json5", () => {
  const usedTags = new Set(presetDescriptions().flatMap((p) => p.tags));
  for (const tag of usedTags) {
    assert.ok(describeTag(tag), `tag "${tag}" is missing a description in presets/tags.json5`);
  }
});

test("describeTag returns undefined for a tag with no metadata", () => {
  assert.equal(describeTag("not-a-real-tag"), undefined);
});

test("groupPresetsByTag puts a multi-tagged preset under each of its tags", () => {
  const groups = groupPresetsByTag([
    { type: "a", tags: ["cng", "capella"] },
    { type: "b", tags: ["cng"] },
  ]);
  const byTag = new Map(groups.map(({ tag, items }) => [tag, items.map((i) => i.type)]));
  assert.deepEqual(byTag.get("cng"), ["a", "b"]);
  assert.deepEqual(byTag.get("capella"), ["a"]);
});

test("groupPresetsByTag orders groups by each tag's order in presets/tags.json5, with unknown tags after known ones and untagged last", () => {
  const groups = groupPresetsByTag([
    { type: "z", tags: [] },
    { type: "a", tags: ["not-a-real-tag"] },
    // Item name order here is deliberately the opposite of tag order (cng=30,
    // pe=50 in tags.json5), to assert groups sort by *tag* order.
    { type: "b", tags: ["pe"] },
    { type: "c", tags: ["cng"] },
  ]);
  assert.deepEqual(groups.map((g) => g.tag), ["cng", "pe", "not-a-real-tag", "(untagged)"]);
});

test("groupPresetsByTag breaks a group-order tie alphabetically by tag", () => {
  const groups = groupPresetsByTag([
    { type: "a", tags: ["zzz"] },
    { type: "b", tags: ["aaa"] },
  ]);
  assert.deepEqual(groups.map((g) => g.tag), ["aaa", "zzz"]);
});

test("groupPresetsByTag sorts items within a tag alphabetically", () => {
  const groups = groupPresetsByTag([
    { type: "zebra", tags: ["cng"] },
    { type: "apple", tags: ["cng"] },
  ]);
  assert.deepEqual(groups[0].items.map((i) => i.type), ["apple", "zebra"]);
});

test("groupPresetsByTag hides a tag marked hiddenFromList in presets/tags.json5 by default, but shows it when showHidden is passed", () => {
  const items = [{ type: "a", tags: ["functional", "cng"] }];
  const hidden = groupPresetsByTag(items);
  assert.deepEqual(hidden.map((g) => g.tag), ["cng"]);
  const shown = groupPresetsByTag(items, { showHidden: true });
  assert.deepEqual(shown.map((g) => g.tag).sort(), ["cng", "functional"]);
});

test("autoDescribeName describes a preset from its name and tags, leading with the SDK family", () => {
  assert.equal(
    autoDescribeName("op-capella-sit-lite", ["capella", "situational"]),
    "Operational SDK situational testing against a real Capella cluster (lite-tier testing).",
  );
  assert.equal(
    autoDescribeName("op-capella-pe-func-release", ["pe", "functional"]),
    "Operational SDK functional testing against a real Capella cluster via Private Endpoint (PrivateLink) (release sign-off testing).",
  );
  assert.equal(
    autoDescribeName("columnar-func-lite", ["columnar", "functional"]),
    "Columnar SDK functional testing against a Capella Analytics (cloud) cluster (lite-tier testing).",
  );
});

test("autoDescribeName describes an Operational Insights preset, whose axis token is bare 'insights'", () => {
  assert.equal(
    autoDescribeName("insights-func-lite", ["insights", "functional"]),
    "Operational Insights SDK functional testing against a self-managed Operational Insights cluster (lite-tier testing).",
  );
  assert.equal(
    autoDescribeName("insights-sanity", ["insights", "functional"]),
    "Operational Insights SDK functional testing against a self-managed Operational Insights cluster (quick sanity testing).",
  );
});

test("autoDescribeName describes an on-prem preset/group with its own explicit cluster token, distinguishing it from op-multi-*", () => {
  assert.equal(
    autoDescribeName("op-onprem-sanity", ["onprem", "functional"]),
    "Operational SDK functional testing against an on-prem cluster (quick sanity testing).",
  );
});

test("autoDescribeName describes a group from its tags, not by parsing a func/sit token out of its name", () => {
  assert.equal(
    autoDescribeName("op-cng-lite", ["cng", "functional", "situational"]),
    "Operational SDK functional and situational testing against a CNG cluster (lite-tier testing).",
  );
});

test("autoDescribeName scopes a cross-axis 'multi' group to one SDK family, never mixing families", () => {
  assert.equal(
    autoDescribeName("op-multi-sanity", ["operational", "functional", "situational"]),
    "Operational SDK functional and situational testing across every axis (quick sanity testing).",
  );
  assert.equal(
    autoDescribeName("op-multi-func-lite", ["operational", "functional"]),
    "Operational SDK functional testing across every axis (lite-tier testing).",
  );
  assert.equal(
    autoDescribeName("columnar-multi-func-release", ["columnar", "functional"]),
    "Columnar SDK functional testing across every axis (release sign-off testing).",
  );
});

test("autoDescribeName lists every test type a group mixes, including performance", () => {
  assert.equal(
    autoDescribeName("op-onprem-lite", ["onprem", "functional", "performance"]),
    "Operational SDK functional and performance testing against an on-prem cluster (lite-tier testing).",
  );
  assert.equal(
    autoDescribeName("op-multi-release", ["operational", "functional", "situational", "performance"]),
    "Operational SDK functional, situational and performance testing across every axis (release sign-off testing).",
  );
  assert.equal(
    autoDescribeName("op-multi-perf-sanity", ["operational", "performance"]),
    "Operational SDK performance testing across every axis (quick sanity testing).",
  );
});

test("parseGeneratePresetArgs collects repeatable --env-override flags in both forms", () => {
  // op-onprem-func-release spans two release lines, so it templates in both version keys.
  const args = parseGeneratePresetArgs([
    "--type=op-onprem-func-release",
    "--performer-image-name=java-fit-performer:main",
    "--env-override=defaults.clusterVersion=7.6-stable",
    "--env-override",
    "defaults.previousClusterVersion=7.2-stable",
  ]);

  assert.deepEqual(args.envOverrides, {
    "defaults.clusterVersion": "7.6-stable",
    "defaults.previousClusterVersion": "7.2-stable",
  });
});

test("parseGeneratePresetArgs omits envOverrides entirely when none are given", () => {
  const args = parseGeneratePresetArgs([
    "--type=op-onprem-func-lite",
    "--performer-image-name=java-fit-performer:main",
  ]);
  assert.equal(args.envOverrides, undefined);
});

test("parseGeneratePresetArgs rejects an --env-override that is not in key=value form", () => {
  assert.throws(
    () =>
      parseGeneratePresetArgs([
        "--type=op-onprem-func-lite",
        "--performer-image-name=java-fit-performer:main",
        "--env-override=defaults.clusterVersion",
      ]),
    /--env-override value must be in key=value form/,
  );
});

test("parseGeneratePresetArgs rejects an --env-override the chosen preset does not template in", () => {
  assert.throws(
    () =>
      parseGeneratePresetArgs([
        "--type=op-onprem-func-lite",
        "--performer-image-name=java-fit-performer:main",
        "--env-override=defaults.cngClusterVersion=8.0.2-5503",
      ]),
    /would have no effect/,
  );
});

test("validateEnvOverrides rejects a path that does not exist in environments.json5", () => {
  assert.throws(
    () => validateEnvOverrides({ "defualts.clusterVersion": "7.6-stable" }),
    /is not a path in environments\.json5/,
  );
});

test("validateEnvOverrides rejects a path targeting a non-scalar", () => {
  assert.throws(() => validateEnvOverrides({ defaults: "7.6-stable" }), /must target a string or number/);
});

test("validateEnvOverrides accepts the real version paths presets template in", () => {
  assert.doesNotThrow(() =>
    validateEnvOverrides({
      "defaults.clusterVersion": "7.6-stable",
      "defaults.capellaClusterVersion": "7.2",
    }),
  );
});

test("assertEnvOverridesUsed rejects an override no preset in the set templates in", () => {
  assert.throws(
    () => assertEnvOverridesUsed(["op-capella-sit-lite"], { "defaults.clusterVersion": "8.0-stable" }),
    /would have no effect/,
  );
});

test("assertEnvOverridesUsed accepts an override the preset does template in", () => {
  assert.doesNotThrow(() =>
    assertEnvOverridesUsed(["op-capella-sit-lite"], { "defaults.capellaClusterVersion": "7.2" }),
  );
  assert.doesNotThrow(() =>
    assertEnvOverridesUsed(["op-onprem-func-lite"], { "defaults.nextClusterVersion": "7.6-stable" }),
  );
});

test("assertEnvOverridesUsed accepts an override that applies to only some presets in a group", () => {
  assert.doesNotThrow(() =>
    assertEnvOverridesUsed(["op-onprem-func-lite", "op-capella-sit-lite"], {
      "defaults.nextClusterVersion": "7.6-stable",
    }),
  );
});

test("capella situational presets template the capella cluster version, so --env-override can retarget it", () => {
  // Composition with main's multi-version `versions:` mechanism: the capella SIT presets
  // template {{environments.defaults.capellaClusterVersion}}, so the flag reaches it.
  for (const { type } of presetDescriptions().filter(
    (p) => p.tags.includes("situational") && p.tags.includes("capella"),
  )) {
    assert.ok(
      envPlaceholderPaths([type]).has("defaults.capellaClusterVersion"),
      `capella situational preset ${type} does not template defaults.capellaClusterVersion`,
    );
  }
});

test("resolveEnvironmentsPlaceholders prefers an override over the environments.json5 value", () => {
  const resolved = resolveEnvironmentsPlaceholders("version: {{environments.defaults.clusterVersion}}", {
    "defaults.clusterVersion": "7.6-stable",
  });
  assert.equal(resolved, "version: 7.6-stable");
});

test("resolveEnvironmentsPlaceholders leaves un-overridden placeholders on the environments.json5 value", () => {
  const resolved = resolveEnvironmentsPlaceholders("capella: {{environments.defaults.capellaClusterVersion}}", {
    "defaults.clusterVersion": "7.6-stable",
  });
  assert.match(resolved, /^capella: \S+$/);
  assert.doesNotMatch(resolved, /\{\{/);
});

test("resolveEnvironmentsPlaceholders substitutes an override verbatim, never JSON-parsed", () => {
  // Regression: the definition-level --override JSON-parses its value, which would turn the
  // version "8.0" into the number 8 (and "8.0" -> "8"). Version strings must survive intact.
  const resolved = resolveEnvironmentsPlaceholders("{{environments.defaults.clusterVersion}}", {
    "defaults.clusterVersion": "8.0",
  });
  assert.equal(resolved, "8.0");
});

const STUB_LOOKUP = (dotPath: string): unknown =>
  (
    ({
      "perf.variables": { forSeconds: 300, api: "DEFAULT" },
      "perf.driverVer": 6,
      "perf.enabled": true,
      "defaults.clusterVersion": "8.0-stable",
    }) as Record<string, unknown>
  )[dotPath];

test("resolveEnvironmentsPlaceholders gives a whole-string placeholder the value's own type", () => {
  const resolved = resolveEnvironmentsPlaceholders(
    `{ variables: '{{environments.perf.variables}}', driverVer: "{{environments.perf.driverVer}}", on: '{{environments.perf.enabled}}' }`,
    {},
    STUB_LOOKUP,
  );
  assert.deepEqual(JSON5.parse(resolved), { variables: { forSeconds: 300, api: "DEFAULT" }, driverVer: 6, on: true });
});

test("resolveEnvironmentsPlaceholders keeps a whole-string string placeholder a string", () => {
  const resolved = resolveEnvironmentsPlaceholders(`{ version: '{{environments.defaults.clusterVersion}}' }`, {}, STUB_LOOKUP);
  assert.deepEqual(JSON5.parse(resolved), { version: "8.0-stable" });
});

test("resolveEnvironmentsPlaceholders keeps a whole-string override a string, never a number", () => {
  const resolved = resolveEnvironmentsPlaceholders(`{ version: '{{environments.defaults.clusterVersion}}' }`, { "defaults.clusterVersion": "8.0" }, STUB_LOOKUP);
  assert.deepEqual(JSON5.parse(resolved), { version: "8.0" });
});

test("resolveEnvironmentsPlaceholders interpolates a placeholder inside a longer string as text", () => {
  const resolved = resolveEnvironmentsPlaceholders(`{ label: 'v{{environments.perf.driverVer}}' }`, {}, STUB_LOOKUP);
  assert.deepEqual(JSON5.parse(resolved), { label: "v6" });
});

test("resolveEnvironmentsPlaceholders rejects an object placeholder inside a longer string", () => {
  assert.throws(() => resolveEnvironmentsPlaceholders(`{ label: 'x {{environments.perf.variables}}' }`, {}, STUB_LOOKUP), /string or number/);
});

test("generatePreset bakes an env-override into the written capella situational definition", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fit-generate-preset-"));
  const outputPath = join(dir, "generated.yaml");

  await generatePreset({
    type: "op-capella-sit-lite",
    image: "java-fit-performer:main",
    outputPath,
    envOverrides: { "defaults.capellaClusterVersion": "7.2" },
  });

  const written = readFileSync(outputPath, "utf8");
  assert.match(written, /7\.2/);
});

/** Generate a preset, load it with the real definition parser, and return each perf run's performance section. */
async function generatedPerfSections(type: string, envOverrides?: Record<string, string>): Promise<PerformanceSection[]> {
  const outputPath = join(mkdtempSync(join(tmpdir(), "fit-generate-preset-")), "generated.yaml");
  await generatePreset({ type, image: "java-fit-performer:main", outputPath, envOverrides });
  return loadDefinition(outputPath)
    .instances.flatMap((instance) => [...(instance.clusterlessSessions ?? []), ...(instance.clusters ?? []).flatMap((c) => c.sessions)])
    .flatMap((session) => session.runs)
    .flatMap((run) => (run.type === "performance" ? [run.performance] : []));
}

test("a perf preset leaves performerVer out, so the performer decides", async () => {
  const sections = await generatedPerfSections("op-onprem-perf-lite");
  assert.equal(sections.length, 7);
  assert.ok(sections.every((s) => s.performerVer === undefined));
});

// The perf UI matches runs on workload and horizontalScaling, so a missing pair is an empty chart.
test("op-onprem-perf-lite covers each of the perf UI's transaction charts", async () => {
  const sections = await generatedPerfSections("op-onprem-perf-lite");
  const charts = sections.flatMap((s) =>
    s.workload.operations.flatMap((op) =>
      op.transaction ? [`${(op.transaction as { ops: { op: string }[] }).ops.map((o) => o.op).join("+")} x${s.variables?.horizontalScaling}`] : [],
    ),
  );
  assert.deepEqual(charts.sort(), ["get x1", "get x20", "replace+insert x1", "replace+insert x20"]);
});

test("--env-override perf.performerVer writes the number on every perf run", async () => {
  const sections = await generatedPerfSections("op-onprem-perf-lite", { "perf.performerVer": "2" });
  assert.equal(sections.length, 7);
  assert.ok(sections.every((s) => s.performerVer === 2));
});

test("--env-override perf.driverVer gives the number type", async () => {
  const sections = await generatedPerfSections("op-onprem-perf-sanity", { "perf.driverVer": "7" });
  assert.deepEqual(
    sections.map((s) => s.driverVer),
    [7],
  );
});

test("perf.performerVer must be an integer of 1 or more", () => {
  validateEnvOverrides({ "perf.performerVer": "2" });
  for (const value of ["abc", "", "0x10", "1e2"]) {
    assert.throws(() => validateEnvOverrides({ "perf.performerVer": value }), /"perf\.performerVer" must be a number/);
  }
  for (const value of ["0", "-1", "1.5"]) {
    assert.throws(() => validateEnvOverrides({ "perf.performerVer": value }), /"perf\.performerVer" must be an integer of 1 or more/);
  }
});

test("a non-numeric override of a number in environments.json5 is rejected", () => {
  assert.throws(() => validateEnvOverrides({ "perf.driverVer": "seven" }), /"perf\.driverVer" must be a number/);
  assert.throws(
    () => resolveEnvironmentsPlaceholders(`{ driverVer: '{{environments.perf.driverVer}}' }`, { "perf.driverVer": "seven" }, STUB_LOOKUP),
    /"perf\.driverVer" must be a number/,
  );
});

test("perf.performerVer would have no effect on a preset with no perf run", () => {
  assert.equal(presetHasPerformanceRun("op-onprem-func-sanity"), false);
  assert.equal(presetHasPerformanceRun("op-onprem-perf-sanity"), true);
  assert.throws(
    () => assertEnvOverridesUsed(["op-onprem-func-sanity"], { "perf.performerVer": "2" }),
    /"perf\.performerVer" would have no effect, as preset "op-onprem-func-sanity" has no performance run/,
  );
  assert.throws(
    () => assertEnvOverridesUsed(["op-onprem-func-sanity", "op-cng-func-sanity"], { "perf.performerVer": "2" }),
    /would have no effect, as presets op-onprem-func-sanity, op-cng-func-sanity have no performance run/,
  );
});

test("perf.performerVer is fine for a group where one preset has a perf run", async () => {
  assertEnvOverridesUsed(["op-onprem-func-sanity", "op-onprem-perf-sanity"], { "perf.performerVer": "2" });
  // The member with no perf run is generated as usual.
  assert.deepEqual(await generatedPerfSections("op-onprem-func-sanity", { "perf.performerVer": "2" }), []);
});
