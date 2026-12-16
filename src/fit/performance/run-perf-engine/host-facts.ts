/**
 * Step: the facts about the machine a perf run measured on, recorded as `run.json5` debug items.
 *
 * Most FIT/PERF run-to-run variance is per box, not per run: an analysis of the Nov-Dec 2026
 * nightlies found ~85% of it shared by every workload on the same EC2 instance. And one instance
 * type is not one machine: a c5.4xlarge lands on Skylake 8124M (two steppings) or Cascade Lake
 * 8275CL. Recording what each run actually got lets the results be split by hardware.
 *
 * Debug items are not part of a datapoint's identity (see perf-identity.ts), so this never
 * starts a new baseline. Best-effort throughout: a fact that can't be read is just left out.
 *
 * Run on its own, to see what this machine would record:
 *   bun src/fit/performance/run-perf-engine/host-facts.ts
 */
import { existsSync, readFileSync } from "node:fs";
import { isMain, runCli } from "../../../util/non-fit/cli.js";
import type { DebugLink } from "../../../cluster/cluster-create/capella-debug-links.js";

export const HOST_CPU_MODEL_LABEL = "Host CPU model";
export const HOST_CPU_MICROCODE_LABEL = "Host CPU microcode";
export const HOST_INSTANCE_ID_LABEL = "Host instance id";
export const HOST_INSTANCE_TYPE_LABEL = "Host instance type";

export interface CpuInfo {
  model?: string;
  stepping?: string;
  microcode?: string;
}

/** The first processor's model, stepping and microcode from /proc/cpuinfo text. */
export function parseCpuInfo(text: string): CpuInfo {
  const firstProcessor = text.split(/\n\s*\n/)[0] ?? "";
  const field = (name: string): string | undefined => {
    const match = new RegExp(`^${name}\\s*:\\s*(.+)$`, "m").exec(firstProcessor);
    const value = match?.[1].trim();
    return value ? value : undefined;
  };
  return { model: field("model name"), stepping: field("stepping"), microcode: field("microcode") };
}

export interface Ec2Identity {
  instanceId?: string;
  instanceType?: string;
}

/** The debug items for what was read. Stepping goes with the model: 8124M comes in two. */
export function hostDebugItems(cpu: CpuInfo, ec2: Ec2Identity): DebugLink[] {
  const items: DebugLink[] = [];
  if (cpu.model) {
    items.push({ label: HOST_CPU_MODEL_LABEL, description: cpu.stepping ? `${cpu.model} (stepping ${cpu.stepping})` : cpu.model });
  }
  if (cpu.microcode) items.push({ label: HOST_CPU_MICROCODE_LABEL, description: cpu.microcode });
  if (ec2.instanceId) items.push({ label: HOST_INSTANCE_ID_LABEL, description: ec2.instanceId });
  if (ec2.instanceType) items.push({ label: HOST_INSTANCE_TYPE_LABEL, description: ec2.instanceType });
  return items;
}

const IMDS = "http://169.254.169.254/latest";
const IMDS_TIMEOUT_MS = 1000;

/** The EC2 instance id and type from IMDSv2, or nothing when not on EC2. */
async function readEc2Identity(): Promise<Ec2Identity> {
  try {
    const signal = AbortSignal.timeout(IMDS_TIMEOUT_MS);
    const tokenResponse = await fetch(`${IMDS}/api/token`, {
      method: "PUT",
      headers: { "X-aws-ec2-metadata-token-ttl-seconds": "60" },
      signal,
    });
    if (!tokenResponse.ok) return {};
    const token = await tokenResponse.text();
    const get = async (path: string): Promise<string | undefined> => {
      const response = await fetch(`${IMDS}/meta-data/${path}`, { headers: { "X-aws-ec2-metadata-token": token }, signal });
      return response.ok ? (await response.text()).trim() || undefined : undefined;
    };
    return { instanceId: await get("instance-id"), instanceType: await get("instance-type") };
  } catch {
    return {};
  }
}

/** This machine's host debug items. Never throws. */
export async function readHostDebugItems(): Promise<DebugLink[]> {
  let cpu: CpuInfo = {};
  try {
    if (existsSync("/proc/cpuinfo")) cpu = parseCpuInfo(readFileSync("/proc/cpuinfo", "utf8"));
  } catch {
    // Left out: see the file comment.
  }
  return hostDebugItems(cpu, await readEc2Identity());
}

if (isMain(import.meta.url)) {
  runCli(async () => {
    if (process.argv.includes("--help") || process.argv.includes("-h")) {
      console.log("Print the host facts (CPU model, microcode, EC2 instance) a perf run on this machine records.\n\nUsage: bun src/fit/performance/run-perf-engine/host-facts.ts");
      process.exit(0);
    }
    const items = await readHostDebugItems();
    return { artifacts: [], details: items.map((item) => ({ label: item.label, value: item.description ?? "" })) };
  });
}
