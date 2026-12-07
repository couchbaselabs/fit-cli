import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sdkByValue } from "../../../../util/sdk/sdks.js";
import type { ClusterCommandExecutor } from "../../../../cluster/cluster-create/allocate-cluster.js";
import type { SelectedCluster } from "../../../../cluster/cluster-select/cluster-select.js";
import type { ResolvedExecutionGroup, ResolvedFunctionalExecutionGroup, ResolvedSituationalExecutionRun } from "../../../shared/definition/resolve-definition.js";
import type { ExecutionOverride } from "../../select-execution-target/select-execution-target.js";
import type { FitExecutionContext } from "../../../shared/util/remote-fit-run.js";
import type { OtelContainerHandle, OtelStackHandle } from "../../../external-services/otel/start/start-otel-stack.js";
import {
  cbdinoclusterSetupFailed,
  finalizeRunFromDefinition,
  runLabelParts,
  runTests,
  repoDirOverrideConflictsWithRemote,
  scopedPromptId,
  setupCluster,
  situationalCbdinoSettings,
  teardownRun,
  testFailureFacts,
} from "../run-from-definition.js";
import { formatRunLabel } from "../../../shared/util/run-labels.js";
import { loadEnvironments } from "../../../util/environments.js";

function functionalCycle(): ResolvedFunctionalExecutionGroup {
  const sdk = sdkByValue("java");
  assert.ok(sdk);
  return {
    type: "functional",
    path: { instanceIndex: 0, clusterIndex: 0 },
    instance: { kind: "localhost" },
    clusterMode: "cbdinocluster",
    cng: false,
    capellaEnvironment: "dev",
    cbdinocluster: {
      config: { nodes: [{ count: 1, version: "8.1.0-2188", services: ["kv"] }] },
      onClusterExists: "destroyAndRecreate",
    },
    sessions: [
      {
        sdk,
        performerPort: 8060,
        onPortInUse: "restart",
        path: { instanceIndex: 0, clusterIndex: 0, sessionIndex: 0 },
        runs: [
          {
            type: "functional",
            path: { instanceIndex: 0, clusterIndex: 0, sessionIndex: 0, runIndex: 0 },
            sdk,
            performerPort: 8060,
            testSelection: { allTests: [], selectedTests: [] },
            onPortInUse: "restart",
            extraMavenArgs: [],
          },
          {
            type: "functional",
            path: { instanceIndex: 0, clusterIndex: 0, sessionIndex: 0, runIndex: 1 },
            sdk,
            performerPort: 8061,
            testSelection: { allTests: [], selectedTests: [] },
            onPortInUse: "restart",
            extraMavenArgs: [],
          },
        ],
      },
    ],
  };
}

function executor(): ClusterCommandExecutor {
  return {
    description: "test target",
    run: () => Promise.resolve(),
    runHiddenUntilFailure: () => Promise.resolve(),
    capture: () => Promise.resolve(""),
    streamToTerminalAndFile: () => Promise.resolve(),
    targetFilePath: (path) => path,
    stageFile: (path) => Promise.resolve(path),
    collectFile: (_targetPath: string, localPath: string) => Promise.resolve(localPath),
    commandAvailable: () => Promise.resolve(true),
  };
}

function cluster() {
  return {
    scheme: "couchbase" as const,
    defaultHostname: "localhost",
    flavour: "self-managed" as const,
    credentials: { username: "Administrator", password: "password" },
    tls: null,
  };
}

function capellaCluster() {
  return {
    scheme: "couchbases" as const,
    defaultHostname: "cb.abc.cloud.couchbase.com",
    flavour: "production-capella" as const,
    credentials: { username: "Administrator", password: "password" },
    tls: {},
  };
}

function cngCluster() {
  return {
    ...cluster(),
    cng: { performerConnectionString: "couchbase2://localhost:18098", tls: {} },
  };
}

function iteration(selectedCluster: SelectedCluster = cluster()) {
  const sdk = sdkByValue("java");
  assert.ok(sdk);
  return {
    type: "functional" as const,
    path: { instanceIndex: 0, clusterIndex: 0, sessionIndex: 0, runIndex: 0 },
    sdk,
    cluster: selectedCluster,
    performerPort: 8060,
    testSelection: { allTests: [], selectedTests: [] },
    onPortInUse: "restart" as const,
    extraMavenArgs: [],
  };
}

