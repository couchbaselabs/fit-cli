/**
 * Workflow: run FIT tests from a `fit` definition file. The cluster, SDK and
 * test selection all come from the file; the only prompts are where to execute
 * the run (local or a clean EC2 instance) and, at the end, whether to leave
 * everything up for debugging.
 *
 * Runs come in two flavours. `functional` runs test against the shared cluster
 * set up once for the execution group. `situational` runs (FIT/SIT) let
 * the test-driver build and manage their own cluster via cbdino and stream
 * timeseries results to a database, so they skip the shared cluster entirely —
 * their cbdino + database settings live under each run's situational settings
 * block (see resolve-definition.ts and build-situational-configuration.ts).
 *
 * The cluster is shared across the whole execution group; each run stands up its own
 * performer and runs its own tests. Provisioning an instance, preparing its
 * workspace, standing up a cluster and building a performer are all slow, so a
 * run can leave them up; a later run can then reuse them via the performer's
 * `onPortInUse: reuse` and the cluster's `useExisting` settings.
 *   bun run run definition <file.yaml>
 *
 * Run on its own:
 *   bun src/fit/functional/run-from-definition/run-from-definition.ts <file.yaml>
 *
 * Existing-cluster modes (`setup.cluster.connection` and
 * `setup.cluster.useExisting`) are resolved directly from the file; a
 * cbdinocluster plan is allocated during the cluster phase.
 */
import { randomUUID } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  artifactFromPath,
  combineArtifacts,
  combineDetails,
  type Artifact,
  type Detail,
  type RecordedFailure,
  type RunOutput,
} from "../../../util/non-fit/artifacts.js";
import { isMain, runCli } from "../../../util/non-fit/cli.js";
import { activeRepoDirOverrideNames } from "../../util/repo-dir-overrides.js";
import { checkLocalCapellaEndpointReachable } from "../util/check-local-capella-control-plane.js";
import { clearLogContext, fitCliError, fitCliWarn, popLogContext, runScriptPrefix, setLogContext } from "../../../util/non-fit/fit-cli-log.js";
import { run as runLocalCommand } from "../../../util/non-fit/proc.js";
import {
  defaultsToNonInteractive,
  ensureRunDir,
  extractInteractiveFlag,
  extractCbcollectFlag,
  clusterRunDir,
  instanceRunDir,
  runRunDir,
  type DefinitionRunPath,
} from "../../../util/non-fit/replay.js";
import { clusterLabel as clusterSegmentLabel, formatRunLabel, instanceLabel, performerLabel, runLabel, type RunLabelParts } from "../../shared/util/run-labels.js";
import { confirm, select } from "../../../util/non-fit/prompts.js";
import { DEFAULT_CAPELLA_ENV, resolveCapellaConfig, resolveFitPerformerDir, resolveGithubCredentials, resolveRosaCredentials } from "../../util/config.js";
import { ssmStartSessionCommand, terminateInstanceCommand } from "../../util/aws/lifecycle-warning.js";
import { gcpDebugAccessCommand, gcpTerminateInstanceCommand } from "../../util/gcp/lifecycle-warning.js";
import { buildSlackRunResults, postSlackRunResults } from "../../slack/post-run-summary.js";
import type { SlackRunResult } from "../../slack/util/slack-results.js";
import { deleteVpcEndpointsForCluster } from "../../../cloud/util/aws/delete-vpc-endpoints.js";
import { checkAwsCredentials, type AwsCredentials } from "../../../cloud/util/aws/identity.js";
import { checkGcpCredentials } from "../../../cloud/util/gcp/identity.js";
import { requireGcpConfig } from "../../util/gcp/fit-instance.js";
import {
  localClusterCommandExecutor,
  type ClusterCommandExecutor,
} from "../../../cluster/cluster-create/allocate-cluster.js";
import type { SelectedCluster } from "../../../cluster/cluster-select/cluster-select.js";
import { runClusterDiag } from "../../../cluster/cluster-diag/cluster-diag.js";
import { printClusterUiAccess } from "../../../cluster/cluster-diag/cluster-ui-link.js";
import { prepareCbdinoclusterInit, remoteCbdinoclusterCloudEnabled, removeCapellaApiKeyPool, removeCluster, removeRunCapellaClusters, setupDeclarativeCluster } from "../../../cluster/cluster-create/setup-declarative-cluster.js";
import { allocatePurpose } from "../../../cluster/cluster-create/allocate-purpose.js";
import { capellaFunctionalCbdinoclusterInitArgs, capellaAnalyticsCbdinoclusterInitArgs, DEFAULT_CBDINOCLUSTER_DOCKER_NETWORK, dockerSituationalCbdinoclusterInitArgs, situationalCbdinoclusterInitArgs } from "../../../cluster/cluster-create/default-cbdinocluster-init-config.js";
import { isAlias, resolveAlias } from "../../../cluster/cluster-create/cb-alias.js";
import { collectClusterLogsIfSupported } from "../../../cluster/cluster-cbcollect/cluster-cbcollect.js";
import { installCbdinoclusterRemote } from "../../../cluster/cluster-create/install-cbdinocluster.js";
import {
  buildRemoteK8sBlock,
  checkLocalhostCngKubernetes,
  provisionRemoteK3d,
  remoteHomeFromWorkspace,
} from "../../../cluster/cluster-create/cng-kubernetes.js";
import { disposeCngContainer, type StartedCngContainer } from "../../../cluster/cluster-create/cng-container.js";
import {
  buildOpenShiftK8sBlock,
  cngKubernetesBackend,
  provisionRemoteOpenShift,
  resolveOcVersion,
} from "../../../cluster/cluster-create/cng-openshift.js";
import {
  checkBuildAndRunPerformer,
  stopManagedPerformer,
  type RunningPerformer,
} from "../../performers/check-build-and-run-performer/check-build-and-run-performer.js";
import type { PieceData } from "../../../util/non-fit/config-pieces.js";
import { generateFitConfiguration } from "../../shared/fit-configuration/generate-fit-configuration.js";
import { resourceCreationPiece, type ClusterCreatingConfig } from "../util/build-fit-configuration.js";
import { shouldSkipCngGroup, shouldSkipCngRun } from "../util/cng-skip.js";
import { EXTERNAL_SERVICES } from "../../external-services/registered-external-services.js";
import { otelCollectorOtlpGrpc } from "../../external-services/otel/otel-external-service.js";
import { externalServicesConfigPiece, findExternalService, stopExternalServices, type ExternalService, type ExternalServiceHandle } from "../../external-services/external-service.js";
import { generateSituationalConfiguration } from "../../situational/configuration/generate-situational-configuration.js";
import { RESULTS_BUCKET, uploadSituationalResults } from "../../situational/upload-results/upload-results.js";
import { parseScoresJson5 } from "../../ingest/parse.js";
import { addDebugLinksToResults, environmentDebugLinkContext, type DebugLinkContext } from "../../shared/results/results-debug-links.js";
import { resultsUploadSkipReason } from "../../shared/results/results-upload-policy.js";
import { DEFAULT_CBDINO_SETTINGS, SITUATIONAL_RESULTS_DIR_NAME, SITUATIONAL_SERVER_LOGS_DEST_PATH, type CbdinoSettings } from "../../situational/configuration/build-situational-configuration.js";
import { loadEnvironments } from "../../util/environments.js";
import {
  createFitExecutionContext,
  uploadRemoteCapellaConfig,
  type FitExecutionContext,
} from "../../shared/util/remote-fit-run.js";
import { prebuildRemoteFitCliBinary } from "../../shared/util/remote-fit-binary.js";
import {
  startRemoteAwsCredsRefresher,
  uploadRemoteAwsCredentials,
  type RemoteAwsCredsRefresher,
} from "../../shared/util/remote-aws-creds.js";
import { loadDefinition } from "../../shared/definition/parse-definition.js";
import {
  buildExecutionGroups,
  resolveDefinition,
  runPresets,
  type ResolvedClusterBoundExecutionRun,
  type ResolvedExecutionGroup,
  type ResolvedExecutionRun,
  type ResolvedFitConfig,
  type ResolvedFunctionalExecutionGroup,
  type ResolvedFunctionalExecutionRun,
  type ResolvedPerformanceExecutionRun,
  type ResolvedSituationalExecutionGroup,
  type ResolvedSituationalExecutionRun,
} from "../../shared/definition/resolve-definition.js";
import { describePerfWorkload, runPerfDriver, type PerfRunResult } from "../../performance/run-perf-driver/run-perf-driver.js";
import { perfBundleReports, renderPerfReportTable, type PerfBundleReport } from "../../performance/perf-report/perf-report.js";
import {
  ANALYTICS_TEST_DRIVER_MODULE,
  DEFAULT_TEST_DRIVER_MODULE,
  didFitTestDriverPass,
  runTestDriver,
  type FitTestDriverSummary,
  type TestRunResult,
} from "../../shared/run-test-driver/run-test-driver.js";
import {
  buildFitTestSelection,
  buildFitTestSelectionFromClassNames,
  FUNCTIONAL_TEST_DOMAIN,
  isTransactionsTest,
  listFitTests,
  STANDARD_QE_CNG_REBALANCE_CLASS,
  STANDARD_QE_REBALANCE_CLASS,
  type FitTestSelection,
} from "../../shared/select-fit-tests/select-fit-tests.js";
import {
  detectClusterDockerEnvironment,
  runPerformerClusterSanityCheck,
} from "../../shared/util/performer-cluster-sanity.js";
import { writeAgentsGuide } from "../../shared/util/write-agents-guide.js";
import {
  resolveExecutionGroupTarget,
  selectExistingInstanceForOverride,
  type ExecutionOverride,
  type ExecutionTargetTeardown,
} from "../select-execution-target/select-execution-target.js";
import {
  ClassifiedFailure,
  throwFatalToCluster,
  throwFatalToSession,
  type FailureFacts,
} from "../../shared/failure-classification.js";
import { RunFailureTracker, type FailureContext } from "../../shared/run-failure-tracker.js";
import { appendRunSummaryToGhaSummary, emitGhaNotice, RUN_FINISHED_MARKER } from "../../util/gha.js";
import { junitToPlainTextFromDir } from "../../shared/run-test-driver/junit-to-markdown.js";
import { readSituationalResultsCsv, renderSituationalResultsPlainText } from "../../shared/run-test-driver/situational-results.js";

/**
 * A freshly-linked AWS PrivateLink connection can take longer than the default
 * cluster-sanity retry budget (30s) to become reachable, even after cbdinocluster
 * reports the endpoint as "available" — so give it more room to retry.
 */
const PRIVATE_ENDPOINT_SANITY_RETRY_TIMEOUT_MS = 120_000;

/** True for a cluster-bound iteration (functional or performance) that has resolved to a concrete cluster. */
function functionalWithCluster(
  run: ResolvedClusterBoundExecutionRun,
): run is ResolvedClusterBoundExecutionRun & { cluster: NonNullable<ResolvedFunctionalExecutionRun["cluster"]> } {
  return run.cluster !== undefined;
}

/** Describe one execution group's cluster for the run header / setup-cluster step. */
function clusterLabel(group: ResolvedExecutionGroup): string {
  if (group.type === "situational") {
    return group.cng
      ? "none — situational CNG runs build their own cbdino/CAO cluster via FIT/SIT"
      : "none — situational runs build their own cluster via FIT/SIT";
  }
  const cluster = group.sessions.flatMap((s) => s.runs).find(functionalWithCluster)?.cluster;
  if (cluster) {
    const cng = cluster.cng ? ` — CNG performer ${cluster.cng.performerConnectionString}` : "";
    return `${cluster.scheme}://${cluster.defaultHostname} (${cluster.flavour})${cng}`;
  }
  if (group.cng) {
    return "CNG cbdinocluster plan (couchbase2; allocated during setup-cluster)";
  }
  if (group.clusterMode === "connection") {
    return "existing cluster from cluster.connection";
  }
  if (group.clusterMode === "useExisting") {
    return "existing cluster from cluster.fitConfig.clusterAccess";
  }
  if (group.clusterMode === "cbdinocluster") {
    return "cbdinocluster plan (allocated during setup-cluster)";
  }
  return "none configured";
}

function applyGroupCluster(
  group: ResolvedFunctionalExecutionGroup,
  cluster: NonNullable<ResolvedFunctionalExecutionRun["cluster"]>,
): ResolvedFunctionalExecutionGroup {
  return {
    ...group,
    sessions: group.sessions.map((session) => ({
      ...session,
      runs: session.runs.map((run) => ({ ...run, cluster })),
    })),
  };
}

function missingClusterMessage(clusterMode: ResolvedFunctionalExecutionGroup["clusterMode"]): string {
  if (clusterMode === "cbdinocluster") {
    return (
      "\nrun: no cluster available yet, so a FITConfiguration can't be generated. " +
      "Run the setup-cluster step first so fit-cli can allocate the cbdinocluster."
    );
  }
  return (
    "\nrun: no cluster available, so a FITConfiguration can't be generated. " +
    "Add setup.cluster.connection or setup.cluster.useExisting to run the tests. Skipping."
  );
}

export function cbdinoclusterSetupFailed(
  group: ResolvedFunctionalExecutionGroup,
  ranSetupCluster: boolean,
): boolean {
  return (
    group.clusterMode === "cbdinocluster" &&
    ranSetupCluster &&
    group.sessions.some((session) => session.runs.some((run) => !run.cluster))
  );
}

/**
 * Combine the run's artifacts, drop an AGENTS.md guide describing them into the
 * run directory, and return the combined list including that guide.
 */
export function finalizeRunFromDefinition(
  artifacts: readonly Artifact[],
  details: readonly Detail[],
  runDir?: string,
  worstFailure?: RecordedFailure,
  failureCount?: number,
): RunOutput {
  const combined = combineArtifacts(artifacts);
  const guide = writeAgentsGuide(combined, runDir);
  const allDetails = combineDetails(details);
  // Hoist call-to-action details (e.g. Results UI) to the top of the table so
  // they're the first thing a reader sees, separated from the rest by a blank row.
  const ctas = allDetails.filter((d) => d.callToAction);
  const rest = allDetails.filter((d) => !d.callToAction);
  const orderedDetails: Detail[] = ctas.length > 0 ? [...ctas, { label: "", value: "" }, ...rest] : rest;
  return {
    artifacts: combineArtifacts(combined, [guide.artifact]),
    details: orderedDetails,
    ...(worstFailure ? { worstFailure, failureCount: failureCount ?? 1 } : {}),
  };
}

/**
 * Resolve a deferred preset selection to a concrete class list.
 * Called right before running Maven so the performer repo is already available.
 * Each preset is expanded against the listed tests and unioned together, then
 * unioned with any explicit `extraClasses` (trusted even if not discovered, so a
 * `Class#method` selector listed alongside a preset still reaches Maven).
 */
function resolveTestSelectionMode(selection: FitTestSelection, execution: FitExecutionContext): FitTestSelection {
  if (!selection.presets?.length) {
    return selection;
  }
  const tests = listFitTests(execution, FUNCTIONAL_TEST_DOMAIN);
  const presetClasses = new Set<string>();
  for (const preset of selection.presets) {
    const matched =
      preset === "all-transactions"
        ? tests.filter(isTransactionsTest)
        : tests.filter((t) => !isTransactionsTest(t));
    matched.forEach((t) => presetClasses.add(t.className));
  }
  const presetSelected = tests.filter((t) => presetClasses.has(t.className)).map((t) => t.className);
  const extras = (selection.extraClasses ?? []).filter((c) => !presetClasses.has(c));
  if (extras.length === 0) {
    return buildFitTestSelection(tests, presetSelected);
  }
  return buildFitTestSelectionFromClassNames([...presetSelected, ...extras]);
}

/**
 * Assemble the {@link RunLabelParts} for a run from the pieces known at the call
 * site: how the box runs (`aws`/`localhost`), how the cluster was provisioned,
 * and the run's own SDK/version/type/presets. Shared by the announce header, the
 * per-run detail table and the recorded result so every label reads identically.
 */
export function runLabelParts(
  instanceKind: "aws" | "gcp" | "localhost",
  clusterMode: RunLabelParts["clusterMode"],
  run: ResolvedExecutionRun,
  clusterVersion?: string,
  cng?: boolean,
  capella?: boolean,
  capellaAnalytics?: boolean,
): RunLabelParts {
  // An analytics run on a cbdino cluster is either Enterprise Analytics (docker) or Capella Analytics (cloud).
  const analyticsOnCbdino = clusterMode === "cbdinocluster" && run.type === "functional" && run.analytics === true;
  const isCapellaAnalytics = analyticsOnCbdino && (capellaAnalytics ?? false);
  const enterpriseAnalytics = analyticsOnCbdino && !isCapellaAnalytics;
  // A situational run's cluster isn't in the definition at all — the test-driver's cbdino
  // creates one per run — so the version is derived from the run itself rather than passed
  // in by the caller, and a non-CNG one is a real Capella cloud cluster. Deriving it here
  // (not at each call site) keeps the announce header, the log prefix, the failure label and
  // the recorded result from disagreeing.
  const version = run.type === "situational" ? situationalClusterVersionLabel(run) : clusterVersion;
  const situationalCapella = run.type === "situational" && !run.cng;
  return {
    instanceKind,
    ...(clusterMode ? { clusterMode } : {}),
    ...(version ? { clusterVersion: version } : {}),
    ...(enterpriseAnalytics ? { enterpriseAnalytics: true } : {}),
    ...(capella || situationalCapella ? { capella: true } : {}),
    ...(isCapellaAnalytics ? { capellaAnalytics: true } : {}),
    sdkValue: run.sdk.value,
    ...(run.performerVersion ? { performerVersion: run.performerVersion } : {}),
    type: run.type,
    ...(runPresets(run) ? { presets: runPresets(run) } : {}),
    ...(cng ? { cng } : {}),
    ...(run.type === "situational" && run.privateEndpoint !== undefined ? { privateEndpoint: true } : {}),
    ...(run.type !== "situational" && run.cluster?.privateEndpoint ? { privateEndpoint: true } : {}),
  };
}

/**
 * The Couchbase Server version a situational run's cluster gets built at, as
 * configured: the run's own `versions` entry, a definition `fitConfig` override of
 * `situational.cbdino.version`, or else the environments default the run will fall
 * back to (`capellaClusterVersion`, or `cngClusterVersion` for CNG).
 *
 * An alias such as `8.0-stable` is deliberately left unresolved: resolving it is
 * async and only happens once the run starts, and functional labels show the
 * configured version too, so this keeps every label for the run saying the same thing.
 */
