/**
 * CNG (Cloud Native Gateway) as a plain Docker container, beside a docker-deployed
 * cbdinocluster cluster. No Kubernetes, operator or shared ROSA cluster: each run
 * gets its own gateway, started after allocate and removed at teardown.
 *
 * It is a lighter alternative to the CAO/ROSA setup in cng-openshift.ts, meant for
 * functional testing, where emulating a real deployment matters less. Discussed in
 * https://couchbase.slack.com/archives/C04DB7P157T/p1796298847076219
 *
 * Address: the gateway gets a fixed IP on the cluster's Docker network, picked
 * before it starts so its certificate can name it. Both the performer (which joins
 * that network) and the test-driver's FIT proxy (on the host, which can route to it
 * but can't resolve Docker's container names) connect by that IP.
 *
 * TLS: fit-cli makes a throwaway CA per gateway and signs the gateway's certificate
 * with it, for that IP. The performer is handed the CA, so it can verify TLS rather
 * than running insecure (which some SDKs, e.g. Ruby, can't do).
 *
 * Run on its own:
 *   # Print the start script for a cluster:
 *   bun src/cluster/cluster-create/cng-container.ts start-script <cluster-id> <first-node-ip>
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { isMain, runCli } from "../../util/non-fit/cli.js";
import { fitCliWarn } from "../../util/non-fit/fit-cli-log.js";
import { posixQuote } from "../../util/non-fit/remote-target.js";
import type { ClusterCommandExecutor } from "./allocate-cluster.js";

/** The gateway's gRPC (couchbase2) port. */
export const CNG_CONTAINER_DATA_PORT = 18098;

/** How long to wait for the gateway to accept a verified TLS connection. */
const CNG_READY_TIMEOUT_SECONDS = 120;

/** The `cngContainer` block of a definition's cbdinocluster cluster. */
export interface CngContainerSetup {
  /** Gateway version, as in the cao block's `gateway-version` (e.g. "1.2.1-123"). Defaults to `defaults.cngVersion`. */
  version?: string;
  /** Gateway log level. Defaults to `defaults.cngGatewayLogLevel`. */
  logLevel?: string;
}

/** A gateway container fit-cli started, as teardown needs it. */
export interface StartedCngContainer {
  name: string;
  /** Local path the container's logs are saved to at teardown. */
  logFile: string;
}

/** The container name for a cluster's gateway. */
export function cngContainerName(clusterId: string): string {
  return `fit-cng-${clusterId}`;
}

/**
 * The gateway image for a version, mirroring cbdinocluster's GetGatewayImage (non-RHCC):
 * `@<image>` is used as-is, a build like "1.2.1-123" comes from GHCR cb-vanilla, and a
 * plain release like "1.2.1" from Docker Hub. Pure logic.
 */
export function cngContainerImage(version: string): string {
  if (version.startsWith("@")) {
    return version.slice(1);
  }
  return /-\d+$/.test(version)
    ? `ghcr.io/cb-vanilla/cloud-native-gateway:${version}`
    : `couchbase/cloud-native-gateway:${version}`;
}

/** Where on the execution host the gateway's certificates live. Shell-expanded. */
function certDirExpr(name: string): string {
  return `"$HOME/.fit-cli-cng/"${posixQuote(name)}`;
}

export interface CngContainerStartOptions {
  name: string;
  image: string;
  /** First cluster node's address, which the gateway bootstraps from. */
  cbHost: string;
  username: string;
  password: string;
  logLevel: string;
}

/**
 * Shell script that (re)starts the gateway container: picks a free IP on the Docker
 * network the cluster node is on, makes a CA and a certificate for that IP, starts
 * the container at it, then waits for a TLS handshake verified against the CA. The
 * IP is written to `$dir/ip`. Removes any previous container of the same name
 * first, so re-runs against a reused cluster don't collide. Pure logic.
 *
 * The IP is the highest free one from .250 down in the node's /24. Docker hands
 * out addresses from the bottom of the subnet, so these stay clear of the nodes.
 *
 * The image is `FROM scratch` and runs as a non-root user, so the mounted files
 * must be world-readable. They're a throwaway CA and key for a test box.
 */