function fitExecutionContext(): FitExecutionContext {
  return {
    kind: "local",
    description: "test execution",
    target: {
      kind: "local",
      streamsOutputLive: true,
      description: "this machine",
      run: () => Promise.resolve(),
      capture: () => Promise.resolve(""),
      runHiddenUntilFailure: () => Promise.resolve(),
      putFile: () => Promise.resolve(),
      getFile: () => Promise.resolve(),
    },
    rootDir: "/tmp/root",
    fitPerformerDir: "/tmp/performer",
    dockerCommand: "docker",
    artifacts: [],
    details: [],
    gerritSshAuth: () => Promise.resolve({}),
    ensureWorkspace: () => Promise.resolve(true),
    run: () => Promise.resolve(),
    capture: () => Promise.resolve(""),
    runHiddenUntilFailure: () => Promise.resolve(),
    streamToTerminalAndFile: () => Promise.resolve(),
    streamToArtifactFile: () => Promise.resolve(),
    streamToArtifactFileInBackground: () => Promise.resolve({ drain: () => Promise.resolve() }),
    targetFilePath: (path) => path,
    stageFile: (path) => Promise.resolve(path),
    collectFile: (_targetPath: string, localPath: string) => Promise.resolve(localPath),
    removeTree: () => Promise.resolve(),
    runArtifactsDir: () => "/tmp/root/artifacts/run",
    collectJunitArtifacts: () => Promise.resolve([]),
    collectResultsDir: () => Promise.resolve(undefined),
    pathExists: () => Promise.resolve(true),
    commandAvailable: () => Promise.resolve(true),
    performerRunArgs: () => [],
  };
}

test("setupCluster applies the allocated cbdinocluster to every functional iteration in the cycle", async () => {
  const cycle = functionalCycle();
  const execution = executor();
  let receivedExecution: ClusterCommandExecutor | undefined;

  const result = await setupCluster(cycle, execution, (_plan, passedExecution) => {
    receivedExecution = passedExecution;
    return Promise.resolve({
      allocated: true,
      clusterId: "cluster-id",
      cbdinocluster: "cbdinocluster",
      cluster: cluster(),
      artifacts: [],
      details: [],
    });
  });

  assert.equal(receivedExecution, execution);
  assert.deepEqual(result.group.sessions.flatMap((s) => s.runs.map((r) => r.cluster)), [cluster(), cluster()]);
});

test("setupCluster leaves the iterations unchanged when allocation fails", async () => {
  const result = await setupCluster(functionalCycle(), executor(), () =>
    Promise.resolve({
      allocated: false,
      artifacts: [],
      details: [],
    }),
  );

  assert.deepEqual(result.group.sessions.flatMap((s) => s.runs.map((r) => r.cluster)), [undefined, undefined]);
});

test("cbdinoclusterSetupFailed flags a missing cycle cluster after the cluster phase ran", () => {
  assert.equal(cbdinoclusterSetupFailed(functionalCycle(), true), true);

  const resolved = functionalCycle();
  resolved.sessions = resolved.sessions.map((session) => ({
    ...session,
    runs: session.runs.map((iteration) => ({ ...iteration, cluster: cluster() })),
  }));
  assert.equal(cbdinoclusterSetupFailed(resolved, true), false);
  assert.equal(cbdinoclusterSetupFailed(functionalCycle(), false), false);
});

test("finalizeRunFromDefinition writes AGENTS.md and includes it in artifacts", () => {
  const runDir = mkdtempSync(join(tmpdir(), "fit-cli-run-from-definition-"));
  const result = finalizeRunFromDefinition([
    {
      filename: "instances/0/clusters/0/sessions/0/runs/0/driver.log",
      explanation: "FIT test-driver stdout/stderr captured for this run",
    },
  ], [], runDir);

  assert.deepEqual(result.artifacts.map((artifact) => artifact.filename), [
    "instances/0/clusters/0/sessions/0/runs/0/driver.log",
    "AGENTS.md",
  ]);
  const written = readFileSync(join(runDir, "AGENTS.md"), "utf8");
  assert.match(written, /instances\/0\/clusters\/0\/sessions\/0\/runs\/0\/driver\.log/);
});

