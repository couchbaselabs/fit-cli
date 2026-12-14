/**
 * Deciding what a stalled `run` stream means: a workload that finished but whose stream end
 * never arrived, or one that stopped partway.
 *
 * A run's result stream is read until the performer ends it. If that end is lost — a performer
 * that never sends its final status, or a connection that silently stops delivering — the
 * reader waits until TCP keepalive notices, about 2 hours later, and then fails with an
 * unhelpful socket error. The engine instead watches for results to stop arriving, and uses
 * these to decide whether what it has is a complete run.
 */
import { resolveInt, type PerfMergedSettings, type PerfOperation } from "./build-perf-request.js";

/** How long a run's stream may go without delivering a result before it is treated as stalled. */
export const STREAM_STALL_TIMEOUT_MS = 120_000;

/**
 * How close to the workload's full duration the last result must have arrived for a stalled
 * stream to still count as a finished run. The last result normally lands within a second
 * of the end; this allows for the watchdog's sampling and clock granularity.
 */
export const FINISHED_TOLERANCE_MS = 5_000;

/**
 * How long the workload is meant to run, in seconds, or undefined when it isn't purely time
 * bounded (a count bound, or no bound at all), in which case there is no point at which it is
 * known to be finished.
 *
 * Every operation runs in parallel, so this is the longest of them. A transaction's bound is
 * the one on the transaction, as that is what the request carries.
 */
export function expectedWorkloadSecs(settings: PerfMergedSettings, operations: readonly PerfOperation[]): number | undefined {
  let longest: number | undefined;
  for (const op of operations) {
    const bounds = op.transaction !== undefined ? op.transaction.bounds : op.bounds;
    if (bounds?.forSeconds === undefined || bounds.count !== undefined) {
      return undefined;
    }
    longest = Math.max(longest ?? 0, resolveInt(settings, bounds.forSeconds));
  }
  return longest;
}

export interface StallVerdict {
  finished: boolean;
  message: string;
}

/**
 * Whether a stream that stalled still delivered a whole run.
 *
 * Judged by when the last result arrived, not by when the stall was noticed: a stream that
 * stopped 60s into a 120s workload has been running for 180s by the time the timeout fires,
 * but it is still missing half its results.
 */
export function judgeStalledStream(input: {
  expectedSecs: number | undefined;
  /** When the stream was opened. */
  startMs: number;
  /** When a result was last seen arriving. */
  lastResultMs: number;
  stallTimeoutMs: number;
}): StallVerdict {
  const stalledSecs = Math.round(input.stallTimeoutMs / 1000);
  const lastAfterSecs = Math.round((input.lastResultMs - input.startMs) / 1000);
  const what = `The performer sent no results for ${stalledSecs}s and never ended the stream`;
  if (input.expectedSecs === undefined) {
    return {
      finished: false,
      message: `${what}. The workload isn't bounded by time alone, so there's no telling whether it finished; failing the run.`,
    };
  }
  if (input.lastResultMs - input.startMs >= input.expectedSecs * 1000 - FINISHED_TOLERANCE_MS) {
    return {
      finished: true,
      message:
        `${what}, but the last result arrived ${lastAfterSecs}s in, at the end of the ${input.expectedSecs}s workload. ` +
        `Treating the run as finished; any results the performer still had queued are lost.`,
    };
  }
  return {
    finished: false,
    message: `${what}. Results stopped ${lastAfterSecs}s into a ${input.expectedSecs}s workload, so the run is incomplete.`,
  };
}
