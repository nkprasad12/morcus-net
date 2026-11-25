export interface TelemetryEvent {
  /** The time since epoch, in milliseconds, that this event occurred. */
  readonly timestamp: number;
  /** The source of this event, e.g. local testing, staging, prod, etc... */
  readonly source: string;
  /** The commit ID this server was built from, when available. */
  readonly build?: string;
}

export interface ApiParam {
  [key: string]: string;
}

export interface ApiCallData {
  /** The API that was called. */
  name: string;
  /** The parameters that this API was called with. */
  params?: ApiParam;
  /** The status code of the API request. */
  status: number;
  /** The response latency in milliseconds. */
  latencyMs: number;
  /** The string length of the serialized input. */
  inputLength?: number;
  /** The string length of the serialized output. */
  outputLength?: number;
  /** Any extra data to log. */
  extras?: { [key: string]: unknown };
  /** The UserAgent that triggered the request initially. */
  userAgent?: string;
}

export interface ApiCallEvent extends TelemetryEvent, ApiCallData {}

/** Process memory metrics in MiB (as returned by `getFormattedMemoryUsage`). */
export type MemoryUsageMib = NodeJS.MemoryUsage;

export interface TelemetryWriteOptions {
  readonly timestamp?: number;
}

export interface TelemetryLogger {
  readonly teardown: () => Promise<void>;
  readonly logApiCall: (
    data: ApiCallData,
    options?: TelemetryWriteOptions
  ) => Promise<void>;
  /** Logs process memory metrics in MiB (via `getFormattedMemoryUsage`). */
  readonly logServerHealth: (
    data: MemoryUsageMib,
    options?: TelemetryWriteOptions
  ) => Promise<void>;
}

export namespace TelemetryLogger {
  export const ConsoleLogger: TelemetryLogger = {
    teardown: async () => {},
    logApiCall: async (d) => console.debug(d),
    logServerHealth: async (d) => console.debug(d),
  };

  export const NoOp: TelemetryLogger = {
    teardown: async () => {},
    logApiCall: async () => {},
    logServerHealth: async () => {},
  };
}