function situationalClusterVersionLabel(run: ResolvedSituationalExecutionRun): string {
  return (
    fitConfigSituationalVersion(run.fitConfig) ??
    situationalCbdinoSettings(run.cng, run.privateEndpoint !== undefined, run.version).version
  );
}

/** A definition's `fitConfig` override of `situational.cbdino.version`, if it set one (`patch` wins, as it's merged last). */
function fitConfigSituationalVersion(fitConfig: ResolvedFitConfig | undefined): string | undefined {
  for (const piece of [fitConfig?.patch, fitConfig?.config]) {
    const situational = (piece?.situational ?? {}) as Record<string, unknown>;
    const cbdino = (situational.cbdino ?? {}) as Record<string, unknown>;
    if (typeof cbdino.version === "string") {
      return cbdino.version;
    }
  }
  return undefined;
}

/**
 * The Couchbase Server version(s) of a functional group's allocated cbdino
 * cluster, joined with `+` if its node groups differ. Undefined unless we're
 * allocating via cbdinocluster (existing/connection clusters carry no version we
 * know), so labels fall back to the `cbdino1` index form.
 */
function clusterVersionLabel(group: ResolvedExecutionGroup): string | undefined {
  if (group.type !== "functional" || group.clusterMode !== "cbdinocluster") {
    return undefined;
  }
  const versions = (group.cbdinocluster?.config.nodes.map((node) => node.version) ?? []).filter((v): v is string => v !== undefined);
  const distinct = [...new Set(versions)];
  return distinct.length ? distinct.join("+") : undefined;
}

/** True for a self-managed Enterprise Analytics cbdino cluster group (cbdino `columnar: true`, docker deployer). */
function isEnterpriseAnalyticsGroup(group: ResolvedExecutionGroup): boolean {
  return group.type === "functional" && group.cbdinocluster?.config.columnar === true && group.cbdinocluster.deployer !== "cloud";
}

/** True for a Capella Analytics (cloud) cbdino cluster group (cbdino `columnar: true`, cloud deployer). */
function isCapellaAnalyticsGroup(group: ResolvedExecutionGroup): boolean {
  return group.type === "functional" && group.cbdinocluster?.config.columnar === true && group.cbdinocluster.deployer === "cloud";
}

/** Whether a situational run's cbdino deploys a docker cluster (Enterprise Analytics, Insights), not a Capella one. */
function isDockerSituationalRun(run: ResolvedSituationalExecutionRun): boolean {
  for (const piece of [run.fitConfig?.patch, run.fitConfig?.config]) {
    const deployer = ((piece?.situational ?? {}) as { cbdino?: { deployer?: unknown } }).cbdino?.deployer;
    if (typeof deployer === "string") {
      return deployer === "docker";
    }
  }
  return false;
}

function isCapellaGroup(group: ResolvedExecutionGroup): boolean {
  return group.type === "functional" && group.cbdinocluster?.capella !== undefined;
}

/**
 * Situational and performance runs upload their result files to S3 only with
 * `--results-upload` (see resultsUploadSkipReason). So only ask for AWS credentials when the
 * upload will actually happen.
 */
export function needsResultsUpload(executionGroups: ResolvedExecutionGroup[], resultsUpload: boolean): boolean {
  return resultsUpload && hasResultFiles(executionGroups);
}

/** Whether any of these groups has runs that write result files: situational or performance. */
function hasResultFiles(groups: readonly ResolvedExecutionGroup[]): boolean {
  return groups.some(
    (group) =>
      group.type === "situational" ||
      group.sessions.some((session) => session.runs.some((run) => run.type === "performance")),
  );
}

/** Whether any of these groups has a performance run that executes on a remote instance. */
export function runsPerfRemotely(groups: readonly ResolvedExecutionGroup[], executionOverride: ExecutionOverride): boolean {
  return groups.some(
    (group) =>
      group.type !== "situational" &&
      executesRemotely(group, executionOverride) &&
      group.sessions.some((session) => session.runs.some((run) => run.type === "performance")),
  );
}

/** Whether a group ends up on a cloud instance, given the run-wide execution override. */
function executesRemotely(group: ResolvedExecutionGroup, executionOverride: ExecutionOverride): boolean {
  switch (executionOverride.kind) {
    case "localhost":
      return false;
    case "aws":
    case "existing":
      return true;
    case "definition":
      return group.instance.kind !== "localhost";
  }
}

/**
 * GitHub creds are only needed so cbdinocluster/CAO can pull private ghcr.io/cb-rhcc
 * images. Only true when some group will actually provision via cbdinocluster —
 * groups on `clusterMode: "connection"` or `"useExisting"` never touch it.
 */
function needsGithubCredentials(executionGroups: ResolvedExecutionGroup[]): boolean {
  return executionGroups.some(
    (group) =>
      (group.type === "functional" && group.clusterMode === "cbdinocluster") ||
      (group.type === "situational" && (group.cng || group.runs.some(isDockerSituationalRun))),
  );
}

/**
 * Resolve Capella credentials from AWS Secrets Manager and forward them to the
 * remote box as `CAPELLA_*` env vars so `cbdinocluster init --auto` writes the
 * capella block and enables the cloud deployer.  Returns the endpoint string —
 * needed by callers that verify cloud-deployer availability via
 * {@link remoteCbdinoclusterCloudEnabled} after init.
 *
 * Called for both situational runs (which always allocate Capella clusters) and
 * Capella Analytics functional runs (which use cbdinocluster's cloud deployer).
 * Only meaningful for remote executions; callers must gate on `execution.kind === "remote"`.
 */
async function uploadCapellaCredsForCloudDeployer(
  execution: FitExecutionContext,
  capellaEnvironment: string,
  caller: string,
): Promise<string> {
  let capella;
  try {
    capella = await resolveCapellaConfig({ block: capellaEnvironment });
  } catch (err) {
    throwFatalToCluster(
      `${caller}, but the "${capellaEnvironment}" Capella credentials couldn't be resolved: ${(err as Error).message}`,
    );
  }
  await uploadRemoteCapellaConfig(execution.target, execution.rootDir, capella, capellaEnvironment);
  return capella.endpoint;
}

/** How a test-driven run's test selection reads in the run header. */
function testSelectionLabel(testSelection: FitTestSelection): string {
  const presetLabels = (testSelection.presets ?? []).map((p) =>
    p === "all-transactions" ? "all transactions tests" : "all non-transactions tests",
  );
  if (presetLabels.length) {
    return [...presetLabels, ...(testSelection.extraClasses ?? [])].join(" + ");
  }
  return testSelection.mavenTestSelector
    ? `${testSelection.selectedTests.length} test(s): ${testSelection.mavenTestSelector}`
    : "all tests";
}

/** Print what an iteration resolved to, so a CI log shows the run's inputs. */
function announce(
  group: ResolvedExecutionGroup,
  run: ResolvedExecutionRun,
  fitPerformerGerritRef: string | undefined,
  globalIterationIndex: number,
  totalGlobalIterations: number,
): void {
  const cng = group.cng;
  const parts = runLabelParts(
    group.instance.kind,
    group.type === "functional" ? group.clusterMode : undefined,
    run,
    clusterVersionLabel(group),
    cng,
    isCapellaGroup(group),
    isCapellaAnalyticsGroup(group),
  );
  const clusterSeg = clusterSegmentLabel(run.path, parts.clusterMode, parts.clusterVersion, parts.enterpriseAnalytics, parts.capella, parts.capellaAnalytics);
  // Set the cluster segment from the run's own labels rather than leaving it to cluster
  // setup: a situational run has no setup step to set it, and a definition that mixes
  // situational and functional groups would otherwise keep showing a stale one.
  setLogContext({
    progress: `${globalIterationIndex + 1}/${totalGlobalIterations}`,
    cluster: clusterSeg,
    performer: performerLabel(run.path, run.sdk.value, run.performerVersion),
    run: runLabel(run.path, run.type, runPresets(run), cng),
  });
  // A perf run has no tests to announce — describe the workload it drives instead.
  const workLabel = run.type === "performance" ? describePerfWorkload(run.performance) : testSelectionLabel(run.testSelection);
  console.log(`\n=== ${formatRunLabel(run.path, parts)} (${group.instance.kind}, ${run.type}) ===`);
  const instSeg = instanceLabel(run.path, parts.instanceKind);
  const instDesc =
    parts.instanceKind === "aws"
      ? `Running on AWS EC2 instance ${run.path.instanceIndex + 1}`
      : parts.instanceKind === "gcp"
        ? `Running on GCP Compute Engine instance ${run.path.instanceIndex + 1}`
        : "Running locally on this machine";
  console.log(`  ${instSeg}:  ${instDesc}`);
  if (clusterSeg) {
    let clusterDesc: string;
    if (run.type === "situational") {
      // cbdino runs inside the test-driver here, so the cluster only exists for the run's
      // duration and fit-cli never sees it: CNG deploys via the Couchbase Autonomous
      // Operator, everything else is a Capella cloud cluster.
      clusterDesc = `${cng ? "CNG (CAO)" : "Capella"} ${parts.clusterVersion} cluster, created by cbdinocluster from inside the test-driver`;
    } else if (parts.capellaAnalytics) {
      clusterDesc = "Capella Analytics (cloud) cluster, provisioned via cbdinocluster";
    } else if (parts.enterpriseAnalytics) {
      clusterDesc = `Self-managed Enterprise Analytics ${parts.clusterVersion ?? ""} cluster, provisioned via cbdinocluster`.replace(/\s+/g, " ").trim();
    } else if (parts.capella) {
      clusterDesc = `Capella ${parts.clusterVersion ?? ""} cluster, provisioned via cbdinocluster cloud deployer`.replace(/\s+/g, " ").trim();
    } else if (parts.clusterVersion) {
      clusterDesc = `Couchbase Server ${parts.clusterVersion} cluster, provisioned via cbdinocluster`;
    } else if (parts.clusterMode === "connection" || parts.clusterMode === "useExisting") {
      clusterDesc = `Pre-existing cluster`;
    } else {
      clusterDesc = `Cluster allocated via cbdinocluster`;
    }
    console.log(`  ${clusterSeg}:  ${clusterDesc}`);
  }
  const perfSeg = performerLabel(run.path, parts.sdkValue, parts.performerVersion);
  const perfDesc = parts.performerVersion
    ? `${run.sdk.name} SDK performer, git ref: ${parts.performerVersion}`
    : `${run.sdk.name} SDK performer`;
  console.log(`  ${perfSeg}:  ${perfDesc}`);
  const runSeg = runLabel(run.path, parts.type, parts.presets, parts.cng);
  if (runSeg) {
    const typeStr = parts.type === "functional" ? "Functional" : parts.type === "performance" ? "Performance" : "Situational";
    const cngSuffix = parts.cng ? " (Cloud Native Gateway)" : "";
    const runDesc =
      parts.presets?.length === 1
        ? `${typeStr} test run, preset: ${parts.presets[0]}${cngSuffix}`
        : `${typeStr} test run${cngSuffix}`;
    console.log(`  ${runSeg}:  ${runDesc}`);
  }
  console.log(`  SDK:     ${run.sdk.name}`);
  console.log(`  ${run.type === "performance" ? "Workload:" : "Tests:  "} ${workLabel}`);
  console.log(`  Performer port: ${run.performerPort}`);
  if (run.performerVersion) {
    console.log(`  Performer version: ${run.performerVersion}`);
  }
  if (fitPerformerGerritRef) {
    console.log(`  FIT Gerrit ref: ${fitPerformerGerritRef}`);
  }
}

/**
 * Augment a CNG cycle's cbdinocluster init config with a `k8s` block. `addK8s`
 * decides which backend it points at (the k3d cluster on the box, or the
 * logged-in OpenShift context) — see {@link prepareFunctionalCngCycle}.
 */
function withRemoteK8sInit(
  group: ResolvedFunctionalExecutionGroup,
  k8sBlock: PieceData,
): ResolvedFunctionalExecutionGroup {
  if (!group.cbdinocluster) {
    return group;
  }
  return {
    ...group,
    cbdinocluster: {
      ...group.cbdinocluster,
      init: { configPatch: k8sBlock },
    },
  };
}

/**
 * Make an execution target CNG-ready and return the `k8s` config-patch block to
 * merge onto `~/.cbdinocluster`, or `undefined` when nothing needs patching (the
 * localhost path — we only verify it, not manage it). For CNG on a clean instance
 * the Kubernetes backend is chosen by {@link cngKubernetesBackend}: by default we
 * prepare OpenShift/ROSA (the only tested CNG path — install oc, log into the
 * shared cluster, run the pre-flight cleanup); with `FIT_CNG_K8S=k3d` we fall back
 * to the legacy local k3d cluster. Shared by both functional and situational CNG
 * cycles — {@link prepareFunctionalCngCycle} and {@link prepareSituationalCngCycle}.
 */
async function resolveCngK8sConfigPatch(execution: FitExecutionContext): Promise<PieceData | undefined> {
  if (execution.kind === "remote") {
    const home = remoteHomeFromWorkspace(execution.rootDir);
    if (cngKubernetesBackend() === "k3d") {
      await provisionRemoteK3d(execution, home);
      return buildRemoteK8sBlock(home);
    }
    const creds = await resolveRosaCredentials();
    if (typeof creds === "string") {
      throwFatalToCluster(creds);
    }
    const { context } = await provisionRemoteOpenShift(execution, home, creds, resolveOcVersion());
    return buildOpenShiftK8sBlock(home, context);
  }
  const check = checkLocalhostCngKubernetes();
  if (!check.ok) {
    throwFatalToCluster(check.message);
  }
  console.log("→ setup-cluster: this machine's ~/.cbdinocluster has Kubernetes enabled — CNG-ready.");
  return undefined;
}

/** Make a functional cycle's execution target CNG-ready. Non-CNG cycles pass through untouched. */
async function prepareFunctionalCngCycle(
  group: ResolvedFunctionalExecutionGroup,
  execution: FitExecutionContext,
): Promise<ResolvedFunctionalExecutionGroup> {
  // A CNG container runs beside an ordinary docker cluster: no Kubernetes to prepare.
  if (!group.cng || group.cbdinocluster?.cngContainer) {
    return group;
  }
  const k8sBlock = await resolveCngK8sConfigPatch(execution);
  return k8sBlock ? withRemoteK8sInit(group, k8sBlock) : group;
}

/**
 * Make a situational cycle's execution target CNG-ready. Non-CNG cycles pass
 * through untouched. Unlike functional CNG (which patches a fresh
 * `cbdinocluster.init`), situational's `cbdinoclusterInit` may already carry
 * definition-supplied `args`/`config`, so the k8s block is merged in rather than
 * replacing it outright.
 */
async function prepareSituationalCngCycle(
  group: ResolvedSituationalExecutionGroup,
  execution: FitExecutionContext,
): Promise<ResolvedSituationalExecutionGroup> {
  if (!group.cng) {
    return group;
  }
  const k8sBlock = await resolveCngK8sConfigPatch(execution);
  if (!k8sBlock) {
    return group;
  }
  return { ...group, cbdinoclusterInit: { ...group.cbdinoclusterInit, configPatch: k8sBlock } };
}

/**
 * The setup-cluster step. Existing-cluster modes only report what the file
 * resolved to; a cbdinocluster plan is allocated here and then shared across
 * every run in the execution group.
 */
export async function setupCluster(
  group: ResolvedFunctionalExecutionGroup,
  purpose: string,
  execution: ClusterCommandExecutor = localClusterCommandExecutor(),
  setupDeclarativeClusterFn: typeof setupDeclarativeCluster = setupDeclarativeCluster,
  githubCredentials?: { user: string; token: string },
): Promise<RunOutput & {
  group: ResolvedFunctionalExecutionGroup;
  clusterState?: GroupClusterState;
  cleanup?: CbdinoclusterCleanup;
}> {
  if (group.clusterMode === "connection") {
    fitCliWarn("\nsetup-cluster: using the existing cluster from cluster.connection; nothing to allocate.");
    return { group, artifacts: [], details: [] };
  }
  if (group.clusterMode === "useExisting") {
    fitCliWarn("\nsetup-cluster: using the existing cluster described by cluster.fitConfig.clusterAccess; nothing to allocate.");
    return { group, artifacts: [], details: [] };
  }
  if (group.cbdinocluster) {
    const clusterDir = clusterRunDir(group.path);
    const outcome = await setupDeclarativeClusterFn(
      {
        ...group.cbdinocluster,
        cng: group.cng,
        cngSharedCluster: group.cng && !group.cbdinocluster.cngContainer && cngKubernetesBackend() === "openshift",
        githubCredentials,
        source: group.cbdinoclusterSource,
        // The cluster's own `capella.environment` takes precedence when set (it's what
        // actually got uploaded to the box — see the Capella-functional branch above);
        // group.capellaEnvironment (the instance-level default) covers Capella Analytics
        // clusters, whose credentials are uploaded keyed off that field instead.
        capellaEnvironment: group.cbdinocluster.capella?.environment ?? group.capellaEnvironment,
        purpose,
      },
      execution,
      clusterDir,
    );
    const clusterState: GroupClusterState | undefined = outcome.cluster
      ? {
          cluster: outcome.cluster,
          allocated: outcome.allocated,
          ...(outcome.clusterId ? { clusterId: outcome.clusterId } : {}),
          ...(outcome.cbdinocluster ? { cbdinoclusterCommand: outcome.cbdinocluster } : {}),
          ...(outcome.capellaCredentials ? { capellaCredentials: true } : {}),
          logsDir: join(clusterDir, "server-logs"),
          ...(outcome.couchbaseClusterUuid ? { couchbaseClusterUuid: outcome.couchbaseClusterUuid } : {}),
          ...(outcome.privateEndpointEnabled ? { privateEndpointEnabled: true } : {}),
          ...(outcome.capellaEnvironment ? { capellaEnvironment: outcome.capellaEnvironment } : {}),
          ...(outcome.capellaKeyPool ? { capellaKeyPool: true } : {}),
          ...(outcome.cngContainer ? { cngContainer: outcome.cngContainer } : {}),
        }
      : undefined;
    return {
      group: outcome.cluster ? applyGroupCluster(group, outcome.cluster) : group,
      ...(clusterState ? { clusterState } : {}),
      ...(!clusterState && outcome.cbdinocluster
        ? {
            cleanup: {
              cbdinoclusterCommand: outcome.cbdinocluster,
              ...(outcome.allocated && outcome.clusterId ? { clusterId: outcome.clusterId } : {}),
              ...(outcome.capellaKeyPool ? { capellaKeyPool: true } : {}),
              ...(outcome.capellaCredentials ? { capellaCredentials: true } : {}),
            },
          }
        : {}),
      artifacts: outcome.artifacts,
      details: outcome.details,
    };
  }
  fitCliWarn("\nsetup-cluster: no cluster configured.");
  return { group, artifacts: [], details: [] };
}

