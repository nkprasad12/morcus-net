"""Fixture-based smoke test for dashboard queries and marimo app definition.

Intentionally NOT named ``test_*.py`` so root ``python -m unittest discover``
does not require ``duckdb``. Runs in the DuckDB CI job and locally via venv.
"""

from __future__ import annotations

import ast
import gzip
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import dashboard_queries as dq  # noqa: E402
import telemetry_duckdb  # noqa: E402


class TelemetryDashboardSmoke(unittest.TestCase):
    def test_dashboard_queries_against_fixture_parquet(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            raw_dir = root / "raw"
            parquet_dir = root / "parquet"
            empty_dir = root / "empty"

            # Fixture timestamps on 2026-11-17 (UTC)
            t0 = 1794873600000  # 2026-11-17T00:00:00Z
            t1 = t0 + 3_600_000  # +1h (release + restart here)
            t_backfill = t0 - 86_400_000  # 2026-11-16 (backfill, no build/bootId)

            api_backfill = (
                raw_dir
                / "source=prod"
                / "ApiCalls"
                / "dt=2026-11-16"
                / "backfill-abc.jsonl.gz"
            )
            api_backfill.parent.mkdir(parents=True, exist_ok=True)
            with gzip.open(api_backfill, "wt", encoding="utf-8") as fh:
                fh.write(
                    json.dumps(
                        {
                            "timestamp": t_backfill,
                            "source": "prod",
                            "name": "/library",
                            "status": 200,
                            "latencyMs": 10.0,
                        }
                    )
                    + "\n"
                )

            api_live = (
                raw_dir
                / "source=prod"
                / "ApiCalls"
                / "dt=2026-11-17"
                / "b1-000001.jsonl.gz"
            )
            api_live.parent.mkdir(parents=True, exist_ok=True)
            with gzip.open(api_live, "wt", encoding="utf-8") as fh:
                # 25 calls to /dicts in bucket t0 (>= 20 -> low_count False)
                for i in range(25):
                    fh.write(
                        json.dumps(
                            {
                                "timestamp": t0 + i * 1000,
                                "source": "prod",
                                "build": "sha-v1",
                                "name": "/dicts",
                                "status": 200,
                                "latencyMs": float(10 + i),
                            }
                        )
                        + "\n"
                    )
                # 3 calls to /reader in bucket t1 (< 20 -> low_count True)
                for i in range(3):
                    fh.write(
                        json.dumps(
                            {
                                "timestamp": t1 + i * 1000,
                                "source": "prod",
                                "build": "sha-v2",
                                "name": "/reader",
                                "status": 200,
                                "latencyMs": float(50 + i * 10),
                            }
                        )
                        + "\n"
                    )
                # Aborted request with huge latency must be excluded from latency percentiles.
                fh.write(
                    json.dumps(
                        {
                            "timestamp": t0 + 500,
                            "source": "prod",
                            "build": "sha-v1",
                            "name": "/dicts",
                            "status": 499,
                            "latencyMs": 99999.0,
                            "extras": {"aborted": True},
                        }
                    )
                    + "\n"
                )

            health_live = (
                raw_dir
                / "source=prod"
                / "ServerHealth"
                / "dt=2026-11-17"
                / "b1-000001.jsonl.gz"
            )
            health_live.parent.mkdir(parents=True, exist_ok=True)
            with gzip.open(health_live, "wt", encoding="utf-8") as fh:
                for row in [
                    {
                        "timestamp": t0,
                        "source": "prod",
                        "build": "sha-v1",
                        "bootId": "bootA",
                        "rss": 100.0,
                        "heapUsed": 40.0,
                        "heapTotal": 60.0,
                        "external": 5.0,
                        "arrayBuffers": 2.0,
                        "humanRequests": 25,
                        "botRequests": 10,
                        "botHeavyRequests": 2,
                        "spoolBytes": 1048576,
                        "spoolSegments": 1,
                        "oldestPendingAgeSec": 30,
                        "uploadFailures": 0,
                        "droppedRows": 0,
                        "corruptLines": 0,
                    },
                    {
                        "timestamp": t1,
                        "source": "prod",
                        "build": "sha-v2",
                        "bootId": "bootB",
                        "rss": 120.0,
                        "heapUsed": 50.0,
                        "heapTotal": 70.0,
                        "external": 6.0,
                        "arrayBuffers": 3.0,
                        "humanRequests": 3,
                        "botRequests": 4,
                        "botHeavyRequests": 1,
                        "spoolBytes": 2 * 1048576,
                        "spoolSegments": 2,
                        "oldestPendingAgeSec": 90,
                        "uploadFailures": 1,
                        "droppedRows": 2,
                        "corruptLines": 1,
                    },
                ]:
                    fh.write(json.dumps(row) + "\n")

            telemetry_duckdb.rebuild_partition(
                "ApiCalls",
                [str(api_backfill)],
                parquet_dir / "source=prod/ApiCalls/dt=2026-11-16/data.parquet",
            )
            telemetry_duckdb.rebuild_partition(
                "ApiCalls",
                [str(api_live)],
                parquet_dir / "source=prod/ApiCalls/dt=2026-11-17/data.parquet",
            )
            telemetry_duckdb.rebuild_partition(
                "ServerHealth",
                [str(health_live)],
                parquet_dir / "source=prod/ServerHealth/dt=2026-11-17/data.parquet",
            )

            con = telemetry_duckdb.connect_with_views(parquet_dir, empty_dir=empty_dir)
            try:
                opts = dq.list_filter_options(con)
                self.assertEqual(opts["sources"], ["prod"])
                self.assertEqual(opts["default_source"], "prod")
                self.assertEqual(opts["routes"], ["/dicts", "/library", "/reader"])

                self.assertEqual(dq.allowed_buckets(dq.DAY_MS), ("5min", "hour"))
                self.assertEqual(dq.auto_bucket(dq.DAY_MS), "hour")
                self.assertEqual(dq.allowed_buckets(7 * dq.DAY_MS), ("hour", "day"))
                self.assertEqual(dq.auto_bucket(7 * dq.DAY_MS), "hour")
                self.assertEqual(
                    dq.allowed_buckets(30 * dq.DAY_MS), ("hour", "day", "week")
                )
                self.assertEqual(dq.auto_bucket(30 * dq.DAY_MS), "day")
                self.assertEqual(dq.allowed_buckets(183 * dq.DAY_MS), ("day", "week"))
                self.assertEqual(dq.auto_bucket(183 * dq.DAY_MS), "week")
                self.assertEqual(dq.allowed_buckets(30 * 60 * 1000), ("5min",))
                self.assertEqual(dq.auto_bucket(30 * 60 * 1000), "5min")
                self.assertEqual(dq.allowed_buckets(2500 * dq.DAY_MS), ("week",))

                # 2026-11-17 is a Tuesday -> floored week must be Monday 2026-11-16 00:00 UTC.
                self.assertEqual(
                    dq.floor_to_bucket_utc(t0 + 123_456, "week"),
                    t0 - dq.DAY_MS,
                )

                start_ms, end_ms, bucket = dq.resolve_window(
                    "24h", now_ms=t1 + 60_000, requested_bucket="auto"
                )
                self.assertEqual(bucket, "hour")
                self.assertEqual(
                    start_ms, dq.floor_to_bucket_utc(t1 + 60_000 - dq.DAY_MS, "hour")
                )

                releases = dq.query_release_markers(con, "prod", start_ms, end_ms)
                self.assertEqual(len(releases), 1)
                self.assertEqual(releases[0]["build"], "sha-v2")
                self.assertEqual(releases[0]["prev_build"], "sha-v1")

                restarts = dq.query_restart_markers(con, "prod", start_ms, end_ms)
                self.assertEqual(len(restarts), 1)
                self.assertEqual(restarts[0]["boot_id"], "bootB")

                resources = dq.query_resources(con, "prod", start_ms, end_ms, "hour")
                self.assertEqual(len(resources), 2)
                self.assertAlmostEqual(resources[0]["rss_mib"], 100.0)
                self.assertAlmostEqual(resources[0]["heap_used_mib"], 40.0)
                self.assertAlmostEqual(resources[0]["heap_total_mib"], 60.0)
                self.assertAlmostEqual(resources[0]["external_mib"], 5.0)
                self.assertAlmostEqual(resources[0]["array_buffers_mib"], 2.0)
                self.assertAlmostEqual(resources[1]["rss_mib"], 120.0)
                self.assertAlmostEqual(resources[1]["heap_used_mib"], 50.0)
                self.assertFalse(resources[0]["in_progress"])
                self.assertTrue(resources[1]["in_progress"])
                self.assertEqual(
                    (
                        resources[1]["bucket_end_ts"] - resources[1]["bucket_ts"]
                    ).total_seconds(),
                    3600,
                )

                five_min_res = dq.query_resources(con, "prod", start_ms, end_ms, "5min")
                self.assertEqual(len(five_min_res), 2)
                self.assertEqual(
                    five_min_res[0]["bucket_end_ts"].minute
                    - five_min_res[0]["bucket_ts"].minute,
                    5,
                )

                latency = dq.query_latency(con, "prod", start_ms, end_ms, "hour")
                self.assertEqual(len(latency), 2)
                by_route = {row["name"]: row for row in latency}
                self.assertFalse(by_route["/dicts"]["low_count"])
                self.assertEqual(by_route["/dicts"]["request_count"], 25)
                self.assertLess(by_route["/dicts"]["p99_ms"], 100.0)
                self.assertTrue(by_route["/reader"]["low_count"])
                self.assertEqual(by_route["/reader"]["request_count"], 3)

                filtered_lat = dq.query_latency(
                    con, "prod", start_ms, end_ms, "hour", routes=["/dicts"]
                )
                self.assertEqual(len(filtered_lat), 1)

                route_traffic = dq.query_traffic_by_route(
                    con, "prod", start_ms, end_ms, "hour"
                )
                self.assertEqual(len(route_traffic), 2)

                bot_traffic = dq.query_traffic_people_vs_bots(
                    con, "prod", start_ms, end_ms, "hour"
                )
                self.assertEqual(len(bot_traffic), 2)
                # Bucket t0: human=25, botRequests=10, botHeavyRequests=2 -> bot_light=8, total=35 (>= 20)
                self.assertEqual(bot_traffic[0]["human_requests"], 25)
                self.assertEqual(bot_traffic[0]["bot_requests"], 10)
                self.assertEqual(bot_traffic[0]["human"], 25)
                self.assertEqual(bot_traffic[0]["bot_light"], 8)
                self.assertEqual(bot_traffic[0]["bot_heavy"], 2)
                self.assertEqual(bot_traffic[0]["total_requests"], 35)
                self.assertFalse(bot_traffic[0]["low_count"])
                self.assertAlmostEqual(bot_traffic[0]["human_share"], 25 / 35)
                self.assertAlmostEqual(bot_traffic[0]["bot_light_share"], 8 / 35)
                self.assertAlmostEqual(bot_traffic[0]["bot_heavy_share"], 2 / 35)
                self.assertAlmostEqual(
                    bot_traffic[0]["human_share"]
                    + bot_traffic[0]["bot_light_share"]
                    + bot_traffic[0]["bot_heavy_share"],
                    1.0,
                )
                # Bucket t1: human=3, botRequests=4, botHeavyRequests=1 -> bot_light=3, total=7 (< 20)
                self.assertEqual(bot_traffic[1]["human"], 3)
                self.assertEqual(bot_traffic[1]["bot_light"], 3)
                self.assertEqual(bot_traffic[1]["bot_heavy"], 1)
                self.assertEqual(bot_traffic[1]["total_requests"], 7)
                self.assertTrue(bot_traffic[1]["low_count"])
                self.assertAlmostEqual(
                    bot_traffic[1]["human_share"]
                    + bot_traffic[1]["bot_light_share"]
                    + bot_traffic[1]["bot_heavy_share"],
                    1.0,
                )

                pipeline = dq.query_pipeline(con, "prod", start_ms, end_ms, "hour")
                self.assertEqual(pipeline["freshness"]["newest_health_ms"], t1)
                self.assertEqual(pipeline["series"][1]["upload_failures"], 1)
                self.assertEqual(pipeline["series"][1]["dropped_rows"], 2)
                self.assertEqual(pipeline["series"][1]["corrupt_lines"], 1)
                self.assertAlmostEqual(
                    pipeline["series"][1]["max_oldest_pending_min"], 1.5
                )

                # Pure status threshold classifiers (P2)
                self.assertEqual(dq.classify_last_received(None), ("red", "never"))
                self.assertEqual(
                    dq.classify_last_received(12 * 60_000), ("green", "12 min ago")
                )
                self.assertEqual(
                    dq.classify_last_received(80 * 60_000), ("green", "1.3h ago")
                )
                self.assertEqual(
                    dq.classify_last_received(100 * 60_000), ("yellow", "1.7h ago")
                )
                self.assertEqual(
                    dq.classify_last_received(130 * 60_000), ("red", "2.2h ago")
                )
                self.assertEqual(dq.classify_upload_delay(None), ("neutral", "n/a"))
                self.assertEqual(dq.classify_upload_delay(75 * 60), ("green", "1.2h"))
                self.assertEqual(dq.classify_upload_delay(76 * 60), ("yellow", "1.3h"))
                self.assertEqual(
                    dq.classify_upload_delay(2 * 3600 + 1), ("red", "2.0h")
                )
                self.assertEqual(
                    dq.classify_upload_delay(0, is_stale=True),
                    ("neutral", "unknown (no recent data)"),
                )
                self.assertEqual(dq.classify_data_lost(0), "green")
                self.assertEqual(dq.classify_data_lost(3), "red")

                status_rows = dq.query_pipeline_status_rows(
                    con, start_ms, end_ms, t1 + 60_000
                )
                self.assertEqual(len(status_rows), 1)
                self.assertEqual(status_rows[0]["source"], "prod")
                self.assertEqual(status_rows[0]["last_received_status"], "green")
                self.assertEqual(status_rows[0]["upload_delay_status"], "green")
                self.assertEqual(status_rows[0]["lost_rows"], 3)
                self.assertEqual(status_rows[0]["data_lost_status"], "red")
                self.assertEqual(status_rows[0]["upload_retries"], 1)

                # When now_ms is >2h past newest ServerHealth, upload delay becomes neutral/unknown.
                stale_rows = dq.query_pipeline_status_rows(
                    con, start_ms, end_ms, t1 + 3 * dq.HOUR_MS
                )
                self.assertEqual(stale_rows[0]["last_received_status"], "red")
                self.assertEqual(stale_rows[0]["upload_delay_status"], "neutral")
                self.assertEqual(
                    stale_rows[0]["upload_delay_text"], "unknown (no recent data)"
                )
            finally:
                con.close()

            # Verify dashboard.py parses cleanly even in DuckDB-only CI env.
            dashboard_path = Path(__file__).with_name("dashboard.py")
            ast.parse(
                dashboard_path.read_text(encoding="utf-8"), filename=str(dashboard_path)
            )

            # If marimo/pandas/altair are installed locally, execute the full notebook.
            try:
                import altair  # noqa: F401
                import marimo  # noqa: F401
                import pandas  # noqa: F401
            except ImportError:
                return

            prev_pdir = os.environ.get("TELEMETRY_PARQUET_DIR")
            prev_now = os.environ.get("TELEMETRY_NOW_MS")
            try:
                os.environ["TELEMETRY_PARQUET_DIR"] = str(parquet_dir)
                os.environ["TELEMETRY_NOW_MS"] = str(t1 + 60_000)
                import dashboard

                outputs, defs = dashboard.app.run()
                self.assertIn("resources_tab", defs)
                self.assertIn("latency_tab", defs)
                self.assertIn("traffic_tab", defs)
                self.assertIn("health_tab", defs)
                self.assertIn("drilldown_panel", defs)
                self.assertTrue(outputs)

                rendered_outputs = [
                    getattr(out, "text", str(out)) for out in outputs if out is not None
                ]
                controls_outputs = [
                    html
                    for html in rendered_outputs
                    if ("Source" in html or "marimo-anywidget" in html)
                    and "Window" in html
                    and "Bucket" in html
                    and "Routes (empty = all)" in html
                    and "Low-count fade" in html
                ]
                self.assertEqual(
                    len(controls_outputs),
                    1,
                    "Expected shared controls bar cell output to be rendered",
                )
                controls_idx = rendered_outputs.index(controls_outputs[0])
                tabs_idx = next(
                    (
                        idx
                        for idx, html in enumerate(rendered_outputs)
                        if "Resources" in html and "Telemetry health" in html
                    ),
                    -1,
                )
                self.assertGreater(tabs_idx, controls_idx)

                # Verify bucket-aware UTC axis specs and unified UTC dataset encoding.
                # Default window is 7d -> auto bucket is hour.
                res_spec = defs["resources_chart"].to_dict()

                def _leaf_layers(node: dict) -> list[dict]:
                    if "layer" in node:
                        out: list[dict] = []
                        for child in node["layer"]:
                            out.extend(_leaf_layers(child))
                        return out
                    return [node]

                layers = _leaf_layers(res_spec)
                self.assertGreaterEqual(len(layers), 3)  # base + partial/markers
                for layer in layers:
                    x_enc = layer["encoding"]["x"]
                    self.assertEqual(x_enc["scale"]["type"], "utc")
                    self.assertEqual(
                        x_enc["axis"], {"format": "%b %d %H:00", "tickCount": 8}
                    )
                    temporal_tips = [
                        tip
                        for tip in layer["encoding"].get("tooltip", [])
                        if tip.get("type") == "temporal"
                    ]
                    for tip in temporal_tips:
                        self.assertEqual(tip.get("formatType"), "utc")
                for rows in res_spec["datasets"].values():
                    for row in rows:
                        ts_val = row.get("bucket_ts") or row.get("ts")
                        if ts_val is not None:
                            self.assertRegex(ts_val, r"(\+00:00|Z)$")
                res_mibs = {
                    row.get("mib")
                    for rows in res_spec["datasets"].values()
                    for row in rows
                    if row.get("metric") == "rss_mib" and row.get("mib") is not None
                }
                self.assertEqual(res_mibs, {100.0, 120.0})

                day_x = defs["time_x"]("bucket_ts", "day").to_dict()
                self.assertEqual(day_x["scale"]["type"], "utc")
                self.assertEqual(
                    day_x["axis"], {"format": "%a %b %d", "tickCount": "day"}
                )
                week_x = defs["time_x"]("bucket_ts", "week").to_dict()
                self.assertEqual(week_x["scale"]["type"], "utc")
                self.assertEqual(
                    week_x["axis"], {"format": "%b %d", "tickCount": "week"}
                )
                monday_vals = [1793577600000, 1794182400000]
                week_x_vals = defs["time_x"](
                    "bucket_ts", "week", tick_values=monday_vals
                ).to_dict()
                self.assertEqual(
                    week_x_vals["axis"], {"format": "%b %d", "values": monday_vals}
                )
                bar_sample = defs["bar_chart"](
                    defs["utc_df"](
                        [
                            {
                                "bucket_ts": resources[0]["bucket_ts"],
                                "bucket_end_ts": resources[0]["bucket_end_ts"],
                                "in_progress": False,
                                "name": "/dicts",
                                "request_count": 5,
                            }
                        ],
                        "bucket_ts",
                        "bucket_end_ts",
                    ),
                    "request_count",
                    "name",
                    "Human",
                    "Route",
                    "Traffic",
                    "day",
                ).to_dict()
                self.assertEqual(
                    bar_sample["layer"][0]["encoding"]["color"]["legend"][
                        "symbolOpacity"
                    ],
                    1.0,
                )
                self.assertIsNone(bar_sample["layer"][1]["encoding"]["color"]["legend"])

                # Latency tab removes duplicate count chart and includes formatted sample size tooltip.
                all_rendered = "\n".join(rendered_outputs)
                self.assertNotIn("Request Count per Route", all_rendered)
                self.assertIn("hover a point to see its request count", all_rendered)
                lat_spec = defs["latency_sample_chart"].to_dict()
                lat_leaves = _leaf_layers(lat_spec)
                # First layer must carry the Percentile legend with full symbolOpacity.
                first_color = lat_leaves[0]["encoding"].get("color", {})
                self.assertEqual(first_color.get("field"), "percentile")
                self.assertEqual(first_color.get("title"), "Percentile")
                self.assertEqual(
                    first_color.get("legend", {}).get("symbolOpacity"), 1.0
                )
                lat_percentiles = {
                    row.get("percentile")
                    for rows in lat_spec["datasets"].values()
                    for row in rows
                    if row.get("percentile")
                }
                self.assertEqual(lat_percentiles, {"p50", "p90", "p99"})
                lat_tips = [
                    tip
                    for layer in lat_leaves
                    for tip in layer["encoding"].get("tooltip", [])
                ]
                self.assertTrue(
                    any(
                        t.get("field") == "sample_size"
                        and t.get("title") == "Sample size"
                        for t in lat_tips
                    )
                )
                lat_samples = [
                    row.get("sample_size")
                    for rows in lat_spec["datasets"].values()
                    for row in rows
                    if row.get("sample_size")
                ]
                self.assertTrue(
                    any(s == "n = 25 requests" for s in lat_samples),
                    f"Expected formatted sample size in {lat_samples}",
                )

                # Traffic tab: 100% stacked area share chart, caption, and formatted hover text.
                self.assertIn("Share of Requests: Humans vs Bots", all_rendered)
                self.assertIn(
                    "total requests or in-progress buckets are faded", all_rendered
                )
                traffic_spec = defs["traffic_people_vs_bots_chart"].to_dict()
                traffic_leaves = _leaf_layers(traffic_spec)
                area_layers = [
                    layer
                    for layer in traffic_leaves
                    if (
                        layer.get("mark") == "area"
                        or (
                            isinstance(layer.get("mark"), dict)
                            and layer["mark"].get("type") == "area"
                        )
                    )
                ]
                self.assertEqual(len(area_layers), 1)
                area_enc = area_layers[0]["encoding"]
                self.assertEqual(area_enc["y"]["stack"], "normalize")
                self.assertEqual(area_enc["y"]["axis"]["format"], ".0%")
                self.assertEqual(
                    area_enc["color"]["scale"]["domain"],
                    ["Human", "Bot (light)", "Bot (heavy)"],
                )
                self.assertEqual(area_enc["order"]["field"], "stack_order")
                traffic_hover_texts = {
                    row.get("hover_text")
                    for ds in traffic_spec["datasets"].values()
                    for row in ds
                    if row.get("hover_text")
                }
                self.assertIn("Human 71% · 25 of 35 requests", traffic_hover_texts)
                self.assertIn("Bot (light) 23% · 8 of 35 requests", traffic_hover_texts)
                self.assertIn("Bot (heavy) 6% · 2 of 35 requests", traffic_hover_texts)

                # Single-bucket faded Traffic share chart keeps custom color scale on faded layer.
                os.environ["TELEMETRY_NOW_MS"] = str(t1 + 3_600_000)
                os.environ["TELEMETRY_DEFAULT_PRESET"] = "Last 6mo"
                try:
                    # Single-bucket faded Traffic share chart keeps custom color scale on faded layer.
                    wk_outputs, wk_defs = dashboard.app.run()
                    self.assertTrue(wk_outputs)
                    wk_traffic_leaves = _leaf_layers(
                        wk_defs["traffic_people_vs_bots_chart"].to_dict()
                    )
                    for layer in wk_traffic_leaves:
                        color_obj = layer.get("encoding", {}).get("color")
                        if (
                            isinstance(color_obj, dict)
                            and color_obj.get("field") == "category"
                        ):
                            self.assertEqual(
                                color_obj.get("scale", {}).get("domain"),
                                ["Human", "Bot (light)", "Bot (heavy)"],
                            )
                            self.assertEqual(
                                color_obj.get("scale", {}).get("range"),
                                ["#2563eb", "#fb7185", "#9f1239"],
                            )

                    # Multi-week (6mo / bucket="week") Traffic share chart uses week_tick_values cleanly.
                    prev_week_raw = (
                        raw_dir
                        / "source=prod"
                        / "ServerHealth"
                        / "dt=2026-11-09"
                        / "prev.jsonl.gz"
                    )
                    prev_week_raw.parent.mkdir(parents=True, exist_ok=True)
                    with gzip.open(prev_week_raw, "wt", encoding="utf-8") as fh:
                        fh.write(
                            json.dumps(
                                {
                                    "timestamp": t0 - 7 * dq.DAY_MS,
                                    "source": "prod",
                                    "build": "sha-v0",
                                    "bootId": "boot0",
                                    "rss": 95.0,
                                    "heapUsed": 38.0,
                                    "heapTotal": 58.0,
                                    "external": 4.5,
                                    "arrayBuffers": 2.0,
                                    "humanRequests": 20,
                                    "botRequests": 10,
                                    "botHeavyRequests": 1,
                                }
                            )
                            + "\n"
                        )
                    telemetry_duckdb.rebuild_partition(
                        "ServerHealth",
                        [str(prev_week_raw)],
                        parquet_dir
                        / "source=prod/ServerHealth/dt=2026-11-09/data.parquet",
                    )
                    wk2_outputs, wk2_defs = dashboard.app.run()
                    self.assertTrue(wk2_outputs)
                    wk2_spec = wk2_defs["traffic_people_vs_bots_chart"].to_dict()
                    wk2_areas = [
                        layer
                        for layer in _leaf_layers(wk2_spec)
                        if (
                            layer.get("mark") == "area"
                            or (
                                isinstance(layer.get("mark"), dict)
                                and layer["mark"].get("type") == "area"
                            )
                        )
                    ]
                    self.assertEqual(len(wk2_areas), 1)
                    self.assertIsInstance(
                        wk2_areas[0]["encoding"]["x"]["axis"].get("values"), list
                    )
                finally:
                    os.environ.pop("TELEMETRY_DEFAULT_PRESET", None)
                    os.environ["TELEMETRY_NOW_MS"] = str(t1 + 60_000)

                # Invalid custom range (start > end) renders a warning callout without raising ValueError.
                os.environ["TELEMETRY_DEFAULT_PRESET"] = "Custom range"
                os.environ["TELEMETRY_DEFAULT_START_DATE"] = "2026-11-18"
                os.environ["TELEMETRY_DEFAULT_END_DATE"] = "2026-11-16"
                try:
                    inv_outputs, _ = dashboard.app.run()
                    inv_html = "\n".join(
                        getattr(out, "text", str(out))
                        for out in inv_outputs
                        if out is not None
                    )
                    self.assertIn("must be on or before end date", inv_html)
                finally:
                    os.environ.pop("TELEMETRY_DEFAULT_PRESET", None)
                    os.environ.pop("TELEMETRY_DEFAULT_START_DATE", None)
                    os.environ.pop("TELEMETRY_DEFAULT_END_DATE", None)

                # Telemetry health tab: collapsed Details accordion and 1h/2h reference rules.
                self.assertIn("<marimo-accordion", all_rendered)
                self.assertIn("data-expanded='[]'", all_rendered)
                self.assertIn("Last data received", all_rendered)
                delay_spec = defs["upload_delay_chart"].to_dict()
                ref_vals = {
                    row.get("y")
                    for ds in delay_spec["datasets"].values()
                    for row in ds
                    if "y" in row and "label" in row
                }
                self.assertEqual(ref_vals, {60.0, 120.0})
                five_min_x = defs["time_x"]("bucket_ts", "5min").to_dict()
                self.assertEqual(five_min_x["scale"]["type"], "utc")
                self.assertEqual(
                    five_min_x["axis"], {"format": "%H:%M", "tickCount": "hour"}
                )
                for b_name, exp_label in (
                    ("5min", "Nov 17 00:00 UTC"),
                    ("hour", "Nov 17 00:00 UTC"),
                    ("day", "Tue Nov 17, 2026"),
                    ("week", "Tue Nov 17, 2026"),
                ):
                    labeled = defs["add_time_label"](
                        defs["utc_df"](
                            [{"bucket_ts": resources[0]["bucket_ts"]}], "bucket_ts"
                        ),
                        "bucket_ts",
                        b_name,
                    )
                    self.assertEqual(labeled["_time_label"].iloc[0], exp_label)
                # Ensure no chart spec uses Vega-Lite's unsupported formatType="utc".
                self.assertNotIn('"formatType": "utc"', json.dumps(res_spec))

                # Exercise >5000 chart rows to ensure Altair MaxRowsError is avoided.
                big_raw = (
                    root
                    / "big-raw"
                    / "source=prod"
                    / "ApiCalls"
                    / "dt=2026-11-17"
                    / "many.jsonl.gz"
                )
                big_raw.parent.mkdir(parents=True, exist_ok=True)
                with gzip.open(big_raw, "wt", encoding="utf-8") as fh:
                    for day_idx in range(25):
                        for route_idx in range(210):
                            fh.write(
                                json.dumps(
                                    {
                                        "timestamp": t0
                                        - day_idx * 86_400_000
                                        + route_idx,
                                        "source": "prod",
                                        "name": f"/r/{route_idx}",
                                        "status": 200,
                                        "latencyMs": 12.0,
                                    }
                                )
                                + "\n"
                            )
                big_parquet = root / "big-parquet"
                telemetry_duckdb.rebuild_partition(
                    "ApiCalls",
                    [str(big_raw)],
                    big_parquet / "source=prod/ApiCalls/dt=2026-11-17/data.parquet",
                )
                os.environ["TELEMETRY_PARQUET_DIR"] = str(big_parquet)
                os.environ["TELEMETRY_NOW_MS"] = str(t0 + 60_000)
                big_outputs, _ = dashboard.app.run()
                self.assertTrue(big_outputs)
            finally:
                if prev_pdir is None:
                    os.environ.pop("TELEMETRY_PARQUET_DIR", None)
                else:
                    os.environ["TELEMETRY_PARQUET_DIR"] = prev_pdir
                if prev_now is None:
                    os.environ.pop("TELEMETRY_NOW_MS", None)
                else:
                    os.environ["TELEMETRY_NOW_MS"] = prev_now

    def test_people_vs_bots_clamps_negative_light_and_handles_zero_total(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            raw_path = (
                root
                / "raw"
                / "source=prod"
                / "ServerHealth"
                / "dt=2026-11-17"
                / "edge.jsonl.gz"
            )
            raw_path.parent.mkdir(parents=True, exist_ok=True)
            t0 = 1794873600000
            t1 = t0 + 3_600_000
            with gzip.open(raw_path, "wt", encoding="utf-8") as fh:
                # Defensive case: botHeavyRequests > botRequests must clamp bot_light at 0.
                fh.write(
                    json.dumps(
                        {
                            "timestamp": t0,
                            "source": "prod",
                            "humanRequests": 5,
                            "botRequests": 3,
                            "botHeavyRequests": 10,
                        }
                    )
                    + "\n"
                )
                # Zero-request bucket must not divide by zero and must be low_count.
                fh.write(
                    json.dumps(
                        {
                            "timestamp": t1,
                            "source": "prod",
                            "humanRequests": 0,
                            "botRequests": 0,
                            "botHeavyRequests": 0,
                        }
                    )
                    + "\n"
                )
            parquet_dir = root / "parquet"
            empty_dir = root / "empty"
            telemetry_duckdb.rebuild_partition(
                "ServerHealth",
                [str(raw_path)],
                parquet_dir / "source=prod/ServerHealth/dt=2026-11-17/data.parquet",
            )
            con = telemetry_duckdb.connect_with_views(parquet_dir, empty_dir=empty_dir)
            try:
                rows = dq.query_traffic_people_vs_bots(
                    con, "prod", t0 - 3_600_000, t1 + 60_000, "hour", min_count=10
                )
                self.assertEqual(len(rows), 2)
                self.assertEqual(rows[0]["human"], 5)
                self.assertEqual(rows[0]["bot_light"], 0)
                self.assertEqual(rows[0]["bot_heavy"], 10)
                self.assertEqual(rows[0]["total_requests"], 15)
                self.assertFalse(rows[0]["low_count"])
                self.assertAlmostEqual(
                    rows[0]["human_share"]
                    + rows[0]["bot_light_share"]
                    + rows[0]["bot_heavy_share"],
                    1.0,
                )
                self.assertEqual(rows[1]["total_requests"], 0)
                self.assertTrue(rows[1]["low_count"])
                self.assertEqual(rows[1]["human_share"], 0.0)
                self.assertEqual(rows[1]["bot_light_share"], 0.0)
                self.assertEqual(rows[1]["bot_heavy_share"], 0.0)
            finally:
                con.close()

    def test_source_selector_deprioritizes_dev_prefix(self) -> None:
        self.assertEqual(
            dq.sort_sources(["dev-nc-rs", "prod-nc-rs", "dev-alpha", "staging"]),
            ["prod-nc-rs", "staging", "dev-alpha", "dev-nc-rs"],
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            t0 = 1794909600000  # 2026-11-17T10:00:00Z
            parquet_dir = root / "parquet"
            empty_dir = root / "empty"
            for src in ("dev-nc-rs", "prod-nc-rs"):
                raw_path = root / f"{src}.jsonl.gz"
                with gzip.open(raw_path, "wt", encoding="utf-8") as fh:
                    fh.write(
                        json.dumps({"timestamp": t0, "source": src, "rss": 100}) + "\n"
                    )
                telemetry_duckdb.rebuild_partition(
                    "ServerHealth",
                    [str(raw_path)],
                    parquet_dir
                    / f"source={src}/ServerHealth/dt=2026-11-17/data.parquet",
                )
            con = telemetry_duckdb.connect_with_views(parquet_dir, empty_dir=empty_dir)
            try:
                opts = dq.list_filter_options(con)
                self.assertEqual(opts["sources"], ["prod-nc-rs", "dev-nc-rs"])
                self.assertEqual(opts["default_source"], "prod-nc-rs")
            finally:
                con.close()

    def test_source_prefs_and_archive_filtering(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            prefs_path = Path(tmp) / "source_prefs.json"
            # Missing file -> empty set
            self.assertEqual(dq.load_source_prefs(prefs_path), set())

            # Save and reload
            dq.save_source_prefs(prefs_path, ["old-vm", "legacy-dev"])
            self.assertEqual(dq.load_source_prefs(prefs_path), {"old-vm", "legacy-dev"})

            # Malformed file -> graceful empty set
            prefs_path.write_text("{not valid json", encoding="utf-8")
            self.assertEqual(dq.load_source_prefs(prefs_path), set())
            prefs_path.write_text('{"archived": "not-a-list"}', encoding="utf-8")
            self.assertEqual(dq.load_source_prefs(prefs_path), set())

        sources = ["dev-nc-rs", "old-vm", "prod", "dev-old"]
        archived = {"old-vm", "dev-old"}

        # Default: only active sources, non-dev first
        opts, default_label = dq.build_source_dropdown_options(
            sources, archived, include_archived=False
        )
        self.assertEqual(list(opts.keys()), ["prod", "dev-nc-rs"])
        self.assertEqual(opts, {"prod": "prod", "dev-nc-rs": "dev-nc-rs"})
        self.assertEqual(default_label, "prod")

        # Include archived: active first, then archived with suffix mapping to raw source
        opts_all, default_label_all = dq.build_source_dropdown_options(
            sources, archived, include_archived=True
        )
        self.assertEqual(
            list(opts_all.keys()),
            ["prod", "dev-nc-rs", "old-vm (archived)", "dev-old (archived)"],
        )
        self.assertEqual(opts_all["old-vm (archived)"], "old-vm")
        self.assertEqual(default_label_all, "prod")

        # All sources archived -> fallback to showing all so dropdown is never empty
        opts_fallback, default_fallback = dq.build_source_dropdown_options(
            ["old-vm", "dev-old"], {"old-vm", "dev-old"}, include_archived=False
        )
        self.assertEqual(
            list(opts_fallback.keys()), ["old-vm (archived)", "dev-old (archived)"]
        )
        self.assertEqual(default_fallback, "old-vm (archived)")

        # Partitioning health status rows preserves sort_sources ordering
        rows = [
            {"source": "dev-nc-rs"},
            {"source": "old-vm"},
            {"source": "prod"},
            {"source": "dev-old"},
        ]
        active_rows, archived_rows = dq.partition_status_rows(rows, archived)
        self.assertEqual([r["source"] for r in active_rows], ["prod", "dev-nc-rs"])
        self.assertEqual([r["source"] for r in archived_rows], ["old-vm", "dev-old"])

    def test_inspector_spike_detection_and_breakdowns(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            base_ms = 1794873600000  # 2026-11-17T00:00:00Z
            raw_rows: list[dict[str, object]] = []

            # 4 baseline hours with 10 normal browser requests each
            for h in range(4):
                for i in range(10):
                    raw_rows.append(
                        {
                            "timestamp": base_ms + h * dq.HOUR_MS + i * 1000,
                            "source": "prod",
                            "build": "aaa11111",
                            "name": "/dicts",
                            "status": 200,
                            "latencyMs": 40 + i,
                            "outputLength": 4096,
                            "userAgent": "Mozilla/5.0 Chrome/130",
                            "params": "q=amo",
                            "extras": {
                                "ui": "v2",
                                "fetchMode": "navigate",
                                "fetchSite": "same-origin",
                                "lookupComplete": 20.0,
                                "sent": 35.0,
                                "flushMs": 5.0,
                            },
                        }
                    )

            # Hour 4: Traffic spike (60 disguised bot requests with no Sec-Fetch headers)
            for i in range(60):
                raw_rows.append(
                    {
                        "timestamp": base_ms + 4 * dq.HOUR_MS + i * 500,
                        "source": "prod",
                        "build": "aaa11111",
                        "name": "/library/work",
                        "status": 200,
                        "latencyMs": 55,
                        "outputLength": 12000,
                        "userAgent": "FakeCrawler/2.0",
                        "params": f"id=work-{i % 3}",
                        "extras": {"ui": "v2"},
                    }
                )

            # Hour 5: Latency + 5xx spike on new build
            for i in range(8):
                raw_rows.append(
                    {
                        "timestamp": base_ms + 5 * dq.HOUR_MS + i * 1000,
                        "source": "prod",
                        "build": "bbb22222",
                        "name": "/corpus/query",
                        "status": 500 if i < 4 else 200,
                        "latencyMs": 1200 + i * 50,
                        "outputLength": 65536,
                        "userAgent": "Mozilla/5.0 Chrome/130",
                        "params": "q=heavy-regex",
                        "extras": {
                            "ui": "v2",
                            "fetchMode": "cors",
                            "fetchSite": "same-origin",
                            "lookupComplete": 900.0,
                            "sent": 1150.0,
                            "flushMs": 50.0,
                        },
                    }
                )

            raw_path = root / "api.jsonl.gz"
            with gzip.open(raw_path, "wt", encoding="utf-8") as fh:
                for row in raw_rows:
                    fh.write(json.dumps(row) + "\n")

            parquet_dir = root / "parquet"
            empty_dir = root / "empty"
            telemetry_duckdb.rebuild_partition(
                "ApiCalls",
                [str(raw_path)],
                parquet_dir / "source=prod/ApiCalls/dt=2026-11-17/data.parquet",
            )
            con = telemetry_duckdb.connect_with_views(parquet_dir, empty_dir=empty_dir)
            try:
                start_ms = base_ms
                end_ms = base_ms + 6 * dq.HOUR_MS

                # Inspect the traffic spike slice (hour 4)
                bd = dq.query_inspector_breakdowns(
                    con,
                    ["prod"],
                    base_ms + 4 * dq.HOUR_MS,
                    base_ms + 5 * dq.HOUR_MS - 1,
                )
                self.assertEqual(
                    bd["by_user_agent"][0]["user_agent"], "FakeCrawler/2.0"
                )
                self.assertEqual(bd["by_user_agent"][0]["requests"], 60)
                self.assertEqual(bd["by_user_agent"][0]["no_sec_fetch_pct"], 100.0)

                # Inspect 5xx + min_latency + search filters
                summary = dq.query_inspector_summary(
                    con,
                    ["prod"],
                    start_ms,
                    end_ms,
                    status_filter="5xx",
                    min_latency_ms=1000,
                    search_text="heavy-regex",
                )
                self.assertEqual(summary["total_requests"], 4)
                self.assertEqual(summary["err_5xx"], 4)
                self.assertAlmostEqual(summary["avg_lookup_ms"], 900.0)
                self.assertAlmostEqual(summary["avg_ssr_ms"], 250.0)
                self.assertAlmostEqual(summary["avg_flush_ms"], 50.0)

                samples = dq.query_inspector_samples(
                    con,
                    ["prod"],
                    start_ms,
                    end_ms,
                    status_filter="5xx",
                    sort_by="latency_desc",
                )
                self.assertEqual(len(samples), 4)
                self.assertEqual(samples[0]["build"], "bbb22222")
                self.assertEqual(samples[0]["route"], "/corpus/query")
                self.assertGreaterEqual(
                    samples[0]["latency_ms"], samples[-1]["latency_ms"]
                )

                # ILIKE wildcards (% and _) are escaped literally
                wildcard_summary = dq.query_inspector_summary(
                    con,
                    ["prod"],
                    start_ms,
                    end_ms,
                    search_text="100%_literal",
                )
                self.assertEqual(wildcard_summary["total_requests"], 0)

                # Empty sources returns 0 cleanly
                empty_summary = dq.query_inspector_summary(con, [], start_ms, end_ms)
                self.assertEqual(empty_summary["total_requests"], 0)
            finally:
                con.close()

        # Delta prefs merge preserves concurrent on-disk edits
        merged, changed = dq.merge_archived_prefs(
            saved={"old-vm", "cli-archived"},
            prev_widget={"old-vm"},
            next_widget={"old-vm"},
        )
        self.assertEqual(merged, {"old-vm", "cli-archived"})
        self.assertFalse(changed)

        merged2, changed2 = dq.merge_archived_prefs(
            saved={"old-vm", "cli-archived"},
            prev_widget={"old-vm"},
            next_widget={"old-vm", "dev-old"},
        )
        self.assertEqual(merged2, {"old-vm", "cli-archived", "dev-old"})
        self.assertTrue(changed2)

        merged3, changed3 = dq.merge_archived_prefs(
            saved={"old-vm", "cli-archived"},
            prev_widget={"old-vm"},
            next_widget=set(),
        )
        self.assertEqual(merged3, {"cli-archived"})
        self.assertTrue(changed3)

        # Brush snapping aligns to full UTC bucket bounds, clamps to window, and rejects disjoint ranges
        t_win_start = 1794873600000  # 2026-11-17T00:00:00Z
        t_win_end = t_win_start + 6 * dq.HOUR_MS
        snapped = dq.snap_brush_range(
            t_win_start + 15 * 60_000,
            t_win_start + 75 * 60_000,
            "hour",
            t_win_start,
            t_win_end,
        )
        self.assertEqual(snapped, (t_win_start, t_win_start + 2 * dq.HOUR_MS - 1))
        self.assertIsNone(
            dq.snap_brush_range(
                t_win_start - 5 * dq.HOUR_MS,
                t_win_start - 3 * dq.HOUR_MS,
                "hour",
                t_win_start,
                t_win_end,
            )
        )


if __name__ == "__main__":
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(TelemetryDashboardSmoke)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    raise SystemExit(0 if result.wasSuccessful() else 1)