test("runTests stops before later steps when the cluster REST sanity check fails", async () => {
  let generatedFitConfig = false;
  let checkedPerformer = false;
  let ranDriver = false;

  await assert.rejects(
    () =>
      runTests(fitExecutionContext(), "connection", iteration(), undefined, {
        runClusterDiagFn: () => Promise.resolve(false),
        generateFitConfigurationFn: () => {
          generatedFitConfig = true;
          return { path: "/tmp/fit.json", artifacts: [], details: [] };
        },
        runPerformerClusterSanityCheckFn: () => {
          checkedPerformer = true;
          return Promise.resolve({ ok: true, artifacts: [], details: [] });
        },
        runTestDriverFn: () => {
          ranDriver = true;
          return Promise.resolve({ ok: true, logFile: "/tmp/driver.log", artifacts: [], details: [] });
        },
      }),
    { message: "Cluster sanity test failed; this execution group cannot continue." },
  );

  assert.equal(generatedFitConfig, false);
  assert.equal(checkedPerformer, false);
  assert.equal(ranDriver, false);
});


test("runTests throws FatalToSession when the test driver reports failure", async () => {
  await assert.rejects(
    () =>
      runTests(fitExecutionContext(), "connection", iteration(), undefined, {
        runClusterDiagFn: () => Promise.resolve(true),
        generateFitConfigurationFn: () => ({ path: "/tmp/fit.json", artifacts: [], details: [] }),
        runPerformerClusterSanityCheckFn: () => Promise.resolve({ ok: true, artifacts: [], details: [] }),
        runTestDriverFn: () => Promise.resolve({ ok: false, logFile: "/tmp/driver.log", artifacts: [], details: [] }),
      }),
    { message: "FIT tests failed — check the test-driver log for details." },
  );
});

test("runTests throws FatalToSession when performer sanity fails", async () => {
  await assert.rejects(
    () =>
      runTests(fitExecutionContext(), "connection", iteration(), undefined, {
        runClusterDiagFn: () => Promise.resolve(true),
        generateFitConfigurationFn: () => ({ path: "/tmp/fit.json", artifacts: [], details: [] }),
        runPerformerClusterSanityCheckFn: () => Promise.resolve({ ok: false, artifacts: [], details: [] }),
        runTestDriverFn: () => Promise.resolve({ ok: true, logFile: "/tmp/driver.log", artifacts: [], details: [] }),
      }),
    { message: "Performer cluster sanity check failed; stopping this iteration." },
  );
});

test("runTests enables resourceCreation for a self-managed cbdinocluster run", async () => {
  let receivedFitConfig: { config?: Record<string, unknown> } | undefined;
  await runTests(fitExecutionContext(), "cbdinocluster", iteration(), undefined, {
    runClusterDiagFn: () => Promise.resolve(true),
    generateFitConfigurationFn: (_cluster, _dir, _path, _port, fitConfig) => {
      receivedFitConfig = fitConfig;
      return { path: "/tmp/fit.json", artifacts: [], details: [] };
    },
    runPerformerClusterSanityCheckFn: () => Promise.resolve({ ok: true, artifacts: [], details: [] }),
    runTestDriverFn: () => Promise.resolve({ ok: true, logFile: "/tmp/driver.log", artifacts: [], details: [] }),
  }, "7.6.0");

  assert.ok(receivedFitConfig?.config?.resourceCreation, "expected resourceCreation for a self-managed run");
});

test("runTests leaves resourceCreation off for a Capella cbdinocluster run (no Docker deployer)", async () => {
  let receivedFitConfig: { config?: Record<string, unknown> } | undefined;
  await runTests(fitExecutionContext(), "cbdinocluster", iteration(capellaCluster()), undefined, {
    runClusterDiagFn: () => Promise.resolve(true),
    generateFitConfigurationFn: (_cluster, _dir, _path, _port, fitConfig) => {
      receivedFitConfig = fitConfig;
      return { path: "/tmp/fit.json", artifacts: [], details: [] };
    },
    runPerformerClusterSanityCheckFn: () => Promise.resolve({ ok: true, artifacts: [], details: [] }),
    runTestDriverFn: () => Promise.resolve({ ok: true, logFile: "/tmp/driver.log", artifacts: [], details: [] }),
  }, "7.6.0");

  assert.equal(receivedFitConfig?.config?.resourceCreation, undefined);
});

