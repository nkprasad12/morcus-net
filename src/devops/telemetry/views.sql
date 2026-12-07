-- Shared DuckDB views over the local Parquet telemetry cache.
-- Expects DuckDB session variables `api_calls_glob` and `server_health_glob`
-- to be set (see `telemetry_duckdb.py`).

CREATE OR REPLACE TEMP VIEW api_calls AS
SELECT
  timestamp,
  to_timestamp(timestamp / 1000.0) AS ts,
  CAST(dt AS DATE) AS dt,
  source,
  build,
  name,
  status,
  latencyMs AS latency_ms,
  inputLength AS input_length,
  outputLength AS output_length,
  userAgent AS user_agent,
  params,
  extras,
  extras->>'$.ui' AS ui,
  extras->>'$.mode' AS mode,
  TRY_CAST(extras->>'$.embedded' AS BOOLEAN) AS embedded,
  COALESCE(TRY_CAST(extras->>'$.aborted' AS BOOLEAN), false) AS aborted,
  COALESCE(
    TRY_CAST(extras->>'$.paramsTruncated' AS BOOLEAN),
    false
  ) AS params_truncated,
  extras->>'$.versioned' AS versioned,
  extras->>'$.fetchMode' AS fetch_mode,
  extras->>'$.fetchSite' AS fetch_site,
  COALESCE(
    TRY_CAST(extras->>'$.noAcceptLang' AS BOOLEAN),
    false
  ) AS no_accept_lang,
  COALESCE(
    TRY_CAST(extras->>'$.noChUa' AS BOOLEAN),
    false
  ) AS no_ch_ua,
  COALESCE(
    TRY_CAST(extras->>'$.chUaMismatch' AS BOOLEAN),
    false
  ) AS ch_ua_mismatch,
  TRY_CAST(extras->>'$.sent' AS DOUBLE) AS sent_ms,
  TRY_CAST(extras->>'$.end' AS DOUBLE) AS end_ms,
  TRY_CAST(extras->>'$.lookupComplete' AS DOUBLE) AS lookup_complete_ms,
  TRY_CAST(extras->>'$.flushMs' AS DOUBLE) AS flush_ms,
  CASE
    WHEN TRY_CAST(extras->>'$.sent' AS DOUBLE) IS NOT NULL
      AND TRY_CAST(extras->>'$.lookupComplete' AS DOUBLE) IS NOT NULL
    THEN ROUND(
      TRY_CAST(extras->>'$.sent' AS DOUBLE)
        - TRY_CAST(extras->>'$.lookupComplete' AS DOUBLE),
      2
    )
    ELSE NULL
  END AS ssr_ms
FROM read_parquet(
  getvariable('api_calls_glob'),
  hive_partitioning = true,
  hive_types = {'source': 'VARCHAR', 'dt': 'DATE'},
  union_by_name = true
);

CREATE OR REPLACE TEMP VIEW server_health AS
WITH windowed AS (
  SELECT
    timestamp,
    to_timestamp(timestamp / 1000.0) AS ts,
    CAST(dt AS DATE) AS dt,
    source,
    build,
    bootId AS boot_id,
    rss,
    heapTotal AS heap_total,
    heapUsed AS heap_used,
    external,
    arrayBuffers AS array_buffers,
    humanRequests AS human_requests,
    humanLatencyMs AS human_latency_ms,
    botRequests AS bot_requests,
    botLatencyMs AS bot_latency_ms,
    botHeavyRequests AS bot_heavy_requests,
    botHeavyLatencyMs AS bot_heavy_latency_ms,
    spoolBytes AS spool_bytes,
    spoolSegments AS spool_segments,
    oldestPendingAgeSec AS oldest_pending_age_sec,
    uploadFailures AS upload_failures,
    droppedRows AS dropped_rows,
    corruptLines AS corrupt_lines,
    LAG(build IGNORE NULLS) OVER (PARTITION BY source ORDER BY timestamp) AS prev_build,
    LAG(bootId IGNORE NULLS) OVER (PARTITION BY source ORDER BY timestamp) AS prev_boot_id
  FROM read_parquet(
    getvariable('server_health_glob'),
    hive_partitioning = true,
    hive_types = {'source': 'VARCHAR', 'dt': 'DATE'},
    union_by_name = true
  )
)
SELECT
  *,
  (build IS NOT NULL AND prev_build IS NOT NULL AND build != prev_build) AS is_release,
  (boot_id IS NOT NULL AND prev_boot_id IS NOT NULL AND boot_id != prev_boot_id) AS is_restart
FROM windowed;

CREATE OR REPLACE TEMP VIEW release_markers AS
SELECT
  source,
  timestamp,
  ts,
  dt,
  build,
  prev_build
FROM server_health
WHERE is_release;

CREATE OR REPLACE TEMP VIEW restart_markers AS
SELECT
  source,
  timestamp,
  ts,
  dt,
  boot_id,
  prev_boot_id,
  build
FROM server_health
WHERE is_restart;
