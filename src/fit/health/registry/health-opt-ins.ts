/**
 * SDKs that have opted in to `fit health`, one entry per SDK. Adding an entry is the opt-in:
 * it includes the SDK in health reports and tells `fit health backfill` where its nightly
 * lives. Collecting run records does not depend on it.
 *
 * Kept apart from the SDK registry (src/util/sdk/sdks.ts) so an opt-in is a one-entry change
 * to this file. Which FIT test-driver an SDK uses - and so which SDKs its test names can be
 * compared with - follows from its family in that registry, so it isn't repeated here.
 *
 * Testing an opt-in before it is committed: point FIT_HEALTH_OPT_INS at a JSON5 file of
 * entries in the same shape. They are merged over the ones below and treated exactly the
 * same - same validation, same backfill, report and Slack paths - so what is tested is what
 * the real opt-in will do. Pair it with FIT_HEALTH_STORE pointing at a scratch store.
 */
import { existsSync, readFileSync } from "node:fs";
import JSON5 from "json5";
import { sdkByValue, type SdkValue } from "../../../util/sdk/sdks.js";

export const HEALTH_OPT_INS_ENV_VAR = "FIT_HEALTH_OPT_INS";

export interface HealthOptIn {
  /** GitHub repo holding the SDK's nightly FIT workflow, "owner/name". */
  repo: string;
  /** Workflow files whose scheduled runs are this SDK's nightly. Each must run only this SDK. */
  workflows: string[];
  /** Only runs on this branch count towards the trend. Default: the repo's default branch. */
  branch?: string;
  /**
   * For a repo that holds more than one SDK (couchbase-jvm-clients): the folders that are this
   * SDK and its performer, e.g. ["kotlin-client/", "kotlin-fit-performer/"]. A commit is a
   * change to this SDK only if it touches one of these or a shared path. Leave it out and every
   * commit to the repo counts.
   */
  paths?: string[];
  /**
   * Folders shared with sibling SDKs that ship in this SDK, e.g. ["core-io/"]: a change here
   * is a change to every SDK listing it.
   */
  sharedCorePaths?: string[];
  /**
   * Shared test-harness folders, e.g. ["core-fit-performer/"]: a change here can make every
   * sibling SDK fail without being an SDK bug, so it is shown but never counted as an SDK change.
   */
  sharedHarnessPaths?: string[];
  /**
   * SDKs built on a common core share a family (e.g. "jvm"), for comparing across SDKs. Give it
   * only to SDKs that really are built on that core: the cross-SDK verdict "the jvm SDKs fail
   * it; the others pass" counts every SDK in the family.
   */
  family?: string;
  /**
   * For an SDK that is not a language's Couchbase SDK - an Operational Insights or Columnar
   * SDK - the Couchbase SDK of the same language, e.g. "java" for insights-java. The overview
   * shows them in one row (one team), in that SDK's family section. Not the same as family:
   * insights-node is in the Node.js row, but it is not built on the C++ core.
   */
  language?: string;
}

/**
 * The overview's sections: one per family, holding each language whose Couchbase SDK is in
 * that family. A family with no entry here is shown under its own name.
 */
export const FAMILY_SECTIONS: Record<string, { title: string; description: string }> = {
  cxx: {
    title: "C++ core",
    description: "The Couchbase SDKs here are built on the C++ SDK's core (couchbase-cxx-client). The Operational Insights SDKs beside them are not.",
  },
  jvm: {
    title: "JVM",
    description: "The Couchbase SDKs and the Columnar SDK here are built on core-io. The Operational Insights SDK is not.",
  },
};


/** What every SDK in couchbase-jvm-clients shares: the repo, the core they're built on, and the FIT harness. */
const JVM: Pick<HealthOptIn, "repo" | "family" | "sharedCorePaths" | "sharedHarnessPaths"> = {
  repo: "couchbase/couchbase-jvm-clients",
  family: "jvm",
  sharedCorePaths: ["core-io/", "core-io-deps/", "protostellar/", "bom/", "pom.xml", ".mvn/"],
  sharedHarnessPaths: ["core-fit-performer/", "fit-performer-protocol/", "test-utils/"],
};