test("runTests leaves resourceCreation off for a CNG cbdinocluster run (no Docker deployer)", async () => {
  let receivedFitConfig: { config?: Record<string, unknown> } | undefined;
  await runTests(fitExecutionContext(), "cbdinocluster", iteration(cngCluster()), undefined, {
    runClusterDiagFn: () => Promise.resolve(true),
    generateFitConfigurationFn: (_cluster, _dir, _path, _port, fitConfig) => {
      receivedFitConfig = fitConfig;
      return { path: "/tmp/fit.json", artifacts: [], details: [] };
    },
    runPerformerClusterSanityCheckFn: () => Promise.resolve({ ok: true, artifacts: [], details: [] }),
    runTestDriverFn: () => Promise.resolve({ ok: true, logFile: "/tmp/driver.log", artifacts: [], details: [] }),
  }, "7.6.0");

  assert.equal(receivedFitConfig?.config?.resourceCreation, undefined);
});

function groupWithKind(kind: "aws" | "gcp" | "localhost"): ResolvedExecutionGroup {
  return { instance: { kind } } as unknown as ResolvedExecutionGroup;
}

const DEFINITION_OVERRIDE: ExecutionOverride = { kind: "definition" };
const LOCALHOST_OVERRIDE: ExecutionOverride = { kind: "localhost" };
const AWS_OVERRIDE: ExecutionOverride = { kind: "aws" };
const EXISTING_OVERRIDE: ExecutionOverride = { kind: "existing", existing: { instanceId: "i-0123456789abcdef0" } };

test("repoDirOverrideConflictsWithRemote is true when the definition puts an AWS group on it and the override honours the definition", () => {
  assert.equal(
    repoDirOverrideConflictsWithRemote(["transactions-fit-performer"], DEFINITION_OVERRIDE, [groupWithKind("aws")]),
    true,
  );
});

test("repoDirOverrideConflictsWithRemote is true for a GCP group too", () => {
  assert.equal(
    repoDirOverrideConflictsWithRemote(["transactions-fit-performer"], DEFINITION_OVERRIDE, [groupWithKind("gcp")]),
    true,
  );
});

test("repoDirOverrideConflictsWithRemote is false with no active overrides, even against an AWS instance", () => {
  assert.equal(repoDirOverrideConflictsWithRemote([], DEFINITION_OVERRIDE, [groupWithKind("aws")]), false);
});

test("repoDirOverrideConflictsWithRemote is false when every group's declared instance is localhost", () => {
  assert.equal(
    repoDirOverrideConflictsWithRemote(["transactions-fit-performer"], DEFINITION_OVERRIDE, [groupWithKind("localhost")]),
    false,
  );
});

test("repoDirOverrideConflictsWithRemote is false when an interactive run overrides an AWS-declared group onto localhost", () => {
  assert.equal(
    repoDirOverrideConflictsWithRemote(["transactions-fit-performer"], LOCALHOST_OVERRIDE, [groupWithKind("aws")]),
    false,
  );
});

test("repoDirOverrideConflictsWithRemote is true when an interactive run forces a fresh EC2 instance, even if every group is declared localhost", () => {
  assert.equal(
    repoDirOverrideConflictsWithRemote(["transactions-fit-performer"], AWS_OVERRIDE, [groupWithKind("localhost")]),
    true,
  );
});

test("repoDirOverrideConflictsWithRemote is true when an interactive run forces an existing EC2 instance", () => {
  assert.equal(
    repoDirOverrideConflictsWithRemote(["transactions-fit-performer"], EXISTING_OVERRIDE, [groupWithKind("localhost")]),
    true,
  );
});

test("scopedPromptId leaves ids unscoped for single-preset runs", () => {
  // No scope: id must stay byte-for-byte identical so existing replay logs still match.
  assert.equal(scopedPromptId("run-from-definition.teardown.leave-up", undefined), "run-from-definition.teardown.leave-up");
});

test("scopedPromptId suffixes with the preset scope so grouped presets don't collide", () => {
  // A preset group reuses the same base id per preset; the scope keeps them distinct
  // (this is what stops the replay "used more than once" guard from firing).
  const a = scopedPromptId("run-from-definition.teardown.leave-up", "op-onprem-func-lite");
  const b = scopedPromptId("run-from-definition.teardown.leave-up", "op-cng-func-lite");
  assert.equal(a, "run-from-definition.teardown.leave-up.op-onprem-func-lite");
  assert.notEqual(a, b);
});

