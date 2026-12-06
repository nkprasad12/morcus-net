"""DuckDB Parquet builder, views loader, and query CLI for Telemetry v2."""

from __future__ import annotations

import argparse
import glob
import json
import os
import sys
import time
from pathlib import Path
from typing import Any

import duckdb

API_CALLS_COLUMNS: dict[str, str] = {
    "timestamp": "BIGINT",
    "source": "VARCHAR",
    "build": "VARCHAR",
    "name": "VARCHAR",
    "status": "INTEGER",
    "latencyMs": "DOUBLE",
    "inputLength": "BIGINT",
    "outputLength": "BIGINT",
    "userAgent": "VARCHAR",
    "params": "JSON",
    "extras": "JSON",
}

SERVER_HEALTH_COLUMNS: dict[str, str] = {
    "timestamp": "BIGINT",
    "source": "VARCHAR",
    "build": "VARCHAR",
    "bootId": "VARCHAR",
    "rss": "DOUBLE",
    "heapTotal": "DOUBLE",
    "heapUsed": "DOUBLE",
    "external": "DOUBLE",
    "arrayBuffers": "DOUBLE",
    "humanRequests": "BIGINT",
    "humanLatencyMs": "DOUBLE",
    "botRequests": "BIGINT",
    "botLatencyMs": "DOUBLE",
    "botHeavyRequests": "BIGINT",
    "botHeavyLatencyMs": "DOUBLE",
    "spoolBytes": "BIGINT",
    "spoolSegments": "BIGINT",
    "oldestPendingAgeSec": "BIGINT",
    "uploadFailures": "BIGINT",
    "droppedRows": "BIGINT",
    "corruptLines": "BIGINT",
}

COLLECTION_SCHEMAS: dict[str, dict[str, str]] = {
    "ApiCalls": API_CALLS_COLUMNS,
    "ServerHealth": SERVER_HEALTH_COLUMNS,
}

DEFAULT_VIEWS_SQL = Path(__file__).with_name("views.sql")


def _sql_columns_literal(columns: dict[str, str]) -> str:
    pairs = ", ".join(f"'{k}': '{v}'" for k, v in columns.items())
    return f"{{{pairs}}}"