export const HEALTH_OPT_INS: Partial<Record<SdkValue, HealthOptIn>> = {
  dotnet: {
    repo: "couchbase/couchbase-net-client",
    workflows: ["fit-testing-dotnet.yml"],
    branch: "master",
  },
  go: {
    repo: "couchbase/gocb",
    workflows: ["fit-test.yml"],
  },
  // couchbase-jvm-clients holds four SDKs, one nightly workflow each. Scala, Kotlin and
  // Columnar are built on core-io directly, as java-client is: a core-io change is a change to
  // all of them, a java-client change only to Java.
  java: {
    ...JVM,
    workflows: ["fit-testing-java.yml"],
    paths: ["java-client/", "java-fit-performer/", "tracing-opentelemetry/", "tracing-opentelemetry-deps/", "metrics-opentelemetry/"],
  },
  scala: {
    ...JVM,
    workflows: ["fit-testing-scala.yml"],
    paths: ["scala-client/", "scala-implicits/", "scala-fit-performer/"],
  },
  kotlin: {
    ...JVM,
    workflows: ["fit-testing-kotlin.yml"],
    paths: ["kotlin-client/", "kotlin-fit-performer/"],
  },
  "columnar-java": {
    ...JVM,
    workflows: ["fit-testing-java-columnar.yml"],
    paths: ["columnar-java-client/", "columnar-java-fit-performer/", "columnar-fit-performer-shared/"],
    language: "java",
  },
  // Python, Node.js, PHP and Ruby are built on the C++ SDK's core (couchbase-cxx-client): a test
  // failing on all of them, and passing elsewhere, points at the shared core.
  cpp: {
    repo: "couchbase/couchbase-cxx-client",
    workflows: ["fit-test.yml"],
    family: "cxx",
  },
  python: {
    repo: "couchbase/couchbase-python-client",
    workflows: ["fit-test.yml"],
    family: "cxx",
  },
  node: {
    repo: "couchbase/couchnode",
    workflows: ["fit-test.yml"],
    family: "cxx",
  },
  php: {
    repo: "couchbase/couchbase-php-client",
    workflows: ["fit-test.yml"],
    family: "cxx",
  },
  ruby: {
    repo: "couchbase/couchbase-ruby-client",
    workflows: ["fit-tests.yml"],
    family: "cxx",
  },
  // Rust is its own SDK, built on no other SDK's core.
  rust: {
    repo: "couchbase/couchbase-rs",
    workflows: ["fit-test.yml"],
  },
  // The Operational Insights SDKs. Each is its own client, built on no other SDK's core, so none
  // has a family; language puts it in the row of its language's Couchbase SDK.
  "insights-dotnet": {
    repo: "couchbase/operational-insights-dotnet-client",
    workflows: ["fit-testing-dotnet.yml"],
    language: "dotnet",
  },
  "insights-go": {
    repo: "couchbase/gocbinsights",
    workflows: ["fit-test.yml"],
    language: "go",
  },
  "insights-java": {
    repo: "couchbase/couchbase-insights-jvm-clients",
    workflows: ["fit-testing-java.yml"],
    language: "java",
  },
  "insights-node": {
    repo: "couchbase/operational-insights-nodejs-client",
    workflows: ["fit-testing-node.yml"],
    language: "node",
  },
  "insights-python": {
    repo: "couchbase/operational-insights-python-client",
    workflows: ["fit-testing-python.yml"],
    language: "python",
  },
};

