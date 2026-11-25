import { MongoClient, MongoClientOptions, ServerApiVersion } from "mongodb";
import {
  ApiCallData,
  TelemetryEvent,
  TelemetryLogger,
  TelemetryWriteOptions,
} from "@/web/telemetry/telemetry";
import {
  isHeavyRequest,
  TrafficCounterAccumulator,
} from "@/web/telemetry/traffic_counters";
import { PROCESS_BOOT_ID } from "@/web/telemetry/boot_id";
import { getCommitId } from "@/common/commit_id";
import { assert, checkPresent } from "@/common/assert";

export { isHeavyRequest };

const API_CALL_COLLECTION = "ApiCalls";
const SERVER_HEALTH_COLLECTION = "ServerHealth";
const ERROR_LOG_INTERVAL_MS = 60_000;

const CLIENT_OPTIONS: MongoClientOptions = {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
};

export class MongoLogger implements TelemetryLogger {
  static async create(
    uri: string = checkPresent(process.env.MONGODB_URI, "No MongoDB URI set."),
    source: string = checkPresent(process.env.DB_SOURCE, "No source id set."),
    bootId: string = PROCESS_BOOT_ID
  ): Promise<MongoLogger> {
    // The constructor parses (and rejects a malformed) URI synchronously; the
    // driver connects lazily on the first insert and retries server selection
    // itself. Connecting eagerly here would turn a transient outage during
    // startup into a server lifetime with no telemetry.
    const client = new MongoClient(uri, CLIENT_OPTIONS);
    const logger = new MongoLogger(client, source, bootId);
    logger.initialized = true;
    console.log("Initialized MongoLogger");
    return logger;
  }

  private initialized: boolean = false;
  private lastErrorLogTime: number = 0;
  private suppressedErrorCount: number = 0;
  private readonly traffic = new TrafficCounterAccumulator();

  private constructor(
    private readonly client: Readonly<MongoClient>,
    private readonly source: string,
    private readonly bootId: string
  ) {}

  async teardown(): Promise<void> {
    try {
      await this.client.close();
      console.log("Closed MongoLogger");
    } finally {
      this.initialized = false;
    }
  }

  async logApiCall(
    data: Readonly<ApiCallData>,
    options?: TelemetryWriteOptions
  ): Promise<void> {
    assert(this.initialized, "MongoLogger was not initialized.");
    if (!this.traffic.record(data)) {
      return;
    }
    await this.log(data, API_CALL_COLLECTION, options?.timestamp);
  }

  async logServerHealth(
    data: NodeJS.MemoryUsage,
    options?: TelemetryWriteOptions
  ): Promise<void> {
    assert(this.initialized, "MongoLogger was not initialized.");
    const { snapshot, raw } = this.traffic.takeWindow();
    const written = await this.log(
      { ...data, ...snapshot, bootId: this.bootId },
      SERVER_HEALTH_COLLECTION,
      options?.timestamp
    );
    if (!written) {
      // Carry the unreported window into the next one rather than losing it.
      this.traffic.restore(raw);
    }
  }

  /** Returns whether the insert succeeded; failures are logged, never thrown. */
  private async log(
    data: object,
    collectionName: string,
    timestampOverride?: number
  ): Promise<boolean> {
    const build = getCommitId();
    const event: TelemetryEvent = {
      ...data,
      timestamp: timestampOverride ?? Date.now(),
      source: this.source,
      ...(build !== undefined ? { build } : {}),
    };

    try {
      const collection = this.client.db().collection(collectionName);
      await collection.insertOne(event);
      return true;
    } catch (err) {
      const now = Date.now();
      if (
        this.lastErrorLogTime === 0 ||
        now - this.lastErrorLogTime >= ERROR_LOG_INTERVAL_MS
      ) {
        const suppressed =
          this.suppressedErrorCount > 0
            ? ` (${this.suppressedErrorCount} similar errors suppressed)`
            : "";
        console.error(
          `[MongoLogger] Failed to write to ${collectionName}${suppressed}:`,
          err
        );
        this.lastErrorLogTime = now;
        this.suppressedErrorCount = 0;
      } else {
        this.suppressedErrorCount++;
      }
      return false;
    }
  }
}