/** The setup-performer step: pull the prebuilt performer image and start it in Docker. */
async function setupPerformer(
  execution: FitExecutionContext,
  fitPerformerGerritRef: string | undefined,
  run: ResolvedExecutionRun,
): Promise<RunningPerformer | undefined> {
  // Every cluster-bound run needs this, not just the test-driver ones: a perf run's performer
  // has to reach the cluster container too, and starting it off that network fails the
  // performer/cluster sanity check rather than anything more obviously network-shaped.
  const clusterDockerEnvironment =
    run.type !== "situational" && run.cluster
      ? await detectClusterDockerEnvironment(run.cluster, {
          captureCommand: (command, args) => execution.capture(command, args),
          dockerCommand: execution.dockerCommand,
        })
      : undefined;
  if (clusterDockerEnvironment) {
    console.log(
      `\n→ Cluster Docker networks: ${clusterDockerEnvironment.networkNames.join(", ")} ` +
        `(containers: ${clusterDockerEnvironment.containerNames.join(", ")})`,
    );
  }
  return checkBuildAndRunPerformer(
    execution,
    run.sdk,
    run.path,
    run.performerVersion,
    clusterDockerEnvironment?.networkNames[0] ??
      (run.type === "situational" && isDockerSituationalRun(run) ? DEFAULT_CBDINOCLUSTER_DOCKER_NETWORK : undefined),
    run.onPortInUse,
    run.performerPort,
    fitPerformerGerritRef,
    run.performerLogLevel,
  );
}

/**
 * The pass/fail outcome of a single run's test-driver invocation, collected even
 * when the run fails (so the end-of-run summary can show failures, which are the
 * ones most worth leaving resources up to debug).
 */
export interface RunResultSummary {
  path: DefinitionRunPath;
  /** Rich path label (`aws1 / cbdino1 / java:main / func`), computed where the full run context is known. */
  pathLabel: string;
  sdk: string;
  type: ResolvedExecutionRun["type"];
  ok: boolean;
  summary?: FitTestDriverSummary;
  /** Local path to the surefire-reports dir for this run; absent if no test driver ran. */
  surefireDir?: string;
  /** Local path to the collected situational-results CSV; set only for situational runs. */
  situationalResultsCsv?: string;
  /**
   * One row per result bundle this run produced; set only for performance runs, which have
   * no surefire report and would otherwise show as "no test report available" despite having
   * measured everything they were asked to.
   */
  perfReports?: readonly PerfBundleReport[];
}

/** Sink the run loop passes down so each run records its result as it finishes. */
type RecordRunResult = (result: RunResultSummary) => void;

/** The run step: generate a FITConfiguration, sanity-check, and run the test driver. */
interface RunTestsDependencies {
  runClusterDiagFn?: typeof runClusterDiag;
  generateFitConfigurationFn?: typeof generateFitConfiguration;
  runPerformerClusterSanityCheckFn?: typeof runPerformerClusterSanityCheck;
  runTestDriverFn?: typeof runTestDriver;
  recordResult?: RecordRunResult;
  /** The run stamp for the clusters FIT allocates. */
  purpose: string;
}

export async function runTests(
  execution: FitExecutionContext,
  clusterMode: ResolvedFunctionalExecutionGroup["clusterMode"],
  run: ResolvedFunctionalExecutionRun,
  performer: RunningPerformer | undefined,
  dependencies: RunTestsDependencies,
  clusterVersion?: string,
  instanceKind: "aws" | "gcp" | "localhost" = execution.kind === "remote" ? "aws" : "localhost",
  externalServices: readonly ExternalServiceHandle[] = [],
): Promise<RunOutput> {
  if (!run.cluster) {
    fitCliWarn(missingClusterMessage(clusterMode));
    return { artifacts: [], details: [] };
  }

  const runClusterDiagFn = dependencies.runClusterDiagFn ?? runClusterDiag;
  const generateFitConfigurationFn = dependencies.generateFitConfigurationFn ?? generateFitConfiguration;
  const runPerformerClusterSanityCheckFn =
    dependencies.runPerformerClusterSanityCheckFn ?? runPerformerClusterSanityCheck;
  const runTestDriverFn = dependencies.runTestDriverFn ?? runTestDriver;

  const artifacts: Artifact[] = [];
  const details: Detail[] = [];

  if (
    !(await runClusterDiagFn(run.cluster, {
      captureCommand: (cmd, args, cwd, runOpts) => execution.capture(cmd, args, cwd, runOpts),
      ...(run.cluster.privateEndpoint ? { retryTimeoutMs: PRIVATE_ENDPOINT_SANITY_RETRY_TIMEOUT_MS } : {}),
    }))
  ) {
    throwFatalToCluster("Cluster sanity test failed; this execution group cannot continue.");
  }

  // When fit-cli allocated the cluster via cbdinocluster we know both the
  // cbdinocluster binary path on the execution host and the server version under
  // test, so we can enable the test-driver's cluster-creating functional tests.
  // Existing/connection clusters carry neither, so they're left off (the
  // preferredCluster.version the performer requires would be unknown).
  let effectiveFitConfig = run.fitConfig;
  // Analytics runs use the Analytics test-driver, whose cluster-creating tests are
  // gated on resourceCreation differently (@RequiresAnalyticsClusterCreating); the
  // operational resourceCreation block below doesn't apply, so leave it off.
  if (
    clusterMode === "cbdinocluster" &&
    clusterVersion &&
    !run.analytics &&
    run.cluster.flavour === "self-managed" &&
    !run.cluster.cng
  ) {
    const cbdinoclusterPath = await resolveCbdinoclusterPathOnExecution(execution);
    // clusterVersion is a label that may join multiple node versions with "+";
    // preferredCluster wants a single concrete version, so take the first and
    // resolve any alias (e.g. "8.0.0-release") to a concrete build.
    const primaryVersion = clusterVersion.split("+")[0];
    const version = isAlias(primaryVersion) ? await resolveAlias(primaryVersion) : primaryVersion;
    console.log(
      `→ Enabling cluster-creating functional tests (cbdinocluster=${cbdinoclusterPath}, version=${version}).`,
    );
    effectiveFitConfig = withClusterCreating(run.fitConfig, {
      cbdinoclusterPath,
      version,
      purpose: dependencies.purpose,
    });
  }
  if (externalServices.length > 0) {
    const piece = effectiveFitConfig?.config ?? {};
    effectiveFitConfig = { ...effectiveFitConfig, config: { ...piece, ...externalServicesConfigPiece(EXTERNAL_SERVICES, externalServices) } };
  }

  const fitConfig = generateFitConfigurationFn(
    run.cluster,
    execution.fitPerformerDir,
    run.path,
    run.performerPort,
    effectiveFitConfig,
    run.analytics ?? false,
    execution.kind === "local",
  );
  artifacts.push(...fitConfig.artifacts);
  details.push(...fitConfig.details);

  const performerSanity = await runPerformerClusterSanityCheckFn(run.cluster, performer?.containerId, {
    captureCommand: (command, args) => execution.capture(command, args),
    dockerCommand: execution.dockerCommand,
  });
  artifacts.push(...(performerSanity?.artifacts ?? []));
  if (!performerSanity?.ok) {
    throwFatalToSession("Performer cluster sanity check failed; stopping this iteration.");
  }

  const resolvedTestSelection = resolveTestSelectionMode(run.testSelection, execution);
  const testRun = await runTestDriverFn(
    execution,
    resolvedTestSelection,
    run.path,
    fitConfig.path,
    run.extraMavenArgs,
    run.analytics ? ANALYTICS_TEST_DRIVER_MODULE : DEFAULT_TEST_DRIVER_MODULE,
  );
  artifacts.push(...testRun.artifacts);
  const isCapella = run.cluster?.flavour === "internal-capella" || run.cluster?.flavour === "production-capella";
  const pathLabel = formatRunLabel(
    run.path,
    runLabelParts(instanceKind, clusterMode, run, clusterVersion, run.cluster?.cng !== undefined, isCapella, run.analytics && !run.cluster?.analyticsLoadBalancerHost),
  );
  const iterationLabel = (label: string) => `Run ${run.path.runIndex ?? 0} ${label}`;
  details.push(
    { label: iterationLabel("Details"), value: pathLabel },
    { label: iterationLabel("SDK"), value: run.sdk.name },
    { label: iterationLabel("Cluster"), value: `${run.cluster.scheme}://${run.cluster.defaultHostname}` },
    ...testRun.details,
  );
  dependencies.recordResult?.({
    path: run.path,
    pathLabel,
    sdk: run.sdk.name,
    type: run.type,
    ok: testRun.ok,
    ...(testRun.summary ? { summary: testRun.summary } : {}),
    surefireDir: join(dirname(testRun.logFile), "surefire-reports"),
  });
  if (!testRun.ok) {
    throwFatalToSession("FIT tests failed — check the test-driver log for details.", testFailureFacts(testRun));
  }
  return { artifacts, details };
}

/**
 * When surefire reported failing tests, the per-run test-results table describes the
 * failure completely, so the CI summary shouldn't also hoist a log-tail snippet for it.
 * A run that failed with no usable counts — Maven died before the tests, the driver was
 * killed — still needs one: the table has nothing to show.
 */
export function testFailureFacts(testRun: TestRunResult): FailureFacts {
  return { explainedByTestResults: testRun.summary !== undefined && !didFitTestDriverPass(testRun.summary) };
}

/** What a run needs to know to publish its result files — shared by situational and performance runs. */
export interface ResultsPublishing {
  /** Groups this invocation's runs in S3: the first key segment under incoming/ (see upload-results.ts). */
  runGroupId: string;
  /** `--results-upload`: upload the files, or keep them — see resultsUploadSkipReason. */
  upload: boolean;
  /** What fit-cli knows about the run for its debug links (see results-debug-links.ts). */
  debugLinks: DebugLinkContext;
}

/**
 * Post-run step for a performance run: add debug links to its bundle, then upload it to the
 * results bucket or keep it, by the same rule as situational results. The bundle is already
 * local either way — a remote run's was collected by runPerfDriver.
 *
 * Only this run's own bundle is touched: a resumed run's results dir can still hold earlier
 * attempts'. And only a run that produced usable results is published, since a bundle with
 * no timings would otherwise become a datapoint. Never throws — the run already happened.
 */
export async function publishPerfResults(
  perfRun: Pick<PerfRunResult, "ok" | "perfResultsDir" | "assessment">,
  publishing: ResultsPublishing,
  upload: typeof uploadSituationalResults = uploadSituationalResults,
): Promise<RunOutput> {
  const resultsDir = perfRun.perfResultsDir;
  if (!resultsDir) {
    return { artifacts: [], details: [] };
  }
  const onlyDirs = perfRun.assessment.bundles.map((bundle) => basename(bundle));
  if (perfRun.ok && onlyDirs.length === 0 && perfRun.assessment.skipped.length > 0) {
    // Skipped (see workloadSkipReason): there is no datapoint, so nothing to link or upload.
    console.log(`\nNothing to upload from ${resultsDir}: the run was skipped.`);
    return { artifacts: [], details: [] };
  }
  addDebugLinksToResults(resultsDir, publishing.debugLinks, { onlyDirs });

  if (!perfRun.ok) {
    console.log(`
Result files kept at ${resultsDir}. Not uploaded: the run produced no usable results.`);
    return { artifacts: [], details: [] };
  }
  const skipReason = resultsUploadSkipReason(publishing.upload);
  if (skipReason) {
    console.log(`
Result files kept at ${resultsDir}. Not uploaded: ${skipReason}.`);
    return { artifacts: [], details: [{ label: "Preserved results", value: resultsDir }] };
  }
  try {
    return await upload(resultsDir, RESULTS_BUCKET, { fallbackId: publishing.runGroupId, onlyDirs });
  } catch (err) {
    fitCliError(
      `\nUploading the run's result files failed: ${(err as Error).message}\n` +
        `  Files: ${resultsDir}\n` +
        `  Upload by hand: bun src/fit/situational/upload-results/upload-results.ts ${resultsDir} --situational-run-id ${publishing.runGroupId}`,
    );
    return { artifacts: [], details: [] };
  }
}

/**
 * Run one performance workload against the session's cluster and performer.
 *
 * The functional sibling of {@link runTests}, minus everything that is about
 * tests: no FITConfiguration.json (the perf driver is configured entirely by the
 * TestSuite YAML fit-cli generates for it), no test selection, and no surefire
 * reports. Pass/fail comes from the result bundle instead — see
 * {@link assessPerfBundles}.
 *
 * When the box's otel stack is up, the performer sends its metrics and traces there, and the
 * stack's teardown dumps them into the instance's `otel/` artifacts like a functional run's.
 */
async function runPerformance(
  execution: FitExecutionContext,
  clusterMode: ResolvedFunctionalExecutionGroup["clusterMode"],
  run: ResolvedPerformanceExecutionRun,
  performer: RunningPerformer | undefined,
  dependencies: Omit<RunTestsDependencies, "purpose"> = {},
  clusterVersion?: string,
  instanceKind: "aws" | "gcp" | "localhost" = execution.kind === "remote" ? "aws" : "localhost",
  publishing?: ResultsPublishing,
  externalServices: readonly ExternalServiceHandle[] = [],
): Promise<RunOutput> {
  if (!run.cluster) {
    fitCliWarn(missingClusterMessage(clusterMode));
    return { artifacts: [], details: [] };
  }

  const runClusterDiagFn = dependencies.runClusterDiagFn ?? runClusterDiag;
  const runPerformerClusterSanityCheckFn =
    dependencies.runPerformerClusterSanityCheckFn ?? runPerformerClusterSanityCheck;

  const artifacts: Artifact[] = [];
  const details: Detail[] = [];

  if (
    !(await runClusterDiagFn(run.cluster, {
      captureCommand: (cmd, args, cwd, runOpts) => execution.capture(cmd, args, cwd, runOpts),
    }))
  ) {
    throwFatalToCluster("Cluster sanity test failed; this execution group cannot continue.");
  }

  const performerSanity = await runPerformerClusterSanityCheckFn(run.cluster, performer?.containerId, {
    captureCommand: (command, args) => execution.capture(command, args),
    dockerCommand: execution.dockerCommand,
  });
  artifacts.push(...performerSanity.artifacts);
  if (!performerSanity.ok) {
    throwFatalToSession("Performer cluster sanity check failed; stopping this iteration.");
  }

  const perfRun = await runPerfDriver(execution, run.path, {
    sdk: run.sdk,
    ...(run.performerVersion !== undefined ? { performerVersion: run.performerVersion } : {}),
    cluster: run.cluster,
    // The driver runs on the execution host, where the performer container's port is published.
    performerHost: "localhost",
    performerPort: run.performerPort,
    performance: run.performance,
    otelCollectorOtlpGrpc: otelCollectorOtlpGrpc(externalServices),
  });
  artifacts.push(...perfRun.artifacts);

  const isCapella = run.cluster.flavour === "internal-capella" || run.cluster.flavour === "production-capella";
  const pathLabel = formatRunLabel(
    run.path,
    runLabelParts(instanceKind, clusterMode, run, clusterVersion, run.cluster.cng !== undefined, isCapella, false),
  );
  const iterationLabel = (label: string) => `Run ${run.path.runIndex ?? 0} ${label}`;
  details.push(
    { label: iterationLabel("Details"), value: pathLabel },
    { label: iterationLabel("SDK"), value: run.sdk.name },
    { label: iterationLabel("Cluster"), value: `${run.cluster.scheme}://${run.cluster.defaultHostname}` },
    ...perfRun.details,
  );
  if (publishing) {
    const published = await publishPerfResults(perfRun, publishing);
    artifacts.push(...published.artifacts);
    details.push(...published.details);
  }
  const perfReports = perfBundleReports(perfRun.assessment.bundles);
  dependencies.recordResult?.({
    path: run.path,
    pathLabel,
    sdk: run.sdk.name,
    type: run.type,
    ok: perfRun.ok,
    ...(perfReports.length > 0 ? { perfReports } : {}),
  });
  if (!perfRun.ok) {
    throwFatalToSession(
      `The performance run produced no usable results: ${perfRun.assessment.reasons.join("; ") || "the perf driver failed"}.`,
    );
  }
  return { artifacts, details };
}

/** Expand situational named presets into concrete class selectors. */
function expandSituationalPresets(selection: FitTestSelection, cng: boolean): FitTestSelection {
  if (!selection.presets?.length) return selection;
  const classes: string[] = [];
  for (const preset of selection.presets) {
    if (preset === "standard-qe") {
      classes.push(cng ? STANDARD_QE_CNG_REBALANCE_CLASS : STANDARD_QE_REBALANCE_CLASS);
    }
  }
  return buildFitTestSelectionFromClassNames(classes);
}

/**
 * Resolve the cbdinocluster binary to its absolute path on the execution host
 * via `which`, falling back to the bare name if resolution fails. Uses a login
 * shell so PATH additions from profile scripts (e.g. ~/.profile) are honoured.
 */
async function resolveCbdinoclusterPathOnExecution(execution: FitExecutionContext): Promise<string> {
  try {
    const resolved = (
      await execution.capture("sh", ["-lc", "which cbdinocluster"], undefined, { quiet: true })
    ).trim();
    if (resolved) {
      console.log(`→ Resolved cbdinocluster on ${execution.description}: ${resolved}`);
      return resolved;
    }
  } catch {
    // `which` failed — cbdinocluster is not yet installed or not on PATH
  }
  return "cbdinocluster";
}

/**
 * Return a fitConfig piece with cbDinoClusterAppPath set to `path`, overriding
 * whatever the definition specified so the FIT test driver uses the runtime-resolved
 * absolute path on the execution host.
 */
function withCbdinoclusterPath(fitConfig: ResolvedFitConfig | undefined, cbdinoPath: string): ResolvedFitConfig {
  const piece = fitConfig?.config ?? {};
  const situational = ((piece.situational ?? {}) as Record<string, unknown>);
  const cbdino = ((situational.cbdino ?? {}) as Record<string, unknown>);
  return {
    ...fitConfig,
    config: {
      ...piece,
      situational: {
        ...situational,
        cbdino: { ...cbdino, cbDinoClusterAppPath: cbdinoPath },
      },
    },
  };
}