test("situationalCbdinoSettings uses environments.json5's capellaClusterVersion when no override is given", () => {
  const settings = situationalCbdinoSettings(false, false);
  assert.equal(settings.version, loadEnvironments().defaults.capellaClusterVersion);
});

test("situationalCbdinoSettings uses the override version for a non-CNG run", () => {
  const settings = situationalCbdinoSettings(false, false, "8.0-stable");
  assert.equal(settings.version, "8.0-stable");
});

test("situationalCbdinoSettings uses environments.json5's cngClusterVersion for a CNG run with no override", () => {
  assert.equal(situationalCbdinoSettings(true, false).version, loadEnvironments().defaults.cngClusterVersion);
});

test("situationalCbdinoSettings uses the override version for a CNG run", () => {
  assert.equal(situationalCbdinoSettings(true, false, "8.0.2-5503").version, "8.0.2-5503");
});

test("situationalCbdinoSettings asks for gateway ingress for a CNG run, so the driver verifies TLS", () => {
  assert.equal(situationalCbdinoSettings(true, false).cao?.ingress, "gateway");
  assert.equal(situationalCbdinoSettings(false, false).cao, undefined);
});

test("situationalCbdinoSettings asks for debug CNG logging for a CNG run", () => {
  assert.equal(situationalCbdinoSettings(true, false).cao?.gatewayLogLevel, "debug");
});

test("situationalCbdinoSettings leaves deployer unset for an aws instance (driver defaults to aws)", () => {
  const settings = situationalCbdinoSettings(false, false, undefined, "aws");
  assert.equal(settings.deployer, undefined);
});

test("situationalCbdinoSettings sets deployer to gcp for a gcp instance", () => {
  const settings = situationalCbdinoSettings(false, false, undefined, "gcp");
  assert.equal(settings.deployer, "gcp");
  assert.equal(settings.region, loadEnvironments().defaults.gcp?.region);
});

const failedTestRun = (summary?: { testsRun: number; failures: number; errors: number; skipped: number }) => ({
  ok: false,
  logFile: "/tmp/test-driver.log",
  artifacts: [],
  details: [],
  ...(summary ? { summary } : {}),
});

test("testFailureFacts: surefire reported failures, so the test-results table explains the run", () => {
  const facts = testFailureFacts(failedTestRun({ testsRun: 3655, failures: 491, errors: 0, skipped: 0 }));
  assert.equal(facts.explainedByTestResults, true);
});

test("testFailureFacts: surefire reported errors, so the test-results table explains the run", () => {
  const facts = testFailureFacts(failedTestRun({ testsRun: 10, failures: 0, errors: 2, skipped: 0 }));
  assert.equal(facts.explainedByTestResults, true);
});

test("testFailureFacts: an all-green surefire report explains nothing — the command itself failed", () => {
  const facts = testFailureFacts(failedTestRun({ testsRun: 10, failures: 0, errors: 0, skipped: 0 }));
  assert.equal(facts.explainedByTestResults, false);
});

test("testFailureFacts: no surefire report at all leaves the table with nothing to show", () => {
  const facts = testFailureFacts(failedTestRun());
  assert.equal(facts.explainedByTestResults, false);
});

function situationalRun(overrides: Partial<ResolvedSituationalExecutionRun> = {}): ResolvedSituationalExecutionRun {
  const sdk = sdkByValue("java");
  assert.ok(sdk);
  return {
    type: "situational",
    path: { instanceIndex: 0, sessionIndex: 0, runIndex: 0, clusterlessSession: true },
    sdk,
    performerPort: 8060,
    performerVersion: "main",
    onPortInUse: "restart",
    testSelection: { allTests: [], selectedTests: [], presets: ["standard-qe"] },
    extraMavenArgs: [],
    cng: false,
    ...overrides,
  };
}