def _sql_string_literal(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def _write_empty_parquet(
    con: duckdb.DuckDBPyConnection, collection: str, out_path: Path
) -> None:
    """Writes a 0-row typed Parquet file so views work when a collection is empty."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    cols = COLLECTION_SCHEMAS[collection]
    select_exprs = ", ".join(
        f'CAST(NULL AS {dtype}) AS "{name}"' for name, dtype in cols.items()
    )
    tmp_path = out_path.with_name(f"{out_path.name}.tmp-{os.getpid()}")
    try:
        con.execute(
            f"COPY (SELECT {select_exprs} WHERE FALSE) TO {_sql_string_literal(str(tmp_path))} (FORMAT PARQUET)"
        )
        os.replace(tmp_path, out_path)
    finally:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)


def rebuild_partition(
    collection: str,
    raw_files: list[str],
    out_parquet: Path,
    con: duckdb.DuckDBPyConnection | None = None,
) -> None:
    """Converts `raw_files` (.jsonl.gz) into an atomic Parquet file at `out_parquet`."""
    if collection not in COLLECTION_SCHEMAS:
        raise ValueError(f"Unsupported collection for Parquet: {collection}")
    if not raw_files:
        raise ValueError("raw_files must not be empty")

    own_con = con is None
    conn = duckdb.connect() if con is None else con
    try:
        out_parquet.parent.mkdir(parents=True, exist_ok=True)
        cols_sql = _sql_columns_literal(COLLECTION_SCHEMAS[collection])
        files_sql = ", ".join(_sql_string_literal(f) for f in sorted(raw_files))
        tmp_path = out_parquet.with_name(f"{out_parquet.name}.tmp-{os.getpid()}")
        try:
            conn.execute(
                f"""
                COPY (
                    SELECT * FROM read_json(
                        [{files_sql}],
                        format = 'newline_delimited',
                        compression = 'gzip',
                        union_by_name = true,
                        columns = {cols_sql}
                    )
                ) TO {_sql_string_literal(str(tmp_path))} (FORMAT PARQUET)
                """
            )
            os.replace(tmp_path, out_parquet)
        finally:
            if tmp_path.exists():
                tmp_path.unlink(missing_ok=True)
    finally:
        if own_con:
            conn.close()


def rebuild_from_plan(plan_path: Path) -> int:
    """Rebuilds all partitions listed in `plan_path` JSON."""
    with open(plan_path, "r", encoding="utf-8") as f:
        plan = json.load(f)
    partitions: list[dict[str, Any]] = plan.get("partitions", [])
    total = len(partitions)
    if total == 0:
        return 0
    con = duckdb.connect()
    last_log = time.monotonic()
    try:
        for idx, item in enumerate(partitions, start=1):
            rebuild_partition(
                collection=item["collection"],
                raw_files=item["files"],
                out_parquet=Path(item["outPath"]),
                con=con,
            )
            now = time.monotonic()
            if idx < total and (idx % 25 == 0 or now - last_log >= 2.0):
                last_log = now
                print(
                    f"[telemetry sync] Rebuilt {idx}/{total} Parquet partition(s)...",
                    flush=True,
                )
    finally:
        con.close()
    return total


def connect_with_views(
    parquet_dir: Path,
    empty_dir: Path | None = None,
    views_sql_path: Path = DEFAULT_VIEWS_SQL,
) -> duckdb.DuckDBPyConnection:
    """Opens an in-memory DuckDB connection and loads `views.sql` over `parquet_dir`."""
    con = duckdb.connect()
    fallback_root = empty_dir if empty_dir is not None else parquet_dir.parent / "empty"

    for collection, var_name in (
        ("ApiCalls", "api_calls_glob"),
        ("ServerHealth", "server_health_glob"),
    ):
        pattern = str(parquet_dir / "source=*" / collection / "dt=*" / "*.parquet")
        if glob.glob(pattern):
            con.execute(f"SET VARIABLE {var_name} = ?", [pattern])
        else:
            empty_path = (
                fallback_root
                / "source=__empty__"
                / collection
                / "dt=1970-01-01"
                / "empty.parquet"
            )
            _write_empty_parquet(con, collection, empty_path)
            con.execute(f"SET VARIABLE {var_name} = ?", [str(empty_path)])

    sql_text = views_sql_path.read_text(encoding="utf-8")
    con.execute(sql_text)
    return con


def query_sources(
    parquet_dir: Path, empty_dir: Path | None = None
) -> list[dict[str, Any]]:
    """Returns per-source row counts and newest ServerHealth / ApiCalls timestamps."""
    con = connect_with_views(parquet_dir, empty_dir=empty_dir)
    try:
        rows = con.execute(
            """
            WITH health AS (
                SELECT
                    source,
                    MAX(timestamp) AS newest_health_ms,
                    COUNT(*) AS health_rows
                FROM server_health
                WHERE source IS NOT NULL
                GROUP BY source
            ),
            api AS (
                SELECT
                    source,
                    MAX(timestamp) AS newest_api_ms,
                    COUNT(*) AS api_rows
                FROM api_calls
                WHERE source IS NOT NULL
                GROUP BY source
            )
            SELECT
                COALESCE(h.source, a.source) AS source,
                h.newest_health_ms,
                COALESCE(h.health_rows, 0) AS health_rows,
                a.newest_api_ms,
                COALESCE(a.api_rows, 0) AS api_rows
            FROM health h
            FULL OUTER JOIN api a ON h.source = a.source
            ORDER BY source
            """
        ).fetchall()
        return [
            {
                "source": r[0],
                "newestHealthMs": int(r[1]) if r[1] is not None else None,
                "healthRows": int(r[2]),
                "newestApiMs": int(r[3]) if r[3] is not None else None,
                "apiRows": int(r[4]),
            }
            for r in rows
        ]
    finally:
        con.close()


def _print_relation(rel: duckdb.DuckDBPyRelation | None) -> None:
    if rel is None:
        return
    cols = rel.columns
    rows = rel.fetchall()
    if not rows:
        print(f"(0 rows) columns: {', '.join(cols)}")
        return
    str_rows = [["" if v is None else str(v) for v in row] for row in rows]
    widths = [
        max(len(cols[i]), *(len(r[i]) for r in str_rows)) for i in range(len(cols))
    ]
    header = " | ".join(cols[i].ljust(widths[i]) for i in range(len(cols)))
    sep = "-+-".join("-" * widths[i] for i in range(len(cols)))
    print(header)
    print(sep)
    for r in str_rows:
        print(" | ".join(r[i].ljust(widths[i]) for i in range(len(cols))))
    print(f"({len(rows)} row(s))")


def run_query_cli(parquet_dir: Path, sql: str | None) -> int:
    con = connect_with_views(parquet_dir)
    try:
        if sql is not None:
            rel = con.sql(sql)
            _print_relation(rel)
            return 0

        print(
            "Connected to DuckDB telemetry views: api_calls, server_health, release_markers, restart_markers."
        )
        print("Enter SQL ending with ';' (or .quit to exit).")
        buffer: list[str] = []
        prompt = "duckdb> "
        while True:
            try:
                if sys.stdin.isatty():
                    line = input(prompt)
                else:
                    raw = sys.stdin.readline()
                    if not raw:
                        break
                    line = raw.rstrip("\r\n")
            except EOFError:
                break
            stripped = line.strip()
            if not buffer and stripped in {".quit", ".exit", "exit", "quit"}:
                break
            if not stripped and not buffer:
                continue
            buffer.append(line)
            joined = "\n".join(buffer)
            if joined.rstrip().endswith(";"):
                buffer.clear()
                prompt = "duckdb> "
                try:
                    stmt = joined.rstrip()[:-1].strip()
                    if stmt:
                        rel = con.sql(stmt)
                        _print_relation(rel)
                except Exception as exc:
                    print(f"SQL error: {exc}", file=sys.stderr)
            else:
                prompt = "   ...> "
        if buffer:
            stmt = "\n".join(buffer).strip().rstrip(";")
            if stmt:
                rel = con.sql(stmt)
                _print_relation(rel)
        return 0
    finally:
        con.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Morcus telemetry DuckDB helper")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_rebuild = sub.add_parser(
        "rebuild", help="Rebuild Parquet partitions from plan JSON"
    )
    p_rebuild.add_argument("--plan", type=Path, required=True)

    p_query = sub.add_parser("query", help="Run SQL or interactive DuckDB prompt")
    p_query.add_argument("--parquet-dir", type=Path, required=True)
    p_query.add_argument("--sql", type=str, default=None)

    p_sources = sub.add_parser("sources", help="Print JSON summary of sources")
    p_sources.add_argument("--parquet-dir", type=Path, required=True)

    args = parser.parse_args(argv)
    if args.cmd == "rebuild":
        count = rebuild_from_plan(args.plan)
        print(f"Rebuilt {count} Parquet partition(s).")
        return 0
    if args.cmd == "query":
        return run_query_cli(args.parquet_dir, args.sql)
    if args.cmd == "sources":
        print(json.dumps(query_sources(args.parquet_dir)))
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