/**
 * Return a fitConfig piece with `resourceCreation.cluster` set so the test-driver
 * enables its cluster-creating functional tests (`@RequiresClusterCreating`). The
 * runtime-resolved cbdinocluster path, server version and run stamp always win over
 * anything the definition specified, since they're the ones valid for this run.
 */
function withClusterCreating(
  fitConfig: ResolvedFitConfig | undefined,
  clusterCreating: ClusterCreatingConfig,
): ResolvedFitConfig {
  const piece = fitConfig?.config ?? {};
  return {
    ...fitConfig,
    config: { ...piece, ...resourceCreationPiece(clusterCreating) },
  };
}

async function withResolvedSituationalCbdino(
  fitConfig: ResolvedFitConfig | undefined,
  cbdinoPath: string,
): Promise<ResolvedFitConfig> {
  const resolved = withCbdinoclusterPath(fitConfig, cbdinoPath);
  const piece = resolved.config ?? {};
  const situational = ((piece.situational ?? {}) as Record<string, unknown>);
  const cbdino = ((situational.cbdino ?? {}) as Record<string, unknown>);
  const version = cbdino.version;
  if (typeof version !== "string" || !isAlias(version)) {
    return resolved;
  }
  return {
    ...resolved,
    config: {
      ...piece,
      situational: {
        ...situational,
        cbdino: { ...cbdino, version: await resolveAlias(version) },
      },
    },
  };
}

/**
 * The cbdino settings for a situational run. A CNG run deploys via the Couchbase
 * Autonomous Operator instead of a Capella cloud cluster, so it needs the CNG
 * server/operator/gateway versions (from environments.json5; the server version can
 * be overridden per run with a cb-rhcc build) rather than the Capella-cluster default — the driver's CbDinoYamlWrangler only writes an
 * `operator-version`/`gateway-version` into cbdinocluster's config when it sees a
 * `cao` deployer.
 */
export function situationalCbdinoSettings(
  cng: boolean,
  privateEndpoint: boolean,
  versionOverride?: string,
  instanceKind: "aws" | "gcp" | "localhost" = "aws",
): CbdinoSettings {
  if (!cng) {
    // The driver's CbDinoYamlWrangler defaults `deployer` to aws when omitted, so
    // only gcp needs to be set explicitly (see CbdinoSettings.deployer). CNG always
    // deploys via the "cao" deployer regardless of instanceKind, so this only
    // applies to the Capella-cluster branch.
    const gcp = instanceKind === "gcp" ? loadEnvironments().defaults.gcp : undefined;
    const gcpFields = gcp ? { deployer: "gcp", ...(gcp.region ? { region: gcp.region } : {}) } : {};
    return {
      ...DEFAULT_CBDINO_SETTINGS,
      version: versionOverride ?? loadEnvironments().defaults.capellaClusterVersion,
      enablePrivateEndpoint: privateEndpoint,
      ...gcpFields,
    };
  }
  const { cngClusterVersion, caoOperatorVersion, cngVersion, cngGatewayLogLevel } = loadEnvironments().defaults;
  return {
    ...DEFAULT_CBDINO_SETTINGS,
    version: versionOverride ?? cngClusterVersion,
    cao: {
      operatorVersion: caoOperatorVersion,
      gatewayVersion: cngVersion,
      gatewayLogLevel: cngGatewayLogLevel,
      // Expose the cluster through ROSA's shared gateway, so the driver can verify TLS (see specs/cng.md).
      ...(cngKubernetesBackend() === "openshift" ? { ingress: "gateway" } : {}),
    },
    enablePrivateEndpoint: privateEndpoint,
  };
}

/**
 * The run step for a situational iteration. cbdino builds and manages the
 * cluster from inside the test-driver, so there's no cluster to diagnose or
 * sanity-check up front — instead we resolve the results database the file named,
 * generate the situational FITConfiguration, and run the test-driver with the
 * situational Maven groups.
 */
export async function runSituationalTests(
  execution: FitExecutionContext,
  run: ResolvedSituationalExecutionRun,
  dependencies: {
    recordResult?: RecordRunResult;
    /** One per runFromDefinition call, not per run. */
    situationalRunId: string;
    /** See {@link ResultsPublishing.upload}. */
    resultsUpload?: boolean;
    /** Key under `capella` in environments.json5, for the run's Capella debug links. */
    capellaEnvironment?: string;
    /** The run stamp for the clusters FIT allocates. */
    purpose: string;
  },
  instanceKind: "aws" | "gcp" | "localhost" = execution.kind === "remote" ? "aws" : "localhost",
): Promise<RunOutput> {
  console.log(
    "\nNote: for a full cbdino run the performer must share cbdino's Docker network " +
      "(usually `dinonet`) so it can reach the cluster cbdino creates.",
  );

  const artifacts: Artifact[] = [];
  const details: Detail[] = [];

  // Resolve cbdinocluster to its absolute path on the execution host so the FIT
  // test driver can invoke it even when its environment doesn't inherit the same PATH.
  const cbdinoclusterPath = await resolveCbdinoclusterPathOnExecution(execution);
  const fitConfigPiece = await withResolvedSituationalCbdino(run.fitConfig, cbdinoclusterPath);
  const resolvedVersion = run.version !== undefined && isAlias(run.version) ? await resolveAlias(run.version) : run.version;

  const situationalRunId = dependencies.situationalRunId;
  const fitConfig = generateSituationalConfiguration(
    {
      ...situationalCbdinoSettings(run.cng, run.privateEndpoint !== undefined, resolvedVersion, instanceKind),
      purpose: dependencies.purpose,
    },
    execution.fitPerformerDir,
    run.path,
    run.performerPort,
    fitConfigPiece.config,
    situationalRunId,
  );
  artifacts.push(...fitConfig.artifacts);
  details.push(...fitConfig.details);

  // After the run we upload every result directory the driver left, so clear any
  // from an earlier run first, or they get uploaded again. Skip when fitPerformerDir
  // is empty (unconfigured localhost): the path would be relative, so rm -rf would
  // delete test-driver/results under the cwd. runTestDriver rejects those runs.
  const driverResultsDir = join(execution.fitPerformerDir, DEFAULT_TEST_DRIVER_MODULE, SITUATIONAL_RESULTS_DIR_NAME);
  if (execution.fitPerformerDir) {
    await execution.removeTree(driverResultsDir);
  }

  const debugLinks: DebugLinkContext = {
    ...environmentDebugLinkContext(),
    ...(dependencies.capellaEnvironment ? { capellaEnvironment: dependencies.capellaEnvironment } : {}),
  };
  const testSelection = expandSituationalPresets(run.testSelection, run.cng);
  let testRun: TestRunResult;
  try {
    testRun = await runTestDriver(
      execution,
      testSelection,
      run.path,
      fitConfig.path,
      run.extraMavenArgs,
      DEFAULT_TEST_DRIVER_MODULE,
      true,
    );
  } catch (err) {
    // The driver can die (e.g. a System.exit) after earlier tests already wrote server
    // and CNG logs under results/. The box is torn down after this, so collect them now,
    // then rethrow the original failure untouched.
    if (execution.fitPerformerDir) {
      await collectResultsAfterDriverFailure(execution, driverResultsDir, runRunDir(run.path), situationalRunId, debugLinks);
    }
    throw err;
  }
  artifacts.push(...testRun.artifacts);
  const pathLabel = formatRunLabel(
    run.path,
    runLabelParts(instanceKind, undefined, run, undefined, run.cng),
  );
  const iterationLabel = (label: string) => `Run ${run.path.runIndex ?? 0} ${label}`;
  details.push(
    { label: iterationLabel("Details"), value: pathLabel },
    { label: iterationLabel("SDK"), value: run.sdk.name },
    ...testRun.details,
  );

  // Read on the host before uploading, so nothing the upload does to the files can hide them.
  const negativeScores = await findNegativeSituationalScores(execution, driverResultsDir);
  for (const negative of negativeScores) {
    details.push({ label: iterationLabel(`Score (${negative.runDir})`), value: String(negative.score) });
  }

  try {
    const uploadOutput = await uploadCollectedResults(execution, driverResultsDir, runRunDir(run.path), situationalRunId, uploadSituationalResults, {
      resultsUpload: dependencies.resultsUpload ?? false,
      // CNG runs have no Capella cluster, so the driver records no Capella id and no links get built.
      debugLinks,
    });
    details.push(...uploadOutput.details);
    artifacts.push(...uploadOutput.artifacts);
  } catch (err) {
    // Don't fail the run if the upload fails - the tests already ran.
    fitCliError(
      `\nCollecting/uploading the run's result files failed: ${(err as Error).message}\n` +
        `  Files: ${join(runRunDir(run.path), SITUATIONAL_RESULTS_DIR_NAME)} (or results.tar there, if extraction failed), or on the box under ${driverResultsDir}.\n` +
        `  Upload by hand before re-running (the next run purges the results dir): bun src/fit/situational/upload-results/upload-results.ts <resultsDir> --situational-run-id ${situationalRunId}`,
    );
  }
  dependencies.recordResult?.({
    path: run.path,
    pathLabel,
    sdk: run.sdk.name,
    type: run.type,
    ok: testRun.ok && negativeScores.length === 0,
    ...(testRun.summary ? { summary: testRun.summary } : {}),
    surefireDir: join(dirname(testRun.logFile), "surefire-reports"),
    ...(testRun.situationalResultsCsv ? { situationalResultsCsv: testRun.situationalResultsCsv } : {}),
  });
  if (!testRun.ok) {
    throwFatalToSession("FIT tests failed — check the test-driver log for details.", testFailureFacts(testRun));
  }
  // Treating FIT/SIT failures as fatal - see https://couchbase.slack.com/archives/C05LNBVQRE3/p1790780184367839?thread_ts=1790679582.397089&cid=C05LNBVQRE3
  if (negativeScores.length > 0) {
    throwFatalToSession(formatNegativeScoresMessage(negativeScores));
  }
  return { artifacts, details };
}

/** A situational run directory whose scores.json5 holds a score below zero. */
export interface NegativeSituationalScore {
  /** The run directory's name under test-driver/results (the run UUID prefix). */
  runDir: string;
  score: number;
  reasons: string[];
}

/** The execution-context methods findNegativeSituationalScores needs. */
export type ScoresReader = Pick<FitExecutionContext, "pathExists" | "capture">;

/**
 * Read each `<driverResultsDir>/<runDir>/scores.json5` the situational driver's Scorer
 * wrote, on the execution host, and return those with a negative score. The driver
 * only records the score and never fails the JUnit test on it, so without this a
 * badly-scoring run passes. A missing `score` key means nothing was scored and is not
 * negative. Best-effort: a scores file that can't be read or parsed warns rather than
 * failing the run, since the test-driver's own result is already known.
 */
export async function findNegativeSituationalScores(
  execution: ScoresReader,
  driverResultsDir: string,
): Promise<NegativeSituationalScore[]> {
  if (!(await execution.pathExists(driverResultsDir))) return [];
  let scoreFiles: string[];
  try {
    const listing = await execution.capture(
      "find",
      [driverResultsDir, "-mindepth", "2", "-maxdepth", "2", "-name", "scores.json5"],
      undefined,
      { quiet: true },
    );
    scoreFiles = listing.split("\n").map((line) => line.trim()).filter(Boolean).sort();
  } catch (err) {
    fitCliWarn(`\nCould not list situational scores under ${driverResultsDir}: ${(err as Error).message}`);
    return [];
  }
  const negatives: NegativeSituationalScore[] = [];
  for (const file of scoreFiles) {
    let scores: Record<string, unknown>;
    try {
      scores = parseScoresJson5(await execution.capture("cat", [file], undefined, { quiet: true }));
    } catch (err) {
      fitCliWarn(`\nCould not read situational score ${file}: ${(err as Error).message}`);
      continue;
    }
    const score = scores.score;
    if (typeof score !== "number" || score >= 0) continue;
    const reasons = Array.isArray(scores.reasons) ? scores.reasons.map(String) : [];
    negatives.push({ runDir: basename(dirname(file)), score, reasons });
  }
  return negatives;
}

export function formatNegativeScoresMessage(negatives: readonly NegativeSituationalScore[]): string {
  const lines = negatives.map((negative) => {
    const reasons = negative.reasons.map((reason) => `\n    ${reason}`).join("");
    return `  ${negative.runDir}: score ${negative.score}${reasons}`;
  });
  return `Situational run scored below zero, though its tests passed:\n${lines.join("\n")}`;
}

/** Why {@link collectResultsAfterDriverFailure} never publishes what it collects. */
export const DRIVER_FAILED_SKIP_REASON = "the test-driver failed before finishing, so the results may be partial";

/**
 * Crash-path counterpart of the normal post-run collection: when runTestDriver throws
 * (e.g. the driver JVM died and left no JUnit reports), pull whatever the driver had
 * already written under results/ — server logs, CNG logs, cbcollects, earlier tests'
 * result files — into this run's artifact dir before the instance goes away.
 *
 * Never publishes: a crashed run's results may be partial (the test in flight never
 * finished or scored), so they shouldn't become datapoints. The kept copy can still be
 * uploaded by hand. Never throws either, so a collection failure can't hide the
 * driver's own error, which the caller rethrows.
 */
export async function collectResultsAfterDriverFailure(
  execution: ResultsCollector,
  driverResultsDir: string,
  localRunDir: string,
  situationalRunId: string,
  debugLinks?: DebugLinkContext,
): Promise<RunOutput> {
  try {
    // The driver may have failed before writing anything (or before it even started).
    // Check here, so uploadCollectedResults' "checkout predates" warning doesn't mislead.
    if (!(await execution.pathExists(driverResultsDir))) {
      return { artifacts: [], details: [] };
    }
    console.log(`\nThe test-driver failed; collecting the result files it had already written under ${driverResultsDir}.`);
    const output = await uploadCollectedResults(execution, driverResultsDir, localRunDir, situationalRunId, uploadSituationalResults, {
      resultsUpload: false,
      skipReason: DRIVER_FAILED_SKIP_REASON,
      ...(debugLinks ? { debugLinks } : {}),
    });
    console.log(
      `  To publish them anyway: bun src/fit/situational/upload-results/upload-results.ts ${join(localRunDir, SITUATIONAL_RESULTS_DIR_NAME)} --situational-run-id ${situationalRunId}`,
    );
    return output;
  } catch (err) {
    fitCliError(
      `\nCollecting the result files after the test-driver failed also failed: ${(err as Error).message}\n` +
        `  Files: ${join(localRunDir, "results.tar")} if it was collected, else on the box under ${driverResultsDir} (lost once the box is torn down).`,
    );
    return { artifacts: [], details: [] };
  }
}

/** The execution-context methods uploadCollectedResults needs. */
export type ResultsCollector = Pick<
  FitExecutionContext,
  "kind" | "pathExists" | "runHiddenUntilFailure" | "collectFile" | "removeTree"
>;

/**
 * Files-mode post-run step: pull the result directories the driver wrote
 * (test-driver/results, one per run) off the execution host into this run's
 * artifact dir, add fit-cli's debug links to them, then upload them to the results
 * S3 bucket, where a downstream job loads them into the results database.
 *
 * Collection and publishing are independent:
 *   - local runs already have their result files;
 *   - remote runs collect and extract them first;
 *   - whether they are then published or kept is {@link resultsUploadSkipReason}'s call.
 *
 * Debug links go in before that decision, so kept files carry them as well and a later
 * manual upload publishes them too. A remote run's results.tar artifact is the driver's
 * own output, from before they were added.
 */
export async function uploadCollectedResults(
  execution: ResultsCollector,
  driverResultsDir: string,
  localRunDir: string,
  situationalRunId: string,
  upload: typeof uploadSituationalResults = uploadSituationalResults,
  opts: {
    resultsUpload?: boolean;
    debugLinks?: DebugLinkContext;
    /** Keep the files rather than publish them, whatever resultsUpload says, for this reason. */
    skipReason?: string;
  } = {},
): Promise<RunOutput> {
  const skipReason = opts.skipReason ?? resultsUploadSkipReason(opts.resultsUpload ?? false);
  const addDebugLinks = (dir: string): void => {
    if (opts.debugLinks) addDebugLinksToResults(dir, opts.debugLinks);
  };
  if (!(await execution.pathExists(driverResultsDir))) {
    fitCliWarn(
      `\nNo result files found under ${driverResultsDir} - the driver checkout likely predates ` +
        `the files-only change (transactions-fit-performer I3f285a9e). Nothing to upload.`,
    );
    return { artifacts: [], details: [] };
  }

  // A local run has the files on this machine already, so upload them directly.
  if (execution.kind === "local") {
    // A run on your own laptop keeps the files locally; upload-results.ts can
    // publish them explicitly.
    if (skipReason) {
      // removeTree wipes driverResultsDir at the start of the next situational
      // run, so copy the results into this run's artifact dir now, or a second
      // local run in a row loses the first one's results with nothing preserved.
      const localResultsDir = join(localRunDir, SITUATIONAL_RESULTS_DIR_NAME);
      rmSync(localResultsDir, { recursive: true, force: true });
      cpSync(driverResultsDir, localResultsDir, { recursive: true });
      addDebugLinks(localResultsDir);
      console.log(`\nResult files preserved to ${localResultsDir}. Not uploaded: ${skipReason}.`);
      return { artifacts: [], details: [{ label: "Preserved results", value: localResultsDir }] };
    }
    addDebugLinks(driverResultsDir);
    return upload(driverResultsDir, RESULTS_BUCKET, { fallbackId: situationalRunId });
  }

  // Remote run: archive the directory on the host, download it, extract locally.
  // Plain tar (not tar -z) since collectFile gzips in transit. Extract from the
  // path collectFile returns, not the one requested: it keeps large files
  // compressed and returns that path instead.
  const localResultsDir = join(localRunDir, SITUATIONAL_RESULTS_DIR_NAME);
  // tar -x overlays rather than replaces, so in case the run directory already
  // holds a previous attempt, clear its extraction and archives first
  // (results.tar or results.tar.gz, by size), or stale copies get re-uploaded.
  for (const stale of [SITUATIONAL_RESULTS_DIR_NAME, "results.tar", "results.tar.gz"]) rmSync(join(localRunDir, stale), { recursive: true, force: true });
  const remoteTar = `${driverResultsDir}.tar`;
  const artifacts: Artifact[] = [];
  try {
    await execution.runHiddenUntilFailure("tar", ["-cf", remoteTar, "-C", driverResultsDir, "."]);
    const collectedTar = await execution.collectFile(remoteTar, join(localRunDir, "results.tar"));
    mkdirSync(localResultsDir, { recursive: true, mode: 0o700 });
    await runLocalCommand("tar", ["-xf", collectedTar, "-C", localResultsDir]);
    // Diagnostics, not results: move them beside the tar, so they outlive the
    // cleanup below and the uploader never sees a dir it would skip.
    const serverLogs = join(localRunDir, SITUATIONAL_SERVER_LOGS_DEST_PATH);
    if (existsSync(serverLogs)) renameSync(serverLogs, join(localRunDir, basename(serverLogs)));
    artifacts.push(artifactFromPath(collectedTar, "Result files the FIT test-driver wrote for this run (archived)"));
  } finally {
    // A cleanup failure here must not fail the upload or hide the real error.
    await execution.removeTree(remoteTar).catch(() => {});
  }

  addDebugLinks(localResultsDir);
  // The tar is the artifact either way. A run that doesn't publish keeps the extracted
  // copy too: an unpacked tree is easier to read than a tar.
  if (skipReason) {
    console.log(`\nCollected result files to ${localResultsDir}. Not uploaded: ${skipReason}.`);
    return { artifacts, details: [{ label: "Preserved results", value: localResultsDir }] };
  }

  const uploaded = await upload(localResultsDir, RESULTS_BUCKET, { fallbackId: situationalRunId });
  // The tar is kept as the artifact and already has the data. Remove the extracted
  // copy so it isn't also swept into this run's end-of-run artifact archive. On
  // upload failure we don't reach here, so the tree stays as the recovery copy.
  rmSync(localResultsDir, { recursive: true, force: true });
  return { artifacts: [...artifacts, ...uploaded.artifacts], details: uploaded.details };
}