function otelStackHandle(): OtelStackHandle {
  const container = (name: string): OtelContainerHandle => ({
    containerId: `${name}-container`,
    logFile: `/tmp/run/instances/0/otel/${name}.log`,
    logStream: { drain: () => Promise.resolve() },
  });
  return {
    service: "otel",
    collector: container("collector"),
    jaeger: container("jaeger"),
    prometheus: container("prometheus"),
    endpoints: {
      collector: { otlpGrpc: "http://host.docker.internal:4317", otlpHttp: "http://host.docker.internal:4318" },
      jaeger: { queryGrpc: "localhost:16685" },
      prometheus: { baseUrl: "http://localhost:9090" },
    },
    artifacts: [],
    details: [],
  };
}

function teardownInputs(overrides: Partial<Parameters<typeof teardownRun>[0]> = {}): Parameters<typeof teardownRun>[0] {
  return {
    execution: fitExecutionContext(),
    teardown: { kind: "local" },
    performers: [],
    performerStates: [],
    externalServices: [],
    results: [],
    ...overrides,
  };
}

test("a situational run's label names the cluster its test-driver will create, by version", () => {
  // A situational run has no cluster in the definition, so without the version the two runs of a
  // release preset — same preset, one server version each — end up labelled identically.
  const label = (version: string) =>
    formatRunLabel(situationalRun().path, runLabelParts("aws", undefined, situationalRun({ version })));
  assert.equal(label("8.0"), "aws1 / Capella:8.0 / java:main / situational:standard-qe");
  assert.equal(label("7.6"), "aws1 / Capella:7.6 / java:main / situational:standard-qe");
});

test("a situational run that names no version is labelled with the environments default", () => {
  const parts = runLabelParts("aws", undefined, situationalRun());
  assert.equal(parts.clusterVersion, loadEnvironments().defaults.capellaClusterVersion);
});

test("a CNG situational run is labelled with CNG's pinned version, and isn't a Capella cluster", () => {
  const cngVersion = loadEnvironments().defaults.cngClusterVersion;
  const parts = runLabelParts("aws", undefined, situationalRun({ cng: true }), undefined, true);
  assert.equal(parts.clusterVersion, cngVersion);
  assert.equal(parts.capella, undefined);
  assert.equal(formatRunLabel(situationalRun().path, parts), `aws1 / ${cngVersion} / java:main / situational:cng:standard-qe`);
});

test("a CNG situational run that names a version is labelled with it", () => {
  const parts = runLabelParts("aws", undefined, situationalRun({ cng: true, version: "8.0.2-5503" }), undefined, true);
  assert.equal(parts.clusterVersion, "8.0.2-5503");
});

test("a fitConfig override of situational.cbdino.version is what the label reports", () => {
  const run = situationalRun({ version: "8.0", fitConfig: { config: { situational: { cbdino: { version: "8.0.2-5503" } } } } });
  assert.equal(runLabelParts("aws", undefined, run).clusterVersion, "8.0.2-5503");
});

// A run against a pre-existing cluster whose performer the failure path already stopped
// leaves nothing to prompt about, and used to return before the external service was
// dumped — leaking the containers and losing the run's traces and metrics, on exactly the
// failing runs where they're wanted.
test("teardownRun dumps and stops every active external service even when there is nothing to leave up", async () => {
  let stopped = 0;
  const { leftUp, output } = await teardownRun(teardownInputs({ externalServices: [otelStackHandle()] }), {
    stopExternalServiceFn: () => {
      stopped++;
      return Promise.resolve({
        artifacts: [{ filename: "/tmp/run/instances/0/otel/metrics.json", explanation: "metrics" }],
        details: [{ label: "Replay this run's traces/metrics", value: "fit external-services otel replay /tmp/run" }],
      });
    },
  });

  assert.equal(stopped, 1);
  assert.equal(leftUp, false);
  // The dump's artifacts and details have to reach the caller, or the replay command
  // never makes it into the run's output.
  assert.deepEqual(output.artifacts.map((a) => a.filename), ["/tmp/run/instances/0/otel/metrics.json"]);
  assert.deepEqual(output.details.map((d) => d.label), ["Replay this run's traces/metrics"]);
});

test("teardownRun has nothing to stop when the run never started an external service", async () => {
  let stopped = 0;
  const { leftUp, output } = await teardownRun(teardownInputs(), {
    stopExternalServiceFn: () => {
      stopped++;
      return Promise.resolve({ artifacts: [], details: [] });
    },
  });

  assert.equal(stopped, 0);
  assert.equal(leftUp, false);
  assert.deepEqual(output, { artifacts: [], details: [] });
});