/** Problems with one entry, as sentences; empty when it is valid. */
export function validateOptIn(sdk: string, o: unknown): string[] {
  const problems: string[] = [];
  if (!sdkByValue(sdk)) problems.push(`"${sdk}" is not an SDK in src/util/sdk/sdks.ts`);
  const e = o as Partial<HealthOptIn> | null;
  if (!e || typeof e !== "object") return [...problems, "the entry must be an object"];
  if (typeof e.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(e.repo)) problems.push(`repo must be "owner/name", got ${JSON.stringify(e.repo)}`);
  if (!Array.isArray(e.workflows) || e.workflows.length === 0 || !e.workflows.every((w) => typeof w === "string" && /\.ya?ml$/.test(w))) {
    problems.push("workflows must be a non-empty list of workflow file names (e.g. fit-testing-java.yml)");
  }
  if (e.branch !== undefined && (typeof e.branch !== "string" || !e.branch)) problems.push("branch, when given, must be a branch name");
  for (const field of ["paths", "sharedCorePaths", "sharedHarnessPaths"] as const) {
    const v = e[field];
    if (v === undefined) continue;
    if (!Array.isArray(v) || v.length === 0 || !v.every((p) => typeof p === "string" && /^[\w.-][\w./-]*$/.test(p) && !p.includes(".."))) {
      problems.push(`${field}, when given, must be a non-empty list of repo-relative paths (folders end in /)`);
    }
  }
  if ((e.sharedCorePaths || e.sharedHarnessPaths) && !e.paths) problems.push("sharedCorePaths and sharedHarnessPaths need paths too");
  if (e.family !== undefined && (typeof e.family !== "string" || !/^[a-z][a-z0-9-]*$/.test(e.family))) problems.push("family, when given, must be a lower-case name like jvm");
  if (e.language !== undefined) {
    const own = sdkByValue(sdk);
    const lang = typeof e.language === "string" ? sdkByValue(e.language) : undefined;
    if (!lang || lang.family !== "operational") problems.push(`language, when given, must be a Couchbase SDK in src/util/sdk/sdks.ts, like java; got ${JSON.stringify(e.language)}`);
    else if (own?.family === "operational") problems.push("language is only for SDKs that are not a Couchbase SDK: a Couchbase SDK is its own language");
  }
  return problems;
}

/** Problems across entries: SDKs that share a repo must not share a workflow, or own the same paths. */
export function validateOptInSet(entries: Record<string, HealthOptIn>): string[] {
  const problems: string[] = [];
  const list = Object.entries(entries);
  for (const [i, [a, ea]] of list.entries()) {
    for (const [b, eb] of list.slice(i + 1)) {
      if (ea.repo !== eb.repo) continue;
      const wf = ea.workflows.filter((w) => eb.workflows.includes(w));
      if (wf.length) problems.push(`${a} and ${b} both claim ${wf.join(", ")} in ${ea.repo}: each nightly workflow must run one SDK`);
      if (!ea.paths || !eb.paths) {
        problems.push(`${a} and ${b} share ${ea.repo}, so each needs paths saying which part of it is that SDK`);
        continue;
      }
      const overlap = ea.paths.filter((p) => eb.paths!.some((q) => p.startsWith(q) || q.startsWith(p)));
      if (overlap.length) problems.push(`${a} and ${b} both own ${overlap.join(", ")}: shared code belongs in sharedCorePaths`);
    }
  }
  return problems;
}

/** The committed opt-ins, with FIT_HEALTH_OPT_INS entries merged over them. Throws on an invalid entry. */
export function loadOptIns(env: NodeJS.ProcessEnv = process.env): Record<string, HealthOptIn & { local?: true }> {
  const out: Record<string, HealthOptIn & { local?: true }> = { ...(HEALTH_OPT_INS as Record<string, HealthOptIn>) };
  const file = env[HEALTH_OPT_INS_ENV_VAR]?.trim();
  if (file) {
    if (!existsSync(file)) throw new Error(`${HEALTH_OPT_INS_ENV_VAR} points at ${file}, which does not exist`);
    const local = JSON5.parse<Record<string, unknown>>(readFileSync(file, "utf8"));
    for (const [sdk, entry] of Object.entries(local)) out[sdk] = { ...(entry as HealthOptIn), local: true };
  }
  for (const [sdk, entry] of Object.entries(out)) {
    const problems = validateOptIn(sdk, entry);
    if (problems.length) throw new Error(`Invalid fit health opt-in for ${sdk}${entry.local ? ` (from ${file})` : ""}: ${problems.join("; ")}`);
  }
  const across = validateOptInSet(out);
  if (across.length) throw new Error(`Invalid fit health opt-ins: ${across.join("; ")}`);
  return out;
}

export function healthOptIn(sdk: string, env: NodeJS.ProcessEnv = process.env): (HealthOptIn & { local?: true }) | undefined {
  return loadOptIns(env)[sdk];
}
