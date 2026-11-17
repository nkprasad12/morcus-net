import { isCrawler } from "@/web/telemetry/crawlers";
import type { ApiCallData } from "@/web/telemetry/telemetry";

export interface TrafficWindowCounters {
  humanRequests: number;
  humanLatencyMs: number;
  botRequests: number;
  botLatencyMs: number;
  botHeavyRequests: number;
  botHeavyLatencyMs: number;
}

export function emptyTrafficCounters(): TrafficWindowCounters {
  return {
    humanRequests: 0,
    humanLatencyMs: 0,
    botRequests: 0,
    botLatencyMs: 0,
    botHeavyRequests: 0,
    botHeavyLatencyMs: 0,
  };
}

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}

/**
 * Whether `data` represents an expensive or external-service-calling route
 * (`POST /macronizer`, `POST /macronizer/apply`, `POST /api/report`, or an
 * `/externalReader` URL scrape).
 */
export function isHeavyRequest(data: Readonly<ApiCallData>): boolean {
  return (
    data.name === "POST /macronizer" ||
    data.name === "POST /macronizer/apply" ||
    data.name === "POST /api/report" ||
    (data.name === "/externalReader" && data.params?.url !== undefined)
  );
}

/**
 * Accumulates per-health-window traffic counters and supports rolling back an
 * unreported window when a health write fails.
 */
export class TrafficCounterAccumulator {
  private window: TrafficWindowCounters = emptyTrafficCounters();

  /**
   * Records `data` into the current window. Returns `true` if the caller
   * represents a human request (and should log an `ApiCalls` row), or `false`
   * for bots/crawlers.
   */
  record(data: Readonly<ApiCallData>): boolean {
    if (isCrawler(data.userAgent)) {
      this.window.botRequests += 1;
      this.window.botLatencyMs += data.latencyMs;
      if (isHeavyRequest(data)) {
        this.window.botHeavyRequests += 1;
        this.window.botHeavyLatencyMs += data.latencyMs;
      }
      return false;
    }
    this.window.humanRequests += 1;
    this.window.humanLatencyMs += data.latencyMs;
    return true;
  }

  /**
   * Returns a rounded snapshot of the current window and resets the active
   * counters so concurrent requests during an async write land in the next
   * window. Pass `raw` to {@link restore} if the write fails.
   */
  takeWindow(): {
    snapshot: TrafficWindowCounters;
    raw: TrafficWindowCounters;
  } {
    const raw = this.window;
    this.window = emptyTrafficCounters();
    const snapshot: TrafficWindowCounters = {
      humanRequests: raw.humanRequests,
      humanLatencyMs: roundMs(raw.humanLatencyMs),
      botRequests: raw.botRequests,
      botLatencyMs: roundMs(raw.botLatencyMs),
      botHeavyRequests: raw.botHeavyRequests,
      botHeavyLatencyMs: roundMs(raw.botHeavyLatencyMs),
    };
    return { snapshot, raw };
  }

  /** Carries an unreported window back into the current active counters. */
  restore(raw: Readonly<TrafficWindowCounters>): void {
    this.window.humanRequests += raw.humanRequests;
    this.window.humanLatencyMs += raw.humanLatencyMs;
    this.window.botRequests += raw.botRequests;
    this.window.botLatencyMs += raw.botLatencyMs;
    this.window.botHeavyRequests += raw.botHeavyRequests;
    this.window.botHeavyLatencyMs += raw.botHeavyLatencyMs;
  }
}