export function cngContainerStartScript(opts: CngContainerStartOptions): string {
  const name = posixQuote(opts.name);
  const dir = certDirExpr(opts.name);
  return [
    "set -e",
    `name=${name}`,
    `dir=${dir}`,
    `cbhost=${posixQuote(opts.cbHost)}`,
    'docker rm -f "$name" >/dev/null 2>&1 || true',
    'rm -rf "$dir" && mkdir -p "$dir"',
    // Find the Docker network the cluster node is on, so the gateway (and later the performer) can reach it.
    "network=$(docker ps -q | xargs -r docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{$v.IPAddress}}{{\"\\n\"}}{{end}}' | awk -v ip=\"$cbhost\" '$2 == ip { print $1; exit }')",
    'if [ -z "$network" ]; then echo "✗ No running container has address $cbhost, so the gateway has no network to join" >&2; exit 1; fi',
    "prefixlen=$(docker network inspect -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' \"$network\" | tr ' ' '\\n' | grep -m1 '\\.' | cut -d/ -f2)",
    'if [ -z "$prefixlen" ] || [ "$prefixlen" -gt 24 ]; then echo "✗ Docker network $network has no IPv4 subnet of /24 or larger to place the gateway in" >&2; exit 1; fi',
    "used=\" $(docker network inspect -f '{{range .Containers}}{{.IPv4Address}} {{end}}' \"$network\" | sed 's#/[0-9]*##g') \"",
    'ip=""',
    'for last in $(seq 250 -1 200); do',
    '  candidate="${cbhost%.*}.$last"',
    '  case "$used" in *" $candidate "*) ;; *) ip=$candidate; break ;; esac',
    "done",
    'if [ -z "$ip" ]; then echo "✗ No free address for the gateway on Docker network $network" >&2; exit 1; fi',
    'echo "$ip" > "$dir/ip"',
    // A throwaway CA, and a server certificate for the gateway's IP (and name) signed by it.
    'openssl req -x509 -newkey rsa:2048 -nodes -days 7 -subj "/CN=fit-cli CNG test CA" ' +
      '-addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" ' +
      '-keyout "$dir/ca.key" -out "$dir/ca.crt" 2>/dev/null',
    'openssl req -newkey rsa:2048 -nodes -subj "/CN=$name" -keyout "$dir/tls.key" -out "$dir/tls.csr" 2>/dev/null',
    'printf "subjectAltName=IP:%s,DNS:%s\\nbasicConstraints=CA:FALSE\\nkeyUsage=critical,digitalSignature,keyEncipherment\\nextendedKeyUsage=serverAuth\\n" "$ip" "$name" > "$dir/ext.cnf"',
    'openssl x509 -req -in "$dir/tls.csr" -CA "$dir/ca.crt" -CAkey "$dir/ca.key" -CAcreateserial -days 7 ' +
      '-extfile "$dir/ext.cnf" -out "$dir/tls.crt" 2>/dev/null',
    'chmod 755 "$dir" && chmod 644 "$dir"/*',
    'echo "→ Starting CNG container $name at $ip on Docker network $network, bootstrapping from $cbhost"',
    [
      'docker run --detach --name "$name" --network "$network" --ip "$ip" -v "$dir:/certs:ro"',
      posixQuote(opts.image),
      '--cb-host "$cbhost"',
      `--cb-user ${posixQuote(opts.username)}`,
      `--cb-pass ${posixQuote(opts.password)}`,
      "--cert /certs/tls.crt --key /certs/tls.key",
      `--data-port ${CNG_CONTAINER_DATA_PORT}`,
      `--log-level ${posixQuote(opts.logLevel)}`,
      "--daemon",
    ].join(" "),
    `deadline=$(($(date +%s) + ${CNG_READY_TIMEOUT_SECONDS}))`,
    "while true; do",
    // -alpn h2: gRPC servers reject TLS handshakes that don't offer it.
    `  if openssl s_client -connect "$ip:${CNG_CONTAINER_DATA_PORT}" -alpn h2 -CAfile "$dir/ca.crt" -verify_ip "$ip" -verify_return_error </dev/null >/dev/null 2>&1; then`,
    '    echo "  ✓ CNG is serving TLS on $ip, verified against its CA"; exit 0',
    "  fi",
    '  if [ "$(docker inspect -f "{{.State.Running}}" "$name" 2>/dev/null)" != "true" ]; then',
    '    echo "  ✗ The CNG container exited. Its logs:" >&2; docker logs --tail 100 "$name" >&2 || true; exit 1',
    "  fi",
    '  if [ $(date +%s) -ge $deadline ]; then',
    '    echo "  ✗ Timed out waiting for CNG to serve TLS. Its logs:" >&2; docker logs --tail 100 "$name" >&2 || true; exit 1',
    "  fi",
    '  echo "  CNG is not serving yet (fit-cli is waiting, not hung)"',
    "  sleep 3",
    "done",
  ].join("\n");
}