/** Run one iteration: stand up (or reuse) its performer, then run the tests. */
interface IterationInputs {
  execution: FitExecutionContext;
  /** Situational groups build their cluster in the driver, so they have no mode. */
  functionalClusterMode?: ResolvedFunctionalExecutionGroup["clusterMode"];
  fitPerformerGerritRef?: string;
  run: ResolvedExecutionRun;
  recordResult: RecordRunResult;
  /** Read only by situational runs. */
  situationalRunId: string;
  /** The run stamp FIT puts on the clusters it allocates. See {@link allocatePurpose}. */
  purpose: string;
  functionalClusterVersion?: string;
  /** See {@link ResultsPublishing.upload}. */
  resultsUpload: boolean;
  /** The group's Capella environment, for the run's debug links. */
  capellaEnvironment: string;
  /** The Couchbase cluster UUID of a Capella cluster fit-cli allocated, for a perf run's debug links. */
  capellaClusterUuid?: string;
  existingPerformer?: RunningPerformer;
  instanceKind?: "aws" | "gcp" | "localhost";
  /** The box's active external services (e.g. otel), if any were started for this box. */
  externalServices?: readonly ExternalServiceHandle[];
}

async function runIteration(inputs: IterationInputs): Promise<{ output: RunOutput; performer?: RunningPerformer }> {
  const { execution, functionalClusterMode, fitPerformerGerritRef, run, recordResult, situationalRunId, purpose, functionalClusterVersion, resultsUpload, capellaEnvironment, capellaClusterUuid, existingPerformer, instanceKind, externalServices = [] } = inputs;
  const artifacts: Artifact[] = [];
  const details: Detail[] = [];

  const ownedPerformer = !existingPerformer;
  let performer: RunningPerformer | undefined;
  if (existingPerformer) {
    // Reuse a performer that is already running for this session — no setup needed.
    performer = existingPerformer;
  } else {
    performer = await setupPerformer(execution, fitPerformerGerritRef, run);
    if (!performer) {
      throwFatalToSession("The performer isn't ready to run; stopping this iteration.");
    }
    artifacts.push(...performer.artifacts);
  }
  if (!performer) {
    throwFatalToSession("The performer isn't ready to run; stopping this iteration.");
  }

  let output: RunOutput;
  try {
    if (run.type === "situational") {
      output = await runSituationalTests(execution, run, { recordResult, situationalRunId, resultsUpload, capellaEnvironment, purpose }, instanceKind);
    } else {
      const clusterMode: ResolvedFunctionalExecutionGroup["clusterMode"] = functionalClusterMode ?? "useExisting";
      output = run.type === "performance"
        ? await runPerformance(execution, clusterMode, run, performer, { recordResult }, functionalClusterVersion, instanceKind, {
            runGroupId: situationalRunId,
            upload: resultsUpload,
            debugLinks: {
              ...environmentDebugLinkContext(),
              // Only a Capella cluster fit-cli allocated has a UUID to link to.
              ...(capellaClusterUuid ? { capellaEnvironment, capellaClusterId: capellaClusterUuid } : {}),
            },
          }, externalServices)
        : await runTests(execution, clusterMode, run, performer, { recordResult, purpose }, functionalClusterVersion, instanceKind, externalServices);
    }
  } catch (err) {
    // When we started this performer ourselves and a FatalToSession error escapes, stop
    // the container now. The outer loop only has a performer reference when runIteration
    // returns successfully, so it cannot stop this one at the next session boundary.
    if (ownedPerformer && err instanceof ClassifiedFailure && err.classification === "FatalToSession") {
      await stopManagedPerformer(execution, performer);
    }
    throw err;
  }
  artifacts.push(...output.artifacts);
  details.push(...output.details);
  return {
    output: { artifacts: combineArtifacts(artifacts), details: combineDetails(details) },
    performer,
  };
}

/** The human debug-access command for whichever cloud provisioned `teardown`'s instance. */
function debugAccessCommandFor(teardown: ExecutionTargetTeardown): string | undefined {
  if (!teardown.instanceId) return undefined;
  if (teardown.provider === "gcp" && teardown.gcpZone && teardown.gcpProject) {
    return gcpDebugAccessCommand(teardown.instanceId, teardown.gcpZone, teardown.gcpProject);
  }
  return ssmStartSessionCommand(teardown.instanceId);
}

/** The instance-termination command for whichever cloud provisioned `teardown`'s instance. */
function terminateCommandFor(teardown: ExecutionTargetTeardown): string | undefined {
  if (!teardown.instanceId) return undefined;
  if (teardown.provider === "gcp" && teardown.gcpZone && teardown.gcpProject) {
    return gcpTerminateInstanceCommand(teardown.instanceId, teardown.gcpZone, teardown.gcpProject);
  }
  return terminateInstanceCommand(teardown.instanceId);
}

/**
 * Translate a run path into a {@link FailureContext} so the end-of-run summary
 * line names the cluster/session (functional) or just the session (clusterless /
 * situational) that failed, rather than internal loop counters.
 */
function failureContextFromPath(path: DefinitionRunPath, label?: string): FailureContext {
  if (path.clusterlessSession) {
    return {
      instanceIndex: path.instanceIndex,
      clusterless: true,
      ...(path.sessionIndex !== undefined ? { sessionIndex: path.sessionIndex } : {}),
      ...(path.runIndex !== undefined ? { runIndex: path.runIndex } : {}),
      ...(label ? { label } : {}),
    };
  }
  return {
    instanceIndex: path.instanceIndex,
    ...(path.clusterIndex !== undefined ? { clusterIndex: path.clusterIndex } : {}),
    ...(path.sessionIndex !== undefined ? { sessionIndex: path.sessionIndex } : {}),
    ...(path.runIndex !== undefined ? { runIndex: path.runIndex } : {}),
    ...(label ? { label } : {}),
  };
}

/**
 * The standardised position label for a failure in a group, matching the
 * `aws1 / 7.6-stable / java:main / func` form used in run headers and log
 * prefixes. With a `run` it names the full path; without one (a cluster- or
 * instance-level failure that has no single run) it names just the box and, for
 * functional groups, the cluster.
 */
function failureLabel(group: ResolvedExecutionGroup, run?: ResolvedExecutionRun): string {
  const instanceKind = group.instance.kind;
  const clusterMode = group.type === "functional" ? group.clusterMode : undefined;
  const clusterVersion = clusterVersionLabel(group);
  const cng = group.cng;
  const capella = isCapellaGroup(group);
  if (run) {
    const isRunCapella = run.type === "functional" && (run.cluster?.flavour === "internal-capella" || run.cluster?.flavour === "production-capella");
    return formatRunLabel(run.path, runLabelParts(instanceKind, clusterMode, run, clusterVersion, cng, isRunCapella, isCapellaAnalyticsGroup(group)));
  }
  return [instanceLabel(group.path, instanceKind), clusterSegmentLabel(group.path, clusterMode, clusterVersion, isEnterpriseAnalyticsGroup(group), capella, isCapellaAnalyticsGroup(group))]
    .filter((segment): segment is string => Boolean(segment))
    .join(" / ");
}

/** The shared cluster an execution group stood up (or resolved), and what teardown needs to remove it. */
export interface GroupClusterState {
  /** The resolved cluster the runs test against. */
  cluster: SelectedCluster;
  /** A CNG container started beside the cluster, which teardown saves the logs of and removes. */
  cngContainer?: StartedCngContainer;
  /** Whether this run allocated it (and so teardown should remove it). */
  allocated: boolean;
  /** cbdinocluster id, present when {@link allocated}; used to remove it. */
  clusterId?: string;
  /** The cbdinocluster command (path) on the target, for teardown removal. */
  cbdinoclusterCommand?: string;
  /**
   * True when the box's cbdinocluster has Capella credentials. Teardown then
   * sweeps the run's leftover Capella clusters through it.
   */
  capellaCredentials?: boolean;
  /** The cluster's artifacts dir, where cbcollect diagnostics are gathered before removal. */
  logsDir?: string;
  /**
   * The Couchbase cluster's own UUID (distinct from cbdinocluster's own tracking
   * id, `clusterId`) — a generic concept that applies beyond Capella/PE. Populated
   * for any cloud (Capella) cluster, PE or not.
   */
  couchbaseClusterUuid?: string;
  /**
   * True only when this cluster has an AWS PrivateLink endpoint that must also be
   * deleted on teardown. Not implied by `couchbaseClusterUuid` alone, since that's
   * populated for every cloud cluster.
   */
  privateEndpointEnabled?: boolean;
  /**
   * The Capella environment ("dev"/"prod"/…) this cluster was created against, when
   * `couchbaseClusterUuid` is set. Used at teardown to check whether cbcollect is
   * supported for this environment (see `capellaLogCollectionAvailable`) before
   * attempting it.
   */
  capellaEnvironment?: string;
  /**
   * True when the run's `cbdinocluster init` created an ephemeral Capella API key
   * pool on the box. Teardown must remove it even when no cluster was allocated.
   */
  capellaKeyPool?: boolean;
}

/** A performer still running at teardown, listed if everything is left up. */
export interface LeftUpPerformer {
  /** Docker container id. */
  containerId: string;
  port: number;
  /** SDK value (e.g. "java") and version. */
  sdk: string;
  version?: string;
}

/**
 * What teardown cleans up through the box's cbdinocluster when no cluster state
 * carries it. That is a situational run, or a functional run whose cluster setup
 * failed.
 */
interface CbdinoclusterCleanup {
  cbdinoclusterCommand: string;
  /** A cluster fit-cli allocated but could not resolve into a usable cluster. */
  clusterId?: string;
  /** Init created the run's Capella API key pool on the box. */
  capellaKeyPool?: boolean;
  /** The box's cbdinocluster has Capella credentials, so teardown sweeps the run's Capella clusters. */
  capellaCredentials?: boolean;
}

interface TeardownInputs {
  /** The remote/local context — absent if the run failed before it came up. */
  execution?: FitExecutionContext;
  teardown: ExecutionTargetTeardown;
  clusterState?: GroupClusterState;
  cleanup?: CbdinoclusterCleanup;
  purpose: string;
  performers: readonly RunningPerformer[];
  performerStates: readonly LeftUpPerformer[];
  /** The box's active external services (e.g. otel), if any were started for this box. */
  externalServices: readonly ExternalServiceHandle[];
  /** Per-run pass/fail outcomes so far, shown as a summary before the leave-up prompt. */
  results: readonly RunResultSummary[];
  cbcollect?: boolean;
  /** See {@link RunFromDefinitionOptions.promptScope}. */
  promptScope?: string;
}

/**
 * Suffix a fixed prompt id with a per-run scope so that repeated runFromDefinition
 * calls in a single process (a preset group running several presets in sequence)
 * don't reuse the same id and trip the replay "used more than once" guard. Returns
 * the base id unchanged when no scope is set, keeping single-run prompt ids stable.
 */
export function scopedPromptId(base: string, scope: string | undefined): string {
  return scope ? `${base}.${scope}` : base;
}

/**
 * Delete a Capella cluster's AWS PrivateLink VPC endpoint(s), if any. Runs
 * against fit-cli's own AWS credentials (not the remote box) — cbdinocluster's
 * `remove` only tears down the cluster itself, never a successfully-linked
 * ("available") VPC endpoint, so this must run separately or the endpoint leaks.
 * `couchbaseClusterUuid` is the Couchbase cluster's own UUID (see
 * {@link GroupClusterState.couchbaseClusterUuid}), not cbdinocluster's own
 * cluster id — the VPC endpoint is tagged with the former.
 * Best-effort: failure here doesn't fail the run's teardown.
 */
