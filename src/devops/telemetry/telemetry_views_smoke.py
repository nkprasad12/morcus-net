"""Fixture-based smoke test for Parquet conversion and `views.sql`.

Intentionally NOT named `test_*.py` so the root `python -m unittest discover`
does not collect it (it runs in the dedicated DuckDB CI job).
"""

from __future__ import annotations

import gzip
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import telemetry_duckdb  # noqa: E402


def _write_jsonl_gz(path: Path, rows: list[dict[str, object]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with gzip.open(path, "wt", encoding="utf-8") as f:
        for row in rows:
            f.write(json.dumps(row) + "\n")


class TelemetryViewsSmoke(unittest.TestCase):
    def test_parquet_conversion_and_views_markers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            raw_dir = root / "raw"
            parquet_dir = root / "parquet"
            empty_dir = root / "empty"

            api_file_1 = (
                raw_dir / "source=prod/ApiCalls/dt=2026-11-17/b1-000001.jsonl.gz"
            )
            api_file_2 = (
                raw_dir / "source=prod/ApiCalls/dt=2026-11-17/backfill.jsonl.gz"
            )
            _write_jsonl_gz(
                api_file_1,
                [
                    {
                        "timestamp": 1794873600000,
                        "source": "prod",
                        "build": "sha-v1",
                        "name": "/dicts",
                        "status": 200,
                        "latencyMs": 12.5,
                        "outputLength": 1024,
                        "userAgent": "Mozilla/5.0",
                        "params": {"q": "amo"},
                        "extras": {
                            "ui": "v2",
                            "mode": "page",
                            "embedded": True,
                            "sent": 12.5,
                            "lookupComplete": 8.0,
                            "flushMs": 1.2,
                        },
                    }
                ],
            )
            # Backfill row lacks `build` and `extras`.
            _write_jsonl_gz(
                api_file_2,
                [
                    {
                        "timestamp": 1794870000000,
                        "source": "prod",
                        "name": "POST /macronizer",
                        "status": 200,
                        "latencyMs": 40.0,
                        "inputLength": 55,
                        "outputLength": 110,
                    }
                ],
            )

            health_file = raw_dir / "source=prod/ServerHealth/dt=2026-11-17/h.jsonl.gz"
            _write_jsonl_gz(
                health_file,
                [
                    # Backfill row: no build, no bootId -> must not trigger markers.
                    {
                        "timestamp": 1794870000000,
                        "source": "prod",
                        "rss": 90.0,
                        "heapTotal": 50.0,
                        "heapUsed": 30.0,
                        "external": 5.0,
                        "arrayBuffers": 2.0,
                        "humanRequests": 10,
                        "humanLatencyMs": 100.0,
                        "botRequests": 5,
                        "botLatencyMs": 20.0,
                        "botHeavyRequests": 1,
                        "botHeavyLatencyMs": 10.0,
                    },
                    # First v2 row: build=v1, boot=bootA
                    {
                        "timestamp": 1794873600000,
                        "source": "prod",
                        "build": "sha-v1",
                        "bootId": "bootA",
                        "rss": 100.0,
                        "heapTotal": 55.0,
                        "heapUsed": 35.0,
                        "external": 6.0,
                        "arrayBuffers": 2.5,
                        "humanRequests": 12,
                        "humanLatencyMs": 120.0,
                        "botRequests": 3,
                        "botLatencyMs": 15.0,
                        "botHeavyRequests": 0,
                        "botHeavyLatencyMs": 0.0,
                        "spoolBytes": 0,
                        "spoolSegments": 0,
                        "oldestPendingAgeSec": 0,
                        "uploadFailures": 0,
                        "droppedRows": 0,
                        "corruptLines": 0,
                    },
                    # Stray row with missing build/bootId must NOT suppress release/restart marker below.
                    {
                        "timestamp": 1794874000000,
                        "source": "prod",
                        "rss": 101.0,
                        "heapTotal": 55.0,
                        "heapUsed": 35.0,
                        "external": 6.0,
                        "arrayBuffers": 2.5,
                    },
                    # Deploy to v2 with new bootB -> release AND restart marker
                    {
                        "timestamp": 1794874500000,
                        "source": "prod",
                        "build": "sha-v2",
                        "bootId": "bootB",
                        "rss": 105.0,
                        "heapTotal": 56.0,
                        "heapUsed": 36.0,
                        "external": 6.0,
                        "arrayBuffers": 2.5,
                        "humanRequests": 5,
                        "humanLatencyMs": 50.0,
                        "botRequests": 1,
                        "botLatencyMs": 4.0,
                        "botHeavyRequests": 0,
                        "botHeavyLatencyMs": 0.0,
                        "spoolBytes": 200,
                        "spoolSegments": 1,
                        "oldestPendingAgeSec": 10,
                        "uploadFailures": 0,
                        "droppedRows": 0,
                        "corruptLines": 0,
                    },
                    # Rollback to v1 with bootC -> release (rollback) AND restart marker
                    {
                        "timestamp": 1794875400000,
                        "source": "prod",
                        "build": "sha-v1",
                        "bootId": "bootC",
                        "rss": 102.0,
                        "heapTotal": 55.0,
                        "heapUsed": 34.0,
                        "external": 6.0,
                        "arrayBuffers": 2.5,
                        "humanRequests": 8,
                        "humanLatencyMs": 80.0,
                        "botRequests": 2,
                        "botLatencyMs": 8.0,
                        "botHeavyRequests": 1,
                        "botHeavyLatencyMs": 5.0,
                        "spoolBytes": 0,
                        "spoolSegments": 0,
                        "oldestPendingAgeSec": 0,
                        "uploadFailures": 1,
                        "droppedRows": 2,
                        "corruptLines": 1,
                    },
                ],
            )

            telemetry_duckdb.rebuild_partition(
                "ApiCalls",
                [str(api_file_1), str(api_file_2)],
                parquet_dir / "source=prod/ApiCalls/dt=2026-11-17/data.parquet",
            )
            telemetry_duckdb.rebuild_partition(
                "ServerHealth",
                [str(health_file)],
                parquet_dir / "source=prod/ServerHealth/dt=2026-11-17/data.parquet",
            )

            con = telemetry_duckdb.connect_with_views(parquet_dir, empty_dir=empty_dir)
            try:
                api_rows = con.execute(
                    "SELECT name, mode, embedded, ssr_ms, params->>'$.q' FROM api_calls ORDER BY timestamp"
                ).fetchall()
                self.assertEqual(
                    api_rows,
                    [
                        ("POST /macronizer", None, None, None, None),
                        ("/dicts", "page", True, 4.5, "amo"),
                    ],
                )

                releases = con.execute(
                    "SELECT timestamp, prev_build, build FROM release_markers ORDER BY timestamp"
                ).fetchall()
                self.assertEqual(
                    releases,
                    [
                        (1794874500000, "sha-v1", "sha-v2"),
                        (1794875400000, "sha-v2", "sha-v1"),
                    ],
                )

                restarts = con.execute(
                    "SELECT timestamp, prev_boot_id, boot_id FROM restart_markers ORDER BY timestamp"
                ).fetchall()
                self.assertEqual(
                    restarts,
                    [
                        (1794874500000, "bootA", "bootB"),
                        (1794875400000, "bootB", "bootC"),
                    ],
                )

                # DuckDB returns TIMESTAMPTZ (`ts`) via pytz; ensure fetching `ts` works.
                ts_rows = con.execute(
                    "SELECT ts FROM restart_markers ORDER BY timestamp"
                ).fetchall()
                self.assertEqual(len(ts_rows), 2)
                self.assertIsNotNone(ts_rows[0][0])

                # Verify all view columns use snake_case (no camelCase leakage).
                for view_name in (
                    "api_calls",
                    "server_health",
                    "release_markers",
                    "restart_markers",
                ):
                    cols = [
                        r[0] for r in con.execute(f"DESCRIBE {view_name}").fetchall()
                    ]
                    self.assertTrue(
                        all(c == c.lower() for c in cols),
                        f"{view_name} has non-snake_case columns: {cols}",
                    )
            finally:
                con.close()

            sources = telemetry_duckdb.query_sources(parquet_dir, empty_dir=empty_dir)
            self.assertEqual(len(sources), 1)
            self.assertEqual(sources[0]["source"], "prod")
            self.assertEqual(sources[0]["newestHealthMs"], 1794875400000)
            self.assertEqual(sources[0]["healthRows"], 5)
            self.assertEqual(sources[0]["apiRows"], 2)

    def test_numeric_source_and_empty_collection(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            raw_dir = root / "raw"
            parquet_dir = root / "parquet"
            empty_dir = root / "empty"

            api_file = (
                raw_dir / "source=2024" / "ApiCalls" / "dt=2026-11-17" / "s1.jsonl.gz"
            )
            api_file.parent.mkdir(parents=True, exist_ok=True)
            with gzip.open(api_file, "wt", encoding="utf-8") as fh:
                fh.write(
                    json.dumps(
                        {
                            "timestamp": 1794873600000,
                            "source": "2024",
                            "build": "sha-num",
                            "name": "/dicts",
                            "status": 200,
                            "latencyMs": 3.0,
                        }
                    )
                    + "\n"
                )

            telemetry_duckdb.rebuild_partition(
                "ApiCalls",
                [str(api_file)],
                parquet_dir / "source=2024/ApiCalls/dt=2026-11-17/data.parquet",
            )

            # Empty ServerHealth fallback must still satisfy hive_types.
            con = telemetry_duckdb.connect_with_views(parquet_dir, empty_dir=empty_dir)
            try:
                rows = con.execute(
                    "SELECT source, typeof(source), typeof(dt) FROM api_calls"
                ).fetchall()
                self.assertEqual(rows, [("2024", "VARCHAR", "DATE")])
                health_row = con.execute(
                    "SELECT COUNT(*) FROM server_health"
                ).fetchone()
                self.assertIsNotNone(health_row)
                assert health_row is not None
                self.assertEqual(health_row[0], 0)
            finally:
                con.close()

            health_file = (
                raw_dir
                / "source=2024"
                / "ServerHealth"
                / "dt=2026-11-17"
                / "s1.jsonl.gz"
            )
            health_file.parent.mkdir(parents=True, exist_ok=True)
            with gzip.open(health_file, "wt", encoding="utf-8") as fh:
                fh.write(
                    json.dumps(
                        {
                            "timestamp": 1794873600000,
                            "source": "2024",
                            "build": "sha-num",
                            "bootId": "boot-num",
                            "rss": 512,
                        }
                    )
                    + "\n"
                )
            telemetry_duckdb.rebuild_partition(
                "ServerHealth",
                [str(health_file)],
                parquet_dir / "source=2024/ServerHealth/dt=2026-11-17/data.parquet",
            )
            con2 = telemetry_duckdb.connect_with_views(parquet_dir, empty_dir=empty_dir)
            try:
                h_rows = con2.execute(
                    "SELECT source, typeof(source), typeof(dt) FROM server_health"
                ).fetchall()
                self.assertEqual(h_rows, [("2024", "VARCHAR", "DATE")])
            finally:
                con2.close()

    def test_legacy_shaped_rows_coercion(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            raw_file = (
                root
                / "raw"
                / "source=prod"
                / "ApiCalls"
                / "dt=2026-11-15"
                / "b.jsonl.gz"
            )
            raw_file.parent.mkdir(parents=True, exist_ok=True)
            with gzip.open(raw_file, "wt", encoding="utf-8") as fh:
                fh.write(
                    json.dumps(
                        {
                            "timestamp": 1794744000000,
                            "source": "prod",
                            "name": "/dicts",
                            "status": "200",
                            "latencyMs": "12.5",
                            "legacyUnknown": {"nested": True},
                        }
                    )
                    + "\n"
                )
            parquet_dir = root / "parquet"
            empty_dir = root / "empty"
            telemetry_duckdb.rebuild_partition(
                "ApiCalls",
                [str(raw_file)],
                parquet_dir / "source=prod/ApiCalls/dt=2026-11-15/data.parquet",
            )
            con = telemetry_duckdb.connect_with_views(parquet_dir, empty_dir=empty_dir)
            try:
                rows = con.execute(
                    "SELECT name, status, typeof(status), latency_ms, extras FROM api_calls"
                ).fetchall()
                self.assertEqual(rows, [("/dicts", 200, "INTEGER", 12.5, None)])
            finally:
                con.close()


if __name__ == "__main__":
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(TelemetryViewsSmoke)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    raise SystemExit(0 if result.wasSuccessful() else 1)