/**
 * Pull the gateway image, start it, and wait until it serves TLS. Resolves with the
 * CA the performer must trust, or throws (after explaining) if the gateway never
 * came up.
 */
export async function startCngContainer(
  execution: ClusterCommandExecutor,
  opts: CngContainerStartOptions,
): Promise<{ caCert: string; performerConnectionString: string }> {
  console.log(`→ setup-cluster: pulling the CNG image ${opts.image}…`);
  await execution.run("docker", ["pull", opts.image]);
  await execution.run("sh", ["-lc", cngContainerStartScript(opts)], undefined, { display: `start CNG container ${opts.name}` });
  const dir = certDirExpr(opts.name);
  const caCert = (await execution.capture("sh", ["-lc", `cat ${dir}/ca.crt`], undefined, { quiet: true })).trim();
  const ip = (await execution.capture("sh", ["-lc", `cat ${dir}/ip`], undefined, { quiet: true })).trim();
  if (!caCert.includes("BEGIN CERTIFICATE") || !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
    throw new Error(`couldn't read the CA certificate or address of ${opts.name}`);
  }
  return { caCert, performerConnectionString: `couchbase2://${ip}:${CNG_CONTAINER_DATA_PORT}` };
}

/**
 * Save the gateway container's logs to `container.logFile`, then remove it and its
 * certificates. Best effort: never throws, so it can't block the rest of teardown.
 */
export async function disposeCngContainer(execution: ClusterCommandExecutor, container: StartedCngContainer): Promise<void> {
  const name = posixQuote(container.name);
  const targetLog = execution.targetFilePath(container.logFile);
  try {
    await execution.runHiddenUntilFailure("sh", [
      "-lc",
      `mkdir -p ${posixQuote(dirname(targetLog))} && docker logs ${name} > ${posixQuote(targetLog)} 2>&1`,
    ]);
    mkdirSync(dirname(container.logFile), { recursive: true, mode: 0o700 });
    await execution.collectFile(targetLog, container.logFile);
    console.log(`✓ Saved the CNG container's logs to ${container.logFile}`);
  } catch (err) {
    fitCliWarn(`⚠ Couldn't save the logs of CNG container ${container.name}: ${(err as Error).message}`);
  }
  try {
    await execution.runHiddenUntilFailure("sh", ["-lc", `docker rm -f ${name} >/dev/null && rm -rf ${certDirExpr(container.name)}`]);
    console.log(`✓ Removed CNG container ${container.name}`);
  } catch (err) {
    fitCliWarn(`⚠ Couldn't remove CNG container ${container.name}: ${(err as Error).message}`);
  }
}

if (isMain(import.meta.url)) {
  runCli(() => {
    const [command, clusterId = "0123abcd", cbHost = "172.18.0.2"] = process.argv.slice(2);
    if (command !== "start-script") {
      throw new Error("usage: cng-container.ts start-script <cluster-id> <first-node-ip>");
    }
    const name = cngContainerName(clusterId);
    console.log(
      cngContainerStartScript({
        name,
        image: cngContainerImage("1.2.1-123"),
        cbHost,
        username: "Administrator",
        password: "password",
        logLevel: "debug",
      }),
    );
    return Promise.resolve();
  });
}