async function deleteClusterPrivateEndpoint(couchbaseClusterUuid: string): Promise<void> {
  try {
    await deleteVpcEndpointsForCluster(couchbaseClusterUuid);
  } catch (err) {
    fitCliWarn(`⚠ Failed to delete the private endpoint's VPC endpoint for cluster ${couchbaseClusterUuid}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Delete the ephemeral Capella API key pool the run's init created on the box.
 * Only the last teardown does this. Earlier groups on the same box re-init and
 * rotate the same pool, so removing it sooner would strip the keys they use.
 *
 * The pool reaches here two ways. A functional run carries the fact on its cluster
 * state. A situational run, or a functional run whose cluster setup failed, has no
 * cluster state, so the fact comes in `cleanup`.
 */
async function removeCapellaKeyPool(
  clusterState: GroupClusterState | undefined,
  cleanup: CbdinoclusterCleanup | undefined,
  execution: ClusterCommandExecutor,
): Promise<void> {
  const cbdinocluster = clusterState?.capellaKeyPool
    ? clusterState.cbdinoclusterCommand
    : cleanup?.capellaKeyPool
      ? cleanup.cbdinoclusterCommand
      : undefined;
  if (!cbdinocluster) {
    return;
  }
  await removeCapellaApiKeyPool(cbdinocluster, execution);
}

/**
 * Remove every Capella cluster still stamped with this run's purpose, through the
 * box's cbdinocluster. Catches what the per-group `rm` cannot know about, an
 * allocate that failed part way, or a group whose `rm` failed. Runs whenever the
 * box's cbdinocluster has Capella credentials, whatever the allocate outcome.
 *
 * Must run before {@link removeCapellaKeyPool} (it needs working keys) and before
 * the box is terminated (the config lives on the box). Best effort, a failure
 * never blocks pool removal or instance termination.
 */
async function removeRunCapellaLeftovers(
  clusterState: GroupClusterState | undefined,
  cleanup: CbdinoclusterCleanup | undefined,
  purpose: string,
  execution: ClusterCommandExecutor,
): Promise<void> {
  const cbdinocluster = clusterState?.capellaCredentials
    ? clusterState.cbdinoclusterCommand
    : cleanup?.capellaCredentials
      ? cleanup.cbdinoclusterCommand
      : undefined;
  if (!cbdinocluster) {
    return;
  }
  await removeRunCapellaClusters(cbdinocluster, purpose, execution);
}

/**
 * Tear down just an execution group's own cluster and performers (not the box):
 * stop its performers and remove a cluster it allocated. Used when the box is shared
 * with later execution groups from the same definition instance, so the instance is
 * kept up while this group's per-group resources are cleaned away.
 */
async function disposeGroupClusterAndPerformers(
  execution: FitExecutionContext | undefined,
  clusterState: GroupClusterState | undefined,
  performers: readonly RunningPerformer[],
  cbcollect = false,
  cleanup?: CbdinoclusterCleanup,
): Promise<void> {
  if (!execution) {
    return;
  }
  for (const performer of performers) {
    await stopManagedPerformer(execution, performer);
  }
  popLogContext("performer", "run");
  // This run started the CNG container even when it reused the cluster, so it always removes it.
  if (clusterState?.cngContainer) {
    await disposeCngContainer(execution, clusterState.cngContainer);
  }
  if (clusterState?.allocated && clusterState.clusterId && clusterState.cbdinoclusterCommand) {
    if (clusterState.logsDir && cbcollect) {
      await collectClusterLogsIfSupported(clusterState, execution);
    }
    await removeCluster(clusterState.cbdinoclusterCommand, clusterState.clusterId, execution);
    if (clusterState.privateEndpointEnabled && clusterState.couchbaseClusterUuid) {
      await deleteClusterPrivateEndpoint(clusterState.couchbaseClusterUuid);
    }
    popLogContext("cluster");
  }
  if (cleanup?.clusterId) {
    await removeCluster(cleanup.cbdinoclusterCommand, cleanup.clusterId, execution);
  }
}

/**
 * Tear down a single execution group's resources without prompting: stop its performers,
 * remove a cluster it allocated, stop any external services (e.g. otel), and terminate an
 * instance fit-cli provisioned for it. Used at the end of the last execution group sharing 
 * a box (when it isn't the one we might leave up for debugging).
 */
async function disposeCycleResources(
  execution: FitExecutionContext | undefined,
  teardown: ExecutionTargetTeardown,
  clusterState: GroupClusterState | undefined,
  performers: readonly RunningPerformer[],
  externalServices: readonly ExternalServiceHandle[],
  purpose: string,
  cbcollect = false,
  cleanup?: CbdinoclusterCleanup,
): Promise<RunOutput> {
  await disposeGroupClusterAndPerformers(execution, clusterState, performers, cbcollect, cleanup);
  const stopped = await stopExternalServices(execution, EXTERNAL_SERVICES, externalServices);
  // The box goes next, so the run's Capella leftovers and the pool have to go
  // first, in that order (the leftover sweep needs the pool's keys).
  if (execution) {
    await removeRunCapellaLeftovers(clusterState, cleanup, purpose, execution);
    await removeCapellaKeyPool(clusterState, cleanup, execution);
  }
  if (teardown.terminate) {
    await terminateInstanceWithGuidance(teardown);
  }
  return stopped;
}

/**
 * Terminate the run's EC2 instance, printing loud, actionable guidance if it fails. With the
 * refreshing credentials provider a failure here should no longer be a `RequestExpired` (the SDK
 * re-assumes fit-cli-role), but if teardown still can't terminate — e.g. the underlying SSO
 * session itself lapsed — the instance keeps costing money, so make that impossible to miss
 * rather than let it disappear behind a generic error. Re-throws so existing error handling runs.
 */
async function terminateInstanceWithGuidance(teardown: ExecutionTargetTeardown): Promise<void> {
  console.log(`\nTerminating instance ${teardown.instanceId ?? ""}...`);
  try {
    await teardown.terminate!();
    console.log("✓ Terminated.");
    clearLogContext();
  } catch (err) {
    console.error(
      `\n✗ Failed to terminate instance ${teardown.instanceId ?? "(unknown)"}: ${(err as Error).message}\n` +
        `  It is STILL RUNNING and incurring cloud charges. Remove it with:\n` +
        (terminateCommandFor(teardown) ? `    ${terminateCommandFor(teardown)}\n` : "") +
        (teardown.provider === "gcp" ? "" : `  or sweep every fit-cli instance you own:\n    fit cloud-instances remove-all`),
    );
    throw err;
  }
}

/**
 * Whatever this run type has by way of a report. Every run type keeps its results
 * somewhere different — surefire XML for functional, plus the results CSV for
 * situational, a bundle of CSVs for performance — so this is the one place that knows
 * which to reach for. Printed both as each run finishes and again before the leave-up
 * prompt, which is why it isn't inlined at either.
 */
function printRunResultBody(result: RunResultSummary): void {
  if (result.surefireDir) {
    process.stdout.write(junitToPlainTextFromDir(result.surefireDir));
  } else if (result.perfReports && result.perfReports.length > 0) {
    console.log(result.ok ? "PASS" : "FAIL");
    process.stdout.write(renderPerfReportTable(result.perfReports));
  } else {
    console.log(`${result.ok ? "PASS" : "FAIL"} — no test report available`);
  }
  if (result.situationalResultsCsv) {
    const rows = readSituationalResultsCsv(result.situationalResultsCsv);
    if (rows) {
      console.log("");
      process.stdout.write(renderSituationalResultsPlainText(rows));
    }
  }
}

/**
 * Print one results table per run (with a heading) before the leave-up prompt, so the
 * user can see exactly how each run did before deciding whether to keep resources up
 * for debugging.
 */
function printRunResultsTables(results: readonly RunResultSummary[]): void {
  for (const result of results) {
    const heading = `${result.pathLabel}`;
    console.log(`\n── ${heading} ──`);
    printRunResultBody(result);
  }
}

/**
 * Ask once whether to leave everything up for debugging. If so, leave the
 * instance, cluster and performers running and list them;
 * otherwise stop the performers, remove an allocated cluster, and terminate an
 * instance fit-cli provisioned. The execution context may be absent (the run
 * failed before it came up); only the instance is then up to leave or terminate.
 *
 * Unless everything is being left up, every active external service is always dumped
 * and stopped — including when there was nothing to leave up at all — and the dump's
 * artifacts and details are returned so they reach the run's output.
 */
export async function teardownRun(
  inputs: TeardownInputs,
  overrides: { stopExternalServiceFn?: ExternalService["stop"]; confirmLeaveUpFn?: () => Promise<boolean> } = {},
): Promise<{ leftUp: boolean; output: RunOutput }> {
  const { execution, teardown, clusterState, cleanup, purpose, performers, performerStates, externalServices, results, cbcollect = false, promptScope } = inputs;
  const stopExternalServicesForThisRun = (): Promise<RunOutput> =>
    stopExternalServices(execution, EXTERNAL_SERVICES, externalServices, overrides.stopExternalServiceFn);

  const nothingToLeaveUp = !teardown.terminate && !clusterState && performerStates.length === 0;
  if (nothingToLeaveUp) {
    // Nothing to leave up, so nothing worth a prompt — but an active external service
    // still has to be dumped and stopped. This branch is reached by exactly the runs
    // whose traces and metrics someone will want: a failure can leave no instance,
    // cluster or performer behind (a pre-existing cluster allocates nothing, and a
    // performer fit-cli started is already stopped by the FatalToSession path) while
    // the service is still up. Returning early without dumping leaked the containers
    // and lost the only record of what they collected.
    const output = await stopExternalServicesForThisRun();
    // A failed setup can still leave a cluster, Capella leftovers and a key pool
    // on a box fit-cli does not own. The sweep goes before the pool removal.
    if (execution) {
      if (cleanup?.clusterId) {
        await removeCluster(cleanup.cbdinoclusterCommand, cleanup.clusterId, execution);
      }
      await removeRunCapellaLeftovers(clusterState, cleanup, purpose, execution);
      await removeCapellaKeyPool(clusterState, cleanup, execution);
    }
    return { leftUp: false, output };
  }

  // The run is over (this is the only teardown, run from the outer finally). Make
  // that explicit — the leave-up prompt that follows used to appear right after a
  // "moving to next iteration" line, which read as if more was still to come — then
  // show how each run did so the leave-up choice is informed.
  console.log(`\n${RUN_FINISHED_MARKER}`);
  // Only reprint in interactive mode: in non-interactive mode the leave-up prompt
  // answers itself with the default anyway, and the results were already printed by
  // recordResult as each run completed, so reprinting here is just noise.
  if (results.length > 0 && isInteractiveRun()) {
    printRunResultsTables(results);
  }

  let leaveUp: boolean;
  try {
    leaveUp = overrides.confirmLeaveUpFn
      ? await overrides.confirmLeaveUpFn()
      : await confirm({
          promptId: scopedPromptId("run-from-definition.teardown.leave-up", promptScope),
          message: "Leave everything up (instance, cluster, performer) for debugging?",
          default: false,
        });
  } catch (err) {
    if (err instanceof Error && err.name === "ExitPromptError" && teardown.terminate && teardown.instanceId) {
      fitCliWarn(`\nInstance ${teardown.instanceId} is still running — remember to terminate it when done.`);
      console.log(`\nTerminate it with:\n  ${terminateCommandFor(teardown)}`);
    }
    throw err;
  }

  if (leaveUp) {
    console.log(`\n✓ Leaving everything up.`);

    // List exactly what's been left running so it's clear what is still costing
    // money / holding resources and needs cleaning up later.
    const leftRunning: string[] = [];
    if (teardown.terminate && teardown.instanceId) {
      leftRunning.push(`Instance: ${teardown.instanceId}`);
    }
    if (clusterState) {
      const clusterId = clusterState.clusterId ?? clusterState.cluster.defaultHostname;
      leftRunning.push(`Cluster:  ${clusterId}${clusterState.allocated ? " (allocated by this run)" : ""}`);
    }
    for (const performer of performerStates) {
      const version = performer.version ? `@${performer.version}` : "";
      leftRunning.push(`Performer: ${performer.sdk}${version} — container ${performer.containerId} on port ${performer.port}`);
    }
    if (leftRunning.length > 0) {
      console.log(`\nLeft running:\n${leftRunning.map((line) => `  - ${line}`).join("\n")}`);
    }

    if (externalServices.length > 0) {
      // A service left running with no visible access is worthless for debugging.
      for (const handle of externalServices) {
        console.log(`\n${handle.service} left running on the box:`);
        for (const line of findExternalService(EXTERNAL_SERVICES, handle).describeLeaveUp(handle)) {
          console.log(`  ${line}`);
        }
      }
      if (teardown.kind === "remote") {
        console.log(`  (these are only reachable from the box itself — use the debug access command below, or an SSM port-forwarding session, to reach them from here)`);
      }
    }
    if (teardown.terminate && teardown.instanceId) {
      fitCliWarn(`\nInstance ${teardown.instanceId} is still running — remember to terminate it when done.`);
      console.log(`\nDebug access:\n  ${debugAccessCommandFor(teardown)}`);
      console.log(`\nTerminate it with:\n  ${terminateCommandFor(teardown)}`);
    }
    return { leftUp: true, output: { artifacts: [], details: [] } };
  }

  // Performer and cluster cleanup need the context; skipped if it never came up.
  let externalServicesOutput: RunOutput = { artifacts: [], details: [] };
  if (execution) {
    for (const performer of performers) {
      await stopManagedPerformer(execution, performer);
    }
    popLogContext("performer", "run");
    externalServicesOutput = await stopExternalServicesForThisRun();
    // This run started the CNG container even when it reused the cluster, so it always removes it.
    if (clusterState?.cngContainer) {
      await disposeCngContainer(execution, clusterState.cngContainer);
    }
    if (clusterState?.allocated && clusterState.clusterId && clusterState.cbdinoclusterCommand) {
      if (clusterState.logsDir && cbcollect) {
        await collectClusterLogsIfSupported(clusterState, execution);
      }
      await removeCluster(clusterState.cbdinoclusterCommand, clusterState.clusterId, execution);
      if (clusterState.privateEndpointEnabled && clusterState.couchbaseClusterUuid) {
        await deleteClusterPrivateEndpoint(clusterState.couchbaseClusterUuid);
      }
      popLogContext("cluster");
    }
    if (cleanup?.clusterId) {
      await removeCluster(cleanup.cbdinoclusterCommand, cleanup.clusterId, execution);
    }
    // Outside the block above. Leftovers and a pool can exist when allocation
    // failed, or when the run reused a cluster it did not allocate. The leftover
    // sweep goes first because it needs the pool's keys.
    await removeRunCapellaLeftovers(clusterState, cleanup, purpose, execution);
    await removeCapellaKeyPool(clusterState, cleanup, execution);
  }
  if (teardown.terminate) {
    await terminateInstanceWithGuidance(teardown);
  }
  return { leftUp: false, output: externalServicesOutput };
}

/**
 * Whether this run is interactive (so we can prompt) or running with default
 * answers (CI). Mirrors how PromptSession decides its mode: the `definition`
 * command (every launch form, via markNonInteractiveByDefault) and the
 * run-from-definition entrypoint default to non-interactive unless `--interactive`
 * is passed. The wizard reaches runFromDefinition without that marker, so it
 * stays interactive.
 */
function isInteractiveRun(): boolean {
  const { interactive } = extractInteractiveFlag(process.argv.slice(2));
  return interactive || !defaultsToNonInteractive();
}

/**
 * Decide the run-wide override for where every execution group runs, ignoring each
 * group's `instance:` setting. Interactively we ask whether to honour the file
 * (default), force everything onto localhost, or run every group on one existing
 * AWS EC2 instance; non-interactively we
 * honour the definition file so a CI run provisions whatever the file asks for.
 */
async function resolveExecutionOverride(
  groups: readonly ResolvedExecutionGroup[],
  promptScope: string | undefined,
): Promise<ExecutionOverride> {
  if (!isInteractiveRun()) {
    return { kind: "definition" };
  }
  const allSameKind = groups.every((g) => g.instance.kind === groups[0].instance.kind);
  const definitionDestination =
    groups.length === 1 || allSameKind
      ? groups[0].instance.kind
      : groups.map((g, i) => `group ${i + 1}: ${g.instance.kind}`).join(", ");
  const allLocalhost = groups.every((g) => g.instance.kind === "localhost");
  const requiresCloudCluster = groups.some(
    (g) =>
      g.cng ||
      (g.instance.kind === "aws" && g.instance.privateEndpoint !== undefined) ||
      (g.instance.kind === "gcp" && g.instance.privateEndpoint !== undefined),
  );
  for (let attempt = 1; ; attempt++) {
    const choice = await select<ExecutionOverride["kind"]>({
      promptId: scopedPromptId(`run-from-definition.execution-override.attempt-${attempt}`, promptScope),
      message: "Where should this run execute?",
      default: "definition",
      choices: [
        { name: `Where the definition says: ${definitionDestination}`, value: "definition" },
        ...(allLocalhost ? [{ name: "On a fresh cloud instance (provision a new one)", value: "aws" as const }] : []),
        {
          name: "Everything on localhost (good for testing and local development)",
          value: "localhost",
          ...(requiresCloudCluster
            ? { disabled: "can't test CNG or a Private Endpoint locally" }
            : {}),
        },
        { name: "Everything on an existing AWS EC2 instance (good for rapid iteration)", value: "existing" },
      ],
    });
    if (choice === "definition" || choice === "localhost" || choice === "aws") {
      return { kind: choice };
    }
    const existing = await selectExistingInstanceForOverride(attempt);
    if (existing !== "back") {
      return { kind: "existing", existing };
    }
    // Couldn't connect to an existing instance; loop back to the choice.
  }
}

/** One-line description of where a group will run, given the run-wide override. */
function describeExecutionOverride(override: ExecutionOverride, declaredKind: string): string {
  switch (override.kind) {
    case "localhost":
      return "localhost (forced)";
    case "aws":
      return "cloud (fresh instance, forced)";
    case "existing":
      return `existing AWS EC2 instance ${override.existing.instanceId} (forced)`;
    default:
      return declaredKind;
  }
}

export interface RunFromDefinitionOptions {
  /** Same value across several calls groups them as one situational run. */
  situationalRunId?: string;
  /**
   * `--results-upload`: publish situational and performance result files to the results
   * bucket. Without it they are kept on disk, wherever the run executes; CI passes it. The
   * run-artifacts zip is unaffected.
   */
  resultsUpload?: boolean;
  cbcollect?: boolean;
  /**
   * A Slack thread reference (permalink / channel:ts / p-number / ts). When set, a
   * run summary is posted as a threaded reply once the run finishes. Best-effort:
   * a Slack failure warns but never affects the run's outcome or exit code.
   */
  slackThread?: string;
  /**
   * Disambiguator appended to prompt ids that are issued once per runFromDefinition
   * call. When a preset group runs several presets in one process (see run.ts), each
   * call would otherwise reuse the same fixed prompt id (e.g. the teardown leave-up
   * prompt) and trip the "used more than once in this run" replay guard. Left unset
   * for single-preset / single-definition runs so their prompt ids stay unchanged.
   */
  promptScope?: string;
  /**
   * Escalate any failure (FatalToInstance/FatalToCluster/FatalToSession/FatalToRun)
   * to FatalToAll, aborting the entire definition run instead of continuing to the
   * next run/cluster/instance — backs `--stop-on-failure`. NonFatal failures (e.g. a
   * transient AWS credential refresh) are untouched; they were never something a run
   * should abort over.
   */
  stopOnFailure?: boolean;
  /**
   * When set alongside slackThread, this call appends its SlackRunResult rows to this
   * array instead of posting its own message. Lets a preset group (run.ts) collect
   * every preset's rows and post one combined Slack message after the whole group
   * finishes, instead of one message per preset.
   */
  deferSlackTo?: SlackRunResult[];
  /**
   * Path to flush accumulated Slack result rows to after every completed run, not just
   * once at the end. A definition can carry several instances that run sequentially in
   * one process (e.g. testing two Capella versions) inside a single, hard-time-capped CI
   * job — if a later instance hangs and gets force-cancelled, this ensures an earlier
   * instance's already-good result was already on disk rather than lost along with it.
   */
  slackResultFile?: string;
}

/**
 * `--repo-dir` only affects localhost execution (it's read via
 * `resolveFitPerformerDir`) — a remote (AWS or GCP) instance always clones
 * transactions-fit-performer fresh from GitHub (`ensureRemoteRepos`) and
 * silently ignores it. True when that mismatch is present, so the caller can
 * fast-fail instead of letting the override look like it worked.
 *
 * Takes the *resolved* `executionOverride` rather than each group's raw
 * `instance:` setting, since an interactive run can override the definition's
 * declared destination (e.g. force everything onto localhost) — this must
 * reflect where execution actually ends up, not just what the definition
 * file says, or `--interactive` runs would fast-fail before the user even
 * gets a chance to pick localhost. Mirrors the same override precedence as
 * `resolveExecutionGroupTarget` (existing/aws override -> always remote;
 * localhost override -> never remote; definition -> per-group instance kind).
 */
export function repoDirOverrideConflictsWithRemote(
  repoDirOverrides: readonly string[],
  executionOverride: ExecutionOverride,
  groups: readonly ResolvedExecutionGroup[],
): boolean {
  if (repoDirOverrides.length === 0) return false;
  if (executionOverride.kind === "localhost") return false;
  if (executionOverride.kind === "aws" || executionOverride.kind === "existing") return true;
  return groups.some((g) => g.instance.kind === "aws" || g.instance.kind === "gcp");
}

/** Run FIT functional tests as described by the definition file at `definitionPath`. */
export async function runFromDefinition(
  definitionPath: string,
  options: RunFromDefinitionOptions = {},
): Promise<RunOutput> {
  const tracker = new RunFailureTracker();
  const { cbcollect = false, slackThread, promptScope, stopOnFailure = false, deferSlackTo, slackResultFile, resultsUpload = false } = options;
  const definition = loadDefinition(definitionPath);
  const resolved = resolveDefinition(definition);
  const executionGroups = buildExecutionGroups(resolved.instances);
  console.log(`\nRunning FIT tests from definition:\n  ${definitionPath}`);
  if (definition.description) {
    console.log(`  Description: ${definition.description}`);
  }

  const preconditionCtx: FailureContext = { instanceIndex: 0 };
  const repoDirOverrides = activeRepoDirOverrideNames();
  // Comma-separated presets are separate calls, so they get separate ids by design.
  const situationalRunId = options.situationalRunId ?? randomUUID();
  const purpose = allocatePurpose();
  console.log(`  Run stamp ${purpose} (the cbdinocluster purpose of this run's clusters)`);

  // One run-wide choice over where every execution group runs: honour the file, force
  // localhost, or run all groups on one existing EC2 instance. Resolved this early
  // (ahead of the GitHub/AWS credential checks below) so we know whether AWS will be
  // needed at all before checking for it. Each group then provisions its own target
  // accordingly.
  const executionOverride = await resolveExecutionOverride(executionGroups, promptScope);
  const forceLocalhost = executionOverride.kind === "localhost";
  const forceAws = executionOverride.kind === "aws";
  const willRunOnAws =
    !forceLocalhost &&
    (forceAws ||
      executionGroups.some((group) => group.type === "situational") ||
      (executionOverride.kind === "definition" &&
        executionGroups.some((g) => g.instance.kind === "aws")));
  const willRunOnGcp =
    !forceLocalhost &&
    executionOverride.kind === "definition" &&
    executionGroups.some((g) => g.instance.kind === "gcp");

  // Checked here, now that the interactive execution-override choice (if any) is known,
  // rather than against the definition's raw declared destination — otherwise an
  // --interactive run combined with --repo-dir would fast-fail before the user even got
  // a chance to pick "everything on localhost" and sidestep the conflict entirely.
  if (repoDirOverrideConflictsWithRemote(repoDirOverrides, executionOverride, executionGroups)) {
    fitCliError(
      { classification: "FatalToAll" },
      `\n--repo-dir ${repoDirOverrides.join(", ")}: this run executes on a remote (AWS or GCP) instance. ` +
        "A remote instance always clones transactions-fit-performer fresh from GitHub " +
        "(see ensureRemoteRepos) and silently ignores --repo-dir, which only affects localhost " +
        "execution. Run against a localhost instance instead, or drop --repo-dir.",
    );
    tracker.record("FatalToAll", "--repo-dir was combined with a remote instance", preconditionCtx);
    return finalizeRunFromDefinition([], [], undefined, tracker.worst, tracker.failureCount);
  }

  // A remote perf run ships a fit-cli built from this working tree. That compile is the
  // likeliest thing in the run to fail, so do it before any instance or cluster exists.
  if (runsPerfRemotely(executionGroups, executionOverride)) {
    try {
      await prebuildRemoteFitCliBinary();
    } catch (err) {
      const message = `Couldn't build the fit-cli binary that remote perf runs need: ${(err as Error).message}`;
      fitCliError({ classification: "FatalToAll" }, `\n✗ ${message}`);
      tracker.record("FatalToAll", message, preconditionCtx);
      return finalizeRunFromDefinition([], [], undefined, tracker.worst, tracker.failureCount);
    }
  }

  // AWS is needed for EC2 execution groups AND for situational cbdinocluster cloud-deployer
  // runs (even on localhost's own machine, credentials get forwarded to the remote box).
  // Check this before anything else that might need AWS — including GitHub credentials
  // below, whose own AWS Secrets Manager fallback would otherwise produce a confusing
  // "localhost.github.user not found" error when the real problem is AWS credentials.
  // Better to fail here than after a multi-hour run.
  let awsCredentials: AwsCredentials | undefined;
  if (willRunOnAws || needsResultsUpload(executionGroups, resultsUpload)) {
    const result = await checkAwsCredentials();
    if (!result.ok) {
      fitCliError({ classification: "FatalToAll" }, `\n✗ ${result.message}`);
      tracker.record("FatalToAll", result.message, preconditionCtx);
      return finalizeRunFromDefinition([], [], undefined, tracker.worst, tracker.failureCount);
    }
    awsCredentials = result.credentials;
  }

  // GCP's mirror of the AWS check above: confirm ADC, project reachability, IAM
  // permissions, and the separate `gcloud` CLI login session (needed for
  // IAP-tunneled SSH) all work before provisioning anything. Without this, a
  // problem here only surfaced after a GCP instance was already launched and
  // waitForIapSsh's multi-minute timeout expired — e.g. a stale `gcloud auth
  // login` session, seen live: it silently ate ~4 minutes and skipped the whole
  // execution group deep into an otherwise-healthy multi-hour run.
  if (willRunOnGcp) {
    const result = await checkGcpCredentials(requireGcpConfig().project);
    if (!result.ok) {
      fitCliError({ classification: "FatalToAll" }, `\n✗ ${result.message}`);
      tracker.record("FatalToAll", result.message, preconditionCtx);
      return finalizeRunFromDefinition([], [], undefined, tracker.worst, tracker.failureCount);
    }
  }

  // Resolve GitHub credentials upfront so we fail before provisioning an instance.
  // Needed for functional cbdinocluster groups, and for situational CNG groups too
  // (cbdinocluster's own GitHub config is what CAO uses to pull the private
  // ghcr.io/cb-rhcc images — without it, cbdinocluster init runs with
  // --disable-github and CAO can't authenticate the image pull).
  let githubCredentials: { user: string; token: string } | undefined;
  if (needsGithubCredentials(executionGroups)) {
    if (!willRunOnAws) {
      console.log(
        "This instance doesn't run on AWS, but AWS is still needed here to fetch AWS Secrets.",
      );
    }
    const result = await resolveGithubCredentials();
    if (typeof result === "string") {
      fitCliError({ classification: "FatalToAll" }, `\n✗ ${result}`);
      tracker.record("FatalToAll", result, preconditionCtx);
      return finalizeRunFromDefinition([], [], undefined, tracker.worst, tracker.failureCount);
    }
    githubCredentials = result;
  }

  const artifacts: Artifact[] = [];
  const details: Detail[] = [];
  // Instance-specific details (SSH command, workspace path, etc.) — only included
  // in the final summary when the instance is left up for debugging; meaningless
  // (and misleading) after the instance is terminated.
  const instanceDetails: Detail[] = [];
  // Per-run pass/fail outcomes, collected as the loop runs (even for runs that
  // fail) so teardown can show a results summary before asking to leave up.
  const runResults: RunResultSummary[] = [];
  const recordResult: RecordRunResult = (result) => {
    runResults.push(result);
    // Show results immediately so users see each run's outcome as it completes
    // rather than waiting for all runs to finish.
    const heading = `${result.pathLabel} (${result.sdk})`;
    console.log(`\n── ${heading} ──`);
    printRunResultBody(result);
    // appendRunSummaryToGhaSummary is synchronous and catches its own errors internally.
    appendRunSummaryToGhaSummary(result);
    // Flushed after every run, not just once at the end of the whole definition: this
    // definition's instances run sequentially in one process inside a single, hard-time-
    // capped CI job, so an instance that hangs and gets force-cancelled would otherwise
    // take an already-good earlier instance's result down with it.
    if (slackResultFile) {
      const resultsSoFar = buildSlackRunResults(runResults);
      writeFileSync(
        slackResultFile,
        JSON.stringify({ passed: resultsSoFar.every((r) => r.ok), results: resultsSoFar }),
        "utf8",
      );
    }
  };

  const runDir = ensureRunDir();
  const definitionCopyPath = join(runDir, basename(resolve(definitionPath)));
  copyFileSync(definitionPath, definitionCopyPath);
  artifacts.push(artifactFromPath(definitionCopyPath, "Definition file used for this run", runDir));

  // Fail early if any group will run on localhost but the performer checkout isn't configured.
  // The same check happens inside ensureWorkspace, but that fires deep into the run (after
  // cluster creation), so catching it here saves the user a long wait.
  const willRunLocally =
    forceLocalhost ||
    (executionOverride.kind === "definition" &&
      executionGroups.some((g) => g.instance.kind === "localhost"));
  if (willRunLocally && !resolveFitPerformerDir()) {
    fitCliError(
      { classification: "FatalToAll" },
      `\n✗ No local transactions-fit-performer checkout is configured.\n` +
        `  Run \`${runScriptPrefix("config")} edit\` and enable localhost testing ` +
        `(sets localhost.repos."transactions-fit-performer".dir).`,
    );
    tracker.record("FatalToAll", "No local transactions-fit-performer checkout configured", preconditionCtx);
    return finalizeRunFromDefinition([], [], undefined, tracker.worst, tracker.failureCount);
  }

  // The "active" set tracks the cycle currently up so the outer finally tears down
  // (or offers to leave up) the right instance/cluster/performers. Completed,
  // non-final cycles dispose of their own resources inside the loop.
  //
  // Execution groups from the same definition instance share one box (same
  // path.instanceIndex): we provision/reconnect for the first such group and reuse
  // it for the rest, tearing it down only once the last group on it is done. While a
  // box is shared, activeExecution/activeTeardown persist across cycles;
  // currentBoxInstanceIndex says which definition instance that box belongs to.
  let activeExecution: FitExecutionContext | undefined;
  // The registered external services (currently just otel: collector/Jaeger/Prometheus)
  // for the current box. Started lazily the first time a functional group runs on it
  // (see the group.type === "functional" block below), reused across every
  // later functional group sharing the box, and stopped at exactly the same
  // sites the box itself is torn down — never in disposeGroupClusterAndPerformers,
  // which keeps the box up for the next group.
  let activeExternalServices: ExternalServiceHandle[] = [];
  // Keeps the box's AWS credentials current for the whole run. Credentials assumed from a
  // temporary identity (SSO, instance profile, an already-assumed role) are capped at 1h, so
  // a multi-hour situational/PE suite outlives its own credentials without this. Restarted
  // whenever credentials are (re)installed, stopped once in the outer finally.
  let activeCredsRefresher: RemoteAwsCredsRefresher | undefined;
  // Carried across restarts (a box shared by several execution groups reinstalls credentials
  // per group), so a failure in an earlier group still reaches the end-of-run summary.
  let credsRefreshFailures = 0;
  let credsRefreshLastError: string | undefined;
  // Must be awaited *before* credentials are reinstalled on the same box: a tick still in
  // flight would otherwise be staging the same files concurrently with the install.
  const stopCredsRefresher = async (): Promise<void> => {
    if (!activeCredsRefresher) return;
    await activeCredsRefresher.stop();
    credsRefreshFailures += activeCredsRefresher.failures;
    credsRefreshLastError = activeCredsRefresher.lastError ?? credsRefreshLastError;
    activeCredsRefresher = undefined;
  };
  let activeTeardown: ExecutionTargetTeardown = { kind: "local" };
  let currentBoxInstanceIndex: number | undefined;
  let activeRunPath: DefinitionRunPath | undefined;
  let activeClusterState: GroupClusterState | undefined;
  let activeCleanup: CbdinoclusterCleanup | undefined;
  let activePerformers: RunningPerformer[] = [];
  let activePerformerStates: LeftUpPerformer[] = [];
  try {
    const countGroupIterations = (group: (typeof executionGroups)[number]): number =>
      group.type === "functional"
        ? group.sessions.reduce((s, session) => s + session.runs.length, 0)
        : group.runs.length;
    const totalGlobalIterations = executionGroups.reduce((total, group) => total + countGroupIterations(group), 0);
    let globalIterationIndex = 0;

    const reportCngSkip = (group: ResolvedExecutionGroup, run?: ResolvedExecutionRun): void => {
      const what = run ? `${run.sdk.name} SDK doesn't` : "SDKs in this execution group don't";
      const message = `skipped, as the ${what} support CNG`;
      fitCliWarn(`\n→ ${failureLabel(group, run)}: ${message}.`);
      details.push({ label: `Skipped ${failureLabel(group, run)}`, value: message });
      // A run of nothing but skips exits 0, so the job goes green: say why on its summary page.
      emitGhaNotice("CNG run skipped", `${failureLabel(group, run)}: ${message}.`);
    };

    // The next group that will actually run. Skipped groups never touch the box, so
    // box-lifecycle decisions (keep it for the next group, or tear it down) must
    // look past them: otherwise a box kept for a skipped group is never torn down.
    const nextRunnableGroup = (cycleIndex: number): ResolvedExecutionGroup | undefined =>
      executionGroups.slice(cycleIndex + 1).find((g) => !shouldSkipCngGroup(g));

    try {
    for (let cycleIndex = 0; cycleIndex < executionGroups.length; cycleIndex++) {
      const group = executionGroups[cycleIndex];
      if (!group) {
        break;
      }
      clearLogContext();
      console.log(`\nExecution group ${cycleIndex + 1}/${executionGroups.length}: ${group.type}`);
      console.log(`  Execution: ${describeExecutionOverride(executionOverride, group.instance.kind)}`);
      console.log(`  Cluster: ${clusterLabel(group)}`);

      if (shouldSkipCngGroup(group)) {
        reportCngSkip(group);
        globalIterationIndex += countGroupIterations(group);
        continue;
      }

      // Only after the skip check: a skipped group owns no resources, so failure
      // context must keep pointing at the last group that ran.
      activeRunPath = group.path;

      // Acquire this cycle's execution target. Execution groups from the same
      // definition instance share one box: reuse the box (and its prepared
      // workspace) when the previous group belonged to the same instanceIndex;
      // otherwise provision (or run locally) a fresh one per the definition.
      const reuseBox =
        currentBoxInstanceIndex === group.path.instanceIndex && activeExecution !== undefined;
      let cycleTeardown: ExecutionTargetTeardown;
      let execution: FitExecutionContext;
      if (reuseBox) {
        cycleTeardown = activeTeardown;
        execution = activeExecution!;
        console.log(
          `  Instance: reusing the box from the previous execution group (definition instance ${group.path.instanceIndex + 1}).`,
        );
        setLogContext({ env: instanceLabel(group.path, cycleTeardown.kind === "remote" ? (cycleTeardown.provider === "gcp" ? "gcp" : "aws") : "localhost") });
      } else {
        const targetOutcome = await resolveExecutionGroupTarget(group.instance, executionOverride, cycleIndex, group.type, isInteractiveRun());
        artifacts.push(...targetOutcome.artifacts);
        instanceDetails.push(...targetOutcome.details);
        if (!targetOutcome.ready) {
          const message = `Could not acquire an execution target for execution group ${cycleIndex + 1}`;
          if (stopOnFailure) {
            throw new ClassifiedFailure(`${message} (stopping — --stop-on-failure)`, "FatalToAll");
          }
          fitCliError({ classification: "FatalToInstance" }, `\n✗ ${message}; skipping it.`);
          tracker.record("FatalToInstance", message, failureContextFromPath(group.path, failureLabel(group)));
          globalIterationIndex += countGroupIterations(group);
          continue;
        }
        cycleTeardown = targetOutcome.teardown;
        activeTeardown = cycleTeardown;
        setLogContext({ env: instanceLabel(group.path, cycleTeardown.kind === "remote" ? (cycleTeardown.provider === "gcp" ? "gcp" : "aws") : "localhost") });

        const firstSdk = group.type === "functional" ? group.sessions[0]?.sdk : group.runs[0]?.sdk;
        execution = await createFitExecutionContext(targetOutcome.target, firstSdk, {
          instancePath: group.path,
        });
        activeExecution = execution;
        currentBoxInstanceIndex = group.path.instanceIndex;
        artifacts.push(...execution.artifacts);
        instanceDetails.push(...execution.details);
      }

      let activeCycle = group;
      let clusterState: GroupClusterState | undefined;
      let cleanup: CbdinoclusterCleanup | undefined;
      const cyclePerformers: RunningPerformer[] = [];
      const cyclePerformerStates: LeftUpPerformer[] = [];

      try {
        // Functional observability tests send traces/metrics to a collector and then
        // poll it back, and performance runs send theirs there to be dumped as artifacts. fit-cli spins up its own ephemeral external services (otel:
        // collector/Jaeger/Prometheus) for this box (replacing the old shared
        // performance-sdk.couchbase.com box) — start them once per box, before any
        // functional group needs them, so a broken stack fails fast here instead of
        // 60s-per-assertion into the test run.
        if (group.type === "functional" && activeExternalServices.length === 0) {
          for (const service of EXTERNAL_SERVICES) {
            console.log(`\nStarting ${service.name} on ${execution.description}...`);
            const handle = await service.start(execution, instanceRunDir(group.path), loadEnvironments().externalServices);
            activeExternalServices.push(handle);
            artifacts.push(...handle.artifacts);
            instanceDetails.push(...handle.details);
            console.log(`  ✓ ${service.name} is up.`);
          }
        }

        if (group.type === "functional") {
          // CNG cycles need Kubernetes where cbdinocluster runs: check it on
          // localhost, or stand up k3d (and point the uploaded ~/.cbdinocluster at
          // it) on a clean instance, before allocating anything.
          let functionalCycle = await prepareFunctionalCngCycle(group, execution);

          // Capella functional: upload credentials and inject init args + deployer
          // before the cluster setup step. Mirrors the situational branch above but
          // scoped to the cluster (not the instance), using the cluster's `capella`
          // block rather than the instance-level capellaEnvironment.
          const capellaSetup = functionalCycle.cbdinocluster?.capella;
          if (capellaSetup !== undefined) {
            const capellaEnvironment = capellaSetup.environment ?? DEFAULT_CAPELLA_ENV;
            if (execution.kind === "remote") {
              if (!group.cbdinoclusterSource && !(await execution.commandAvailable("cbdinocluster"))) {
                await installCbdinoclusterRemote(execution);
              }
              let capella;
              try {
                capella = await resolveCapellaConfig({ block: capellaEnvironment });
              } catch (err) {
                throwFatalToCluster(
                  `Capella functional runs allocate Capella clusters, but the "${capellaEnvironment}" Capella ` +
                    `credentials couldn't be resolved: ${(err as Error).message}`,
                );
              }
              await uploadRemoteCapellaConfig(execution.target, execution.rootDir, capella, capellaEnvironment);
              // Private endpoint setup needs cbdinocluster's own AWS block enabled (it calls
              // the EC2 API directly for CreateVpcEndpoint) — forward the same fit-cli-role
              // credentials the situational branch uses, so setup-link can authenticate.
              if (capellaSetup.privateEndpoint && awsCredentials) {
                await stopCredsRefresher();
                const expiry = await uploadRemoteAwsCredentials(execution.target, execution.rootDir, awsCredentials);
                activeCredsRefresher = startRemoteAwsCredsRefresher(execution.target, execution.rootDir, expiry);
              }
            }
            // Inject the derived init args and deployer into the cbdinocluster plan.
            // Neither lives in the definition file — both are derived from capella.cloudProvider.
            functionalCycle = {
              ...functionalCycle,
              cbdinocluster: {
                ...functionalCycle.cbdinocluster!,
                init: {
                  args: capellaFunctionalCbdinoclusterInitArgs(
                    capellaSetup.cloudProvider,
                    undefined,
                    capellaSetup.privateEndpoint !== undefined,
                  ),
                },
                deployer: "cloud",
              },
            };
          }

          // Capella Analytics clusters use cbdinocluster's cloud deployer, which
          // requires CAPELLA_* env vars on the box so `cbdinocluster init --auto`
          // writes the capella block.  Mirror the situational path's credential
          // forwarding, but skip AWS (the cloud deployer talks to the Capella
          // control plane, not EC2 directly).
          if (isCapellaAnalyticsGroup(functionalCycle) && execution.kind === "remote") {
            await uploadCapellaCredsForCloudDeployer(
              execution,
              functionalCycle.capellaEnvironment,
              `Capella Analytics clusters use cbdinocluster's cloud deployer`,
            );
            // If the definition didn't supply custom init args, override the
            // default (which disables Capella) with args that leave it enabled.
            if (functionalCycle.cbdinocluster && !functionalCycle.cbdinocluster.init?.args) {
              functionalCycle = {
                ...functionalCycle,
                cbdinocluster: {
                  ...functionalCycle.cbdinocluster,
                  init: { ...functionalCycle.cbdinocluster.init, args: capellaAnalyticsCbdinoclusterInitArgs() },
                },
              };
            }
          }
          const setup = await setupCluster(functionalCycle, purpose, execution, setupDeclarativeCluster, githubCredentials);
          activeCycle = setup.group;
          clusterState = setup.clusterState;
          cleanup = setup.cleanup;
          artifacts.push(...setup.artifacts);
          details.push(...setup.details);
          if (cbdinoclusterSetupFailed(activeCycle, true)) {
            throwFatalToCluster("setup-cluster didn't produce a cluster, so this execution group can't continue.");
          }
          if (clusterState) {
            // No SSH tunnel hint any more — fit-cli no longer generates a key for the
            // box (see the SSM migration), so there's nothing to offer an SSH
            // local-port-forward with when the cluster is a plain-docker deploy on a
            // remote instance.
            await printClusterUiAccess(clusterState.cluster, undefined);
            setLogContext({
              cluster: clusterSegmentLabel(activeCycle.path, activeCycle.clusterMode, clusterVersionLabel(activeCycle), isEnterpriseAnalyticsGroup(activeCycle), isCapellaGroup(activeCycle), isCapellaAnalyticsGroup(activeCycle)),
            });
          }
        } else if (group.cng) {
          // CNG situational: cbdino deploys the cluster via the Couchbase
          // Autonomous Operator, not the Capella cloud deployer, so there are no
          // Capella/AWS credentials to forward — just a working Kubernetes.
          if (execution.kind === "remote" && !group.cbdinoclusterSource && !(await execution.commandAvailable("cbdinocluster"))) {
            await installCbdinoclusterRemote(execution);
          }
          const cngGroup = await prepareSituationalCngCycle(group, execution);
          // No key pool to track. CNG forwards no Capella credentials, so init cannot create one.
          await prepareCbdinoclusterInit(
            execution,
            cngGroup.cbdinoclusterInit,
            purpose,
            githubCredentials,
            instanceRunDir(group.path),
            group.cbdinoclusterSource,
          );
        } else {
          const capellaEnvironment = group.type === "situational" ? group.capellaEnvironment : DEFAULT_CAPELLA_ENV;
          // Which direct cloud-infra block cbdinocluster also needs, for situational
          // PE's setup-link (it calls the CSP's API directly) — mirrors the functional
          // Capella branch above, keyed off the instance's own cloud instead of the
          // cluster's capella.cloudProvider.
          const cloudProvider: "aws" | "gcp" = group.instance.kind === "gcp" ? "gcp" : "aws";
          // Docker clusters (Enterprise Analytics, Insights): no Capella, and AWS only for the DNS tests' Route53 records.
          const docker = group.type === "situational" && group.runs.every(isDockerSituationalRun);
          let capellaEndpoint: string | undefined;
          if (execution.kind === "remote") {
            // When a source is specified the binary will be built from the PR
            // by prepareCbdinoclusterInit → resolveCbdinoclusterCommand; skip
            // the pre-emptive release install so we don't waste time installing
            // the latest release only to overwrite it immediately with a PR build.
            if (!group.cbdinoclusterSource && !(await execution.commandAvailable("cbdinocluster"))) {
              await installCbdinoclusterRemote(execution);
            }
            // Forward Capella and AWS settings before init so `cbdinocluster init --auto`
            // (run via a login shell sourcing ~/.profile) picks them up and writes the
            // capella and aws blocks. Without an API secret it can't enable Capella, so fail
            // clearly rather than letting `cbdinocluster allocate` later fail with "no deployers".
            capellaEndpoint = docker ? undefined : await uploadCapellaCredsForCloudDeployer(
              execution,
              capellaEnvironment,
              `Situational runs allocate Capella clusters`,
            );
            // GCP needs no equivalent credential upload — the box's attached service
            // account already provides ADC for cbdinocluster's GCP PSC calls.
            if ((cloudProvider === "aws" || docker) && awsCredentials) {
              await stopCredsRefresher();
              const expiry = await uploadRemoteAwsCredentials(execution.target, execution.rootDir, awsCredentials);
              activeCredsRefresher = startRemoteAwsCredsRefresher(execution.target, execution.rootDir, expiry);
            }
          }
          // Inject the derived cloud-provider init args when the definition didn't
          // supply custom ones, so `cbdinocluster init --auto` enables the right
          // cloud block instead of always defaulting to aws (see
          // situationalCbdinoclusterInitArgs).
          const cbdinoclusterInit = group.cbdinoclusterInit && !group.cbdinoclusterInit.args
            ? { ...group.cbdinoclusterInit, args: docker ? dockerSituationalCbdinoclusterInitArgs() : situationalCbdinoclusterInitArgs(undefined, cloudProvider) }
            : group.cbdinoclusterInit;
          const initResult = await prepareCbdinoclusterInit(
            execution,
            cbdinoclusterInit,
            purpose,
            githubCredentials,
            instanceRunDir(group.path),
            group.cbdinoclusterSource,
          );
          // Recorded before the check below, so a fatal there still leaves teardown
          // something to remove. The box has Capella credentials once they were
          // uploaded or init created the key pool.
          if (initResult.cbdinocluster) {
            cleanup = {
              cbdinoclusterCommand: initResult.cbdinocluster,
              ...(initResult.capellaKeyPool ? { capellaKeyPool: true } : {}),
              ...(capellaEndpoint !== undefined || initResult.capellaKeyPool ? { capellaCredentials: true } : {}),
            };
          }
          // Fail fast if init left the cloud (Capella) deployer disabled — otherwise
          // every situational test fatals later at `allocate --deployer cloud` with
          // "no deployers". See remoteCbdinoclusterCloudEnabled.
          if (!docker && !(await remoteCbdinoclusterCloudEnabled(execution, capellaEndpoint))) {
            throwFatalToCluster(
              `cbdinocluster init left the Capella (cloud) deployer disabled on the instance, so ` +
                `situational tests can't allocate clusters (they would fail later with "no deployers"). ` +
                `Check that the "${capellaEnvironment}" Capella settings were picked up by the init step above.`,
            );
          }
          // Local counterpart: this machine's own ~/.cbdinocluster is used as-is, so check
          // its Capella endpoint is actually reachable before `allocate --deployer cloud`
          // runs — otherwise the failure only surfaces after several retries, deep inside
          // the JVM test.
          if (execution.kind !== "remote" && !docker) {
            const localCheck = await checkLocalCapellaEndpointReachable();
            if (localCheck.checked && !localCheck.ok) {
              throwFatalToCluster(localCheck.message);
            }
          }
        }

        const allSessionsAndRuns = activeCycle.type === "functional"
          ? activeCycle.sessions.flatMap((session) => session.runs.map((run) => ({ session, run })))
          : activeCycle.runs.map((run) => ({ session: null, run }));
        const totalIterations = allSessionsAndRuns.length;

        // Iterate sessions (functional) or runs (situational). For functional groups,
        // each session owns its own performer: start it before the session's first run,
        // reuse it across all runs in that session, stop it after the last run.
        let sessionPerformer: RunningPerformer | undefined;
        let activeSessionIndex: number | undefined;
        for (const [cycleIterationIndex, { session, run: iteration }] of allSessionsAndRuns.entries()) {
          activeRunPath = iteration.path;
          const isLastIteration = cycleIterationIndex === totalIterations - 1;

          // Detect session boundary: when the session changes, stop the old performer.
          const currentSessionIndex = session ? iteration.path.sessionIndex : undefined;
          if (session && currentSessionIndex !== activeSessionIndex) {
            if (sessionPerformer) {
              await stopManagedPerformer(execution, sessionPerformer);
              sessionPerformer = undefined;
            }
            activeSessionIndex = currentSessionIndex;
          }

          if (shouldSkipCngRun(activeCycle, iteration)) {
            reportCngSkip(activeCycle, iteration);
            // A performer left running by an earlier run would otherwise only be
            // tracked for teardown by the group's last run.
            if (isLastIteration && sessionPerformer) {
              await stopManagedPerformer(execution, sessionPerformer);
              sessionPerformer = undefined;
            }
            globalIterationIndex++;
            continue;
          }

          announce(activeCycle, iteration, resolved.fitPerformerGerritRef, globalIterationIndex, totalGlobalIterations);
          try {
            const { output, performer } = await runIteration({
              execution,
              functionalClusterMode: activeCycle.type === "functional" ? activeCycle.clusterMode : undefined,
              fitPerformerGerritRef: resolved.fitPerformerGerritRef,
              run: iteration,
              recordResult,
              situationalRunId,
              purpose,
              functionalClusterVersion: clusterVersionLabel(activeCycle),
              resultsUpload,
              capellaEnvironment: activeCycle.capellaEnvironment,
              ...(isCapellaGroup(activeCycle) && clusterState?.couchbaseClusterUuid ? { capellaClusterUuid: clusterState.couchbaseClusterUuid } : {}),
              existingPerformer: sessionPerformer,
              instanceKind: activeCycle.instance.kind,
              externalServices: activeExternalServices,
            });
            artifacts.push(...output.artifacts);
            details.push(...output.details);
            if (performer) {
              sessionPerformer = performer;
              if (isLastIteration) {
                cyclePerformers.push(performer);
                if (performer.containerId) {
                  cyclePerformerStates.push({
                    containerId: performer.containerId,
                    port: iteration.performerPort,
                    sdk: iteration.sdk.value,
                    ...(iteration.performerVersion ? { version: iteration.performerVersion } : {}),
                  });
                }
              }
            }
          } catch (err) {
            // FatalToRun and FatalToSession both abandon just this run and let the
            // next run in the group proceed; they differ only in scope/severity.
            if (
              err instanceof ClassifiedFailure &&
              (err.classification === "FatalToRun" || err.classification === "FatalToSession")
            ) {
              if (stopOnFailure) {
                throw new ClassifiedFailure(`${err.message} (stopping — --stop-on-failure)`, "FatalToAll", {
                  explainedByTestResults: err.explainedByTestResults,
                });
              }
              const nextStep = isLastIteration
                ? "no more runs in this execution group"
                : "moving to the next run";
              fitCliError({ classification: err.classification }, `\n✗ ${err.message} (${nextStep})`);
              tracker.record(
                err.classification,
                err.message,
                failureContextFromPath(iteration.path, failureLabel(activeCycle, iteration)),
                { explainedByTestResults: err.explainedByTestResults },
              );
            } else {
              throw err;
            }
          }
          globalIterationIndex++;
        }
      } catch (err) {
        if (err instanceof ClassifiedFailure && err.classification === "FatalToCluster") {
          if (stopOnFailure) {
            throw new ClassifiedFailure(`${err.message} (stopping — --stop-on-failure)`, "FatalToAll");
          }
          fitCliError({ classification: "FatalToCluster" }, `\n✗ ${err.message}`);
          tracker.record("FatalToCluster", err.message, failureContextFromPath(group.path, failureLabel(activeCycle)));
          globalIterationIndex += countGroupIterations(activeCycle);

          // Promote this cycle as the active set so that stopping here lets
          // teardownRun offer to leave its instance/cluster/performers up.
          activeClusterState = clusterState;
          activeCleanup = cleanup;
          activePerformers = cyclePerformers;
          activePerformerStates = cyclePerformerStates;

          const nextGroup = nextRunnableGroup(cycleIndex);
          if (nextGroup === undefined) {
            // Not `break`, so any skipped groups that follow are still reported.
            continue;
          }

          // Does the next group share this box (same definition instance)? If so we
          // keep the box up and clean only this group's cluster/performers.
          const nextGroupSharesBox = nextGroup.path.instanceIndex === group.path.instanceIndex;
          // Don't prompt here even in --interactive mode: prompts mid-run interrupt
          // an otherwise hands-off run every time a cluster fails (e.g. broken shared
          // infra), and the only prompt a user wants mid-run is the final leave-up
          // decision. Always continue, matching the old default answer.
          console.log(
            `\n→ Continuing to the next execution group (${nextGroupSharesBox ? "this group's cluster and performers are cleaned up first; the shared instance is kept" : "this instance and its resources are cleaned up first"}).`,
          );

          if (nextGroupSharesBox) {
            // The next group reuses this box: clean just this group's cluster and
            // performers, leaving the instance up for it.
            await disposeGroupClusterAndPerformers(execution, clusterState, cyclePerformers, cbcollect, cleanup);
            activeClusterState = undefined;
            activeCleanup = undefined;
            activePerformers = [];
            activePerformerStates = [];
          } else {
            // The next group stands up its own box: tear this whole box down.
            const disposed = await disposeCycleResources(execution, cycleTeardown, clusterState, cyclePerformers, activeExternalServices, purpose, cbcollect, cleanup);
            artifacts.push(...disposed.artifacts);
            details.push(...disposed.details);
            activeExecution = undefined;
            activeExternalServices = [];
            activeTeardown = { kind: "local" };
            currentBoxInstanceIndex = undefined;
            activeClusterState = undefined;
            activeCleanup = undefined;
            activePerformers = [];
            activePerformerStates = [];
          }
          clearLogContext();
          continue;
        }
        throw err;
      }

      const nextGroup = nextRunnableGroup(cycleIndex);
      const isLastCycle = nextGroup === undefined;
      // The last group sharing this box (the next group, if any, runs on a fresh box).
      const isLastGroupOnBox = isLastCycle || nextGroup.path.instanceIndex !== group.path.instanceIndex;
      if (isLastCycle) {
        // Leave the box and this last group's cluster/performers as the active set so
        // the outer teardown can offer to leave everything up for debugging.
        activeClusterState = clusterState;
        activeCleanup = cleanup;
        activePerformers = cyclePerformers;
        activePerformerStates = cyclePerformerStates;
      } else if (isLastGroupOnBox) {
        // Last group on this box, but more groups follow on a fresh box: tear the
        // whole box down — its cluster, performers, external services and the
        // instance itself.
        const disposed = await disposeCycleResources(execution, cycleTeardown, clusterState, cyclePerformers, activeExternalServices, purpose, cbcollect, cleanup);
        artifacts.push(...disposed.artifacts);
        details.push(...disposed.details);
        activeExecution = undefined;
        activeExternalServices = [];
        activeTeardown = { kind: "local" };
        currentBoxInstanceIndex = undefined;
        activeClusterState = undefined;
        activeCleanup = undefined;
        activePerformers = [];
        activePerformerStates = [];
      } else {
        // More groups share this box: clean up just this group's cluster and
        // performers, keeping the box up for the next group.
        await disposeGroupClusterAndPerformers(execution, clusterState, cyclePerformers, cbcollect, cleanup);
        activeClusterState = undefined;
        activeCleanup = undefined;
        activePerformers = [];
        activePerformerStates = [];
      }
    }
    } catch (err) {
      if (err instanceof ClassifiedFailure && err.classification === "FatalToAll") {
        fitCliError({ classification: "FatalToAll" }, `\n✗ ${err.message} (aborting run)`);
        tracker.record(
          "FatalToAll",
          err.message,
          activeRunPath ? failureContextFromPath(activeRunPath) : { instanceIndex: 0 },
          { explainedByTestResults: err.explainedByTestResults },
        );
      } else {
        throw err;
      }
    }

  } finally {
    // Stop before teardown: teardown does its own AWS work through the refreshing provider,
    // and a tick firing mid-teardown would only add noise.
    await stopCredsRefresher();
    if (credsRefreshFailures > 0) {
      // Surface this loudly. A stale-credentials run fails much later and much less
      // legibly — as `RequestExpired` inside cbdinocluster, typically in
      // `private-endpoints setup-link` — so without this the real cause is easy to miss.
      // Counts every failure over the run, so a later attempt may well have succeeded — hence
      // "during this run" rather than a claim about the credentials' state right now.
      const message =
        `${credsRefreshFailures} attempt(s) to refresh AWS credentials on the test instance ` +
        `failed during this run. Any 'RequestExpired' errors from cbdinocluster are caused by ` +
        `this, not by the SDK under test. ` +
        `Most recent failure: ${credsRefreshLastError ?? "unknown"}`;
      details.push({ label: "AWS credential refresh", value: message, callToAction: true });
      tracker.record("NonFatal", message, activeRunPath ? failureContextFromPath(activeRunPath) : { instanceIndex: 0 });
    }
    const { leftUp, output: teardownOutput } = await teardownRun({
      ...(activeExecution ? { execution: activeExecution } : {}),
      teardown: activeTeardown,
      ...(activeClusterState ? { clusterState: activeClusterState } : {}),
      ...(activeCleanup ? { cleanup: activeCleanup } : {}),
      purpose,
      performers: activePerformers,
      performerStates: activePerformerStates,
      externalServices: activeExternalServices,
      results: runResults,
      cbcollect,
      ...(promptScope ? { promptScope } : {}),
    });
    artifacts.push(...teardownOutput.artifacts);
    details.push(...teardownOutput.details);
    if (leftUp) {
      details.push(...instanceDetails);
    }
  }
  // Best-effort Slack summary. Never throws (see the hard rule in post-run-summary.ts)
  // so it can't affect the run's outcome or exit code. Building the rows only needs
  // somewhere for them to go — either a thread to post to now, or a deferSlackTo sink
  // to collect them for a caller to post later — not necessarily both.
  if (slackThread || deferSlackTo) {
    const slackResults = buildSlackRunResults(runResults);
    if (deferSlackTo) {
      // Part of a preset group (or a CI matrix job writing to a result file): let the
      // caller post one combined message instead.
      deferSlackTo.push(...slackResults);
    } else if (slackThread) {
      await postSlackRunResults({
        slackThread,
        title: definition.description || basename(definitionPath),
        results: slackResults,
        passed: tracker.worst === undefined && runResults.every((r) => r.ok),
      });
    }
  }
  return finalizeRunFromDefinition(artifacts, details, runDir, tracker.worst, tracker.failureCount);
}

if (isMain(import.meta.url)) {
  runCli(async () => {
    const { cbcollect, positionals: rest } = extractCbcollectFlag(process.argv.slice(2));
    const [definitionPath, ...extra] = rest;
    if (!definitionPath || extra.length > 0) {
      console.error(
        `Primary usage: ${runScriptPrefix("run")} definition <file.yaml> [--cbcollect]\n` +
          "Direct:        tsx src/fit/functional/run-from-definition/run-from-definition.ts <file.yaml>",
      );
      process.exit(2);
    }
    return runFromDefinition(definitionPath, {
      ...(cbcollect ? { cbcollect } : {}),
    });
  });
}
