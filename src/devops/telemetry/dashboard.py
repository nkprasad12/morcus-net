import marimo

__generated_with = "0.25.2"
app = marimo.App(width="full")


@app.cell
def _():
    from datetime import datetime, timezone
    from html import escape as html_escape
    import os
    from pathlib import Path
    import sys
    import time

    import altair as alt
    import marimo as mo
    import pandas as pd

    alt.data_transformers.disable_max_rows()
    is_dark = mo.app_meta().theme == "dark"
    alt.theme.enable("dark" if is_dark else "default")

    _here = str(Path(__file__).resolve().parent)
    if _here not in sys.path:
        sys.path.insert(0, _here)

    import dashboard_queries as dq
    import source_picker as sp
    import telemetry_duckdb

    def utc_df(rows: list[dict[str, object]], *ts_cols: str) -> pd.DataFrame:
        df = pd.DataFrame(rows)
        if df.empty:
            return df
        for col in ts_cols:
            if col in df.columns:
                df[col] = pd.to_datetime(df[col], utc=True)
        if "bucket_ts" in df.columns and "bucket_end_ts" in df.columns:
            # Size bars to 88% of bucket width for crisp visual separation.
            df["bucket_bar_end_ts"] = (
                df["bucket_ts"] + (df["bucket_end_ts"] - df["bucket_ts"]) * 0.88
            )
        if "in_progress" in df.columns:
            df["bucket_status"] = df["in_progress"].map(
                lambda v: "in progress (partial)" if bool(v) else "complete"
            )
        return df

    def week_tick_values(df: pd.DataFrame) -> list[int] | None:
        if df.empty or "bucket_ts" not in df.columns:
            return None
        vals_set: set[int] = set()
        for ts in df["bucket_ts"].dropna():
            ts_val = pd.Timestamp(ts)
            if not pd.isna(ts_val) and isinstance(ts_val, pd.Timestamp):
                vals_set.add(int(ts_val.timestamp() * 1000))
        vals = sorted(vals_set)
        if len(vals) > 20:
            step = (len(vals) + 19) // 20
            vals = vals[::step]
        return vals or None

    def time_x(
        field: str,
        bucket: str,
        title: str = "Time (UTC)",
        tick_values: list[int] | None = None,
    ) -> alt.X:
        if bucket == "5min":
            axis = alt.Axis(format="%H:%M", tickCount="hour")
        elif bucket == "day":
            axis = alt.Axis(format="%a %b %d", tickCount="day")
        elif bucket == "week":
            axis = (
                alt.Axis(format="%b %d", values=tick_values)
                if tick_values
                else alt.Axis(format="%b %d", tickCount="week")
            )
        else:
            axis = alt.Axis(format="%b %d %H:00", tickCount=8)
        return alt.X(
            f"{field}:T",
            title=title,
            scale=alt.Scale(type="utc"),
            axis=axis,
        )

    def time_label_format(bucket: str) -> str:
        return "%b %d %H:%M UTC" if bucket in ("5min", "hour") else "%a %b %d, %Y"

    def add_time_label(
        df: pd.DataFrame,
        field: str,
        bucket: str,
        label_col: str = "_time_label",
    ) -> pd.DataFrame:
        # Format UTC bucket timestamps in Python rather than using Vega-Lite's
        # `formatType: "utc"` (which Vega-Lite doesn't support and renders as NaN).
        out = df.copy()
        if not out.empty and field in out.columns:
            out[label_col] = pd.to_datetime(out[field], utc=True).dt.strftime(
                time_label_format(bucket)
            )
        return out

    def vega_truthy(expr: str) -> str:
        # Marimo serializes Altair DataFrames as CSV where booleans arrive as "True"/"False" strings.
        return f"({expr} === true || {expr} === 'True' || {expr} === 'true')"

    def line_with_partial(
        df: pd.DataFrame,
        y_field: str,
        y_title: str,
        title: str,
        bucket: str,
        color_field: str | None = None,
        color_title: str = "",
        height: int = 320,
        faded_expr: str | None = None,
        extra_tooltips: list[alt.Tooltip] | None = None,
        fixed_color: str = "#2563eb",
        y_domain: tuple[float, float] | None = None,
    ):
        df = add_time_label(df, "bucket_ts", bucket)
        tooltips: list[alt.Tooltip] = [alt.Tooltip("_time_label:N", title="Bucket")]
        if color_field:
            tooltips.append(
                alt.Tooltip(f"{color_field}:N", title=color_title or color_field)
            )
        tooltips.append(alt.Tooltip(f"{y_field}:Q", title=y_title))
        if "bucket_status" in df.columns:
            tooltips.append(alt.Tooltip("bucket_status:N", title="Status"))
        if extra_tooltips:
            tooltips.extend(extra_tooltips)

        color_enc = (
            alt.Color(
                f"{color_field}:N",
                title=color_title,
                legend=alt.Legend(symbolOpacity=1.0),
            )
            if color_field
            else alt.value(fixed_color)
        )
        color_enc_no_legend = (
            alt.Color(f"{color_field}:N", legend=None)
            if color_field
            else alt.value(fixed_color)
        )
        point_fade_filter = faded_expr or vega_truthy("datum.in_progress")
        w_ticks = week_tick_values(df) if bucket == "week" else None
        y_enc = (
            alt.Y(
                f"{y_field}:Q",
                title=y_title,
                scale=alt.Scale(domain=list(y_domain)),
            )
            if y_domain is not None
            else alt.Y(f"{y_field}:Q", title=y_title)
        )

        complete_df = df.loc[~df["in_progress"]] if "in_progress" in df.columns else df
        has_partial = "in_progress" in df.columns and bool(df["in_progress"].any())

        layers = []
        legend_assigned = False
        if not complete_df.empty:
            line_layer = (
                alt.Chart(complete_df)
                .mark_line()
                .encode(
                    x=time_x("bucket_ts", bucket, tick_values=w_ticks),
                    y=y_enc,
                    color=color_enc,
                )
            )
            layers.append(line_layer)
            legend_assigned = True

        if has_partial:
            # Connect the last complete bucket to the in-progress bucket with a dashed tail.
            if color_field:
                tail_parts = []
                for _, grp in df.groupby(color_field, sort=False):
                    comp = grp.loc[~grp["in_progress"]].sort_values(by="bucket_ts")
                    part = grp.loc[grp["in_progress"]].sort_values(by="bucket_ts")
                    if not part.empty:
                        tail = (
                            pd.concat([comp.tail(1), part]) if not comp.empty else part
                        )
                        tail_parts.append(tail)
                tail_df = (
                    pd.concat(tail_parts, ignore_index=True)
                    if tail_parts
                    else pd.DataFrame()
                )
            else:
                comp = complete_df.sort_values(by="bucket_ts")
                part = df.loc[df["in_progress"]].sort_values(by="bucket_ts")
                tail_df = (
                    pd.concat([comp.tail(1), part], ignore_index=True)
                    if not comp.empty
                    else part
                )
            if not tail_df.empty and len(tail_df) >= 2:
                tail_layer = (
                    alt.Chart(tail_df)
                    .mark_line(strokeDash=[5, 4], opacity=0.55)
                    .encode(
                        x=time_x("bucket_ts", bucket, tick_values=w_ticks),
                        y=y_enc,
                        color=color_enc_no_legend if legend_assigned else color_enc,
                    )
                )
                layers.append(tail_layer)
                legend_assigned = True

        pt_base = alt.Chart(df)
        pt_x = time_x("bucket_ts", bucket, tick_values=w_ticks)
        layers.append(
            pt_base.transform_filter(f"!({point_fade_filter})")
            .mark_point(filled=True, size=48)
            .encode(
                x=pt_x,
                y=y_enc,
                color=color_enc_no_legend if legend_assigned else color_enc,
                tooltip=tooltips,
            )
        )
        layers.append(
            pt_base.transform_filter(point_fade_filter)
            .mark_point(filled=True, size=48, opacity=0.28)
            .encode(
                x=pt_x,
                y=y_enc,
                color=color_enc_no_legend,
                tooltip=tooltips,
            )
        )
        return alt.layer(*layers).properties(
            title=title, height=height, width="container"
        )

    def bar_chart(
        df: pd.DataFrame,
        y_field: str,
        color_field: str,
        y_title: str,
        color_title: str,
        title: str,
        bucket: str,
        height: int = 260,
        faded_expr: str | None = None,
        extra_tooltips: list[alt.Tooltip] | None = None,
    ):
        df = add_time_label(df, "bucket_ts", bucket)
        tooltips: list[alt.Tooltip] = [
            alt.Tooltip("_time_label:N", title="Bucket"),
            alt.Tooltip(f"{color_field}:N", title=color_title),
            alt.Tooltip(f"{y_field}:Q", title=y_title),
        ]
        if "bucket_status" in df.columns:
            tooltips.append(alt.Tooltip("bucket_status:N", title="Status"))
        if extra_tooltips:
            tooltips.extend(extra_tooltips)
        fade_filter = faded_expr or vega_truthy("datum.in_progress")
        w_ticks = week_tick_values(df) if bucket == "week" else None
        base = alt.Chart(df).transform_stack(
            stack=y_field,
            groupby=["bucket_ts"],
            sort=[alt.SortField(color_field)],
            as_=["_y0", "_y1"],
        )
        common_enc = {
            "x": time_x("bucket_ts", bucket, tick_values=w_ticks),
            "x2": "bucket_bar_end_ts:T",
            "y": alt.Y("_y1:Q", title=y_title),
            "y2": "_y0:Q",
            "tooltip": tooltips,
        }
        solid_layer = (
            base.transform_filter(f"!({fade_filter})")
            .mark_rect()
            .encode(
                **common_enc,
                color=alt.Color(
                    f"{color_field}:N",
                    title=color_title,
                    legend=alt.Legend(symbolOpacity=1.0),
                ),
            )
        )
        faded_layer = (
            base.transform_filter(fade_filter)
            .mark_rect(
                opacity=0.35, stroke="#64748b", strokeDash=[4, 3], strokeWidth=0.8
            )
            .encode(
                **common_enc,
                color=alt.Color(f"{color_field}:N", legend=None),
            )
        )
        return alt.layer(solid_layer, faded_layer).properties(
            title=title, height=height, width="container"
        )

    def layout_source_panels(panels: list[tuple[str, object]]):
        """Renders a single source directly, or 2+ sources in a 2-up side-by-side grid."""
        if len(panels) == 1:
            return panels[0][1]
        cards = [
            mo.vstack([mo.md(f"### `{src}`"), content], gap=0.25)
            for src, content in panels
        ]
        rows = [
            mo.hstack(cards[i : i + 2], widths="equal", gap=1)
            for i in range(0, len(cards), 2)
        ]
        return mo.vstack(rows, gap=1)

    return (
        Path,
        add_time_label,
        alt,
        bar_chart,
        datetime,
        dq,
        html_escape,
        is_dark,
        layout_source_panels,
        line_with_partial,
        mo,
        os,
        pd,
        sp,
        telemetry_duckdb,
        time,
        time_x,
        timezone,
        utc_df,
        vega_truthy,
        week_tick_values,
    )


@app.cell
def _(Path, dq, mo, os, telemetry_duckdb):
    parquet_dir = Path(
        os.environ.get("TELEMETRY_PARQUET_DIR", ".cache/telemetry/parquet")
    )
    prefs_path = Path(
        os.environ.get(
            "TELEMETRY_SOURCE_PREFS_PATH",
            str(parquet_dir.parent / "source_prefs.json"),
        )
    )
    con = telemetry_duckdb.connect_with_views(parquet_dir)
    filter_options = dq.list_filter_options(con)
    initial_archived = dq.load_source_prefs(prefs_path)
    get_brush, set_brush = mo.state(None)
    last_brush: dict[str, object] = {"v": None}
    mo.md(f"# Morcus Net Telemetry\nLocal Parquet cache: `{parquet_dir}`")
    return (
        con,
        filter_options,
        get_brush,
        initial_archived,
        last_brush,
        parquet_dir,
        prefs_path,
        set_brush,
    )


@app.cell
def _(datetime, dq, filter_options, initial_archived, mo, os, sp, time, timezone):
    now_ms = int(os.environ.get("TELEMETRY_NOW_MS", str(int(time.time() * 1000))))
    all_sources = filter_options["sources"] or [filter_options["default_source"]]
    routes = filter_options["routes"]

    _active_sources = [s for s in all_sources if s not in initial_archived]
    _default_source = (
        "prod"
        if "prod" in _active_sources
        else (
            _active_sources[0]
            if _active_sources
            else ("prod" if "prod" in all_sources else all_sources[0])
        )
    )
    source_picker = mo.ui.anywidget(
        sp.SourcePickerWidget(
            sources=list(all_sources),
            selected=[_default_source],
            archived=sorted(initial_archived),
        )
    )
    get_archived_state, set_archived_state = mo.state(frozenset(initial_archived))
    get_selected_state, set_selected_state = mo.state((_default_source,))
    prev_widget_archived = {"value": set(initial_archived)}
    preset_options = {label: key for key, (label, _) in dq.TIME_PRESETS.items()}
    default_preset = os.environ.get("TELEMETRY_DEFAULT_PRESET", "Last 7d")
    preset_dropdown = mo.ui.dropdown(
        options=preset_options,
        value=default_preset if default_preset in preset_options else "Last 7d",
        label="Window",
    )
    routes_multiselect = mo.ui.multiselect(
        options=routes,
        value=[],
        label="Routes (empty = all)",
    )
    min_count_input = mo.ui.number(
        start=1,
        stop=1000,
        step=1,
        value=dq.DEFAULT_LOW_COUNT_THRESHOLD,
        label="Low-count fade (<)",
    )

    default_end_date = datetime.fromtimestamp(now_ms / 1000, tz=timezone.utc).date()
    default_start_date = datetime.fromtimestamp(
        (now_ms - 7 * dq.DAY_MS) / 1000, tz=timezone.utc
    ).date()
    start_override = os.environ.get("TELEMETRY_DEFAULT_START_DATE")
    end_override = os.environ.get("TELEMETRY_DEFAULT_END_DATE")
    if start_override:
        default_start_date = datetime.strptime(start_override, "%Y-%m-%d").date()
    if end_override:
        default_end_date = datetime.strptime(end_override, "%Y-%m-%d").date()
    custom_start_date = mo.ui.date(value=default_start_date, label="From (UTC)")
    custom_end_date = mo.ui.date(value=default_end_date, label="To (UTC)")
    return (
        all_sources,
        custom_end_date,
        custom_start_date,
        get_archived_state,
        get_selected_state,
        min_count_input,
        now_ms,
        preset_dropdown,
        prev_widget_archived,
        routes_multiselect,
        set_archived_state,
        set_selected_state,
        source_picker,
    )


@app.cell
def _(
    all_sources,
    dq,
    get_archived_state,
    get_selected_state,
    prefs_path,
    prev_widget_archived,
    set_archived_state,
    set_selected_state,
    source_picker,
):
    _picker_val = source_picker.value or {}
    _raw_archived = _picker_val.get("archived") or []
    _cur_widget_archived = {str(s) for s in _raw_archived if isinstance(s, str) and s}
    _saved_archived = dq.load_source_prefs(prefs_path)
    _merged_archived, _prefs_changed = dq.merge_archived_prefs(
        _saved_archived, prev_widget_archived["value"], _cur_widget_archived
    )
    prev_widget_archived["value"] = _cur_widget_archived
    if _prefs_changed:
        dq.save_source_prefs(prefs_path, _merged_archived)
    _next_archived_frozen = frozenset(_merged_archived)
    if _next_archived_frozen != get_archived_state():
        set_archived_state(_next_archived_frozen)

    _raw_selected = _picker_val.get("selected") or []
    _next_selected = tuple(
        str(s) for s in _raw_selected if isinstance(s, str) and s
    ) or (all_sources[0] if all_sources else "prod",)
    if _next_selected != get_selected_state():
        set_selected_state(_next_selected)
    return ()


@app.cell
def _(get_archived_state):
    archived_set = set(get_archived_state())
    return (archived_set,)


@app.cell
def _(get_selected_state):
    selected_sources = list(get_selected_state())
    selected_source = selected_sources[0]
    return selected_source, selected_sources


@app.cell
def _(
    custom_end_date,
    custom_start_date,
    datetime,
    dq,
    mo,
    now_ms,
    preset_dropdown,
    timezone,
):
    _preset = preset_dropdown.value or "7d"
    _c_start_ms = None
    _c_end_ms = None
    if _preset == "custom" and custom_start_date.value and custom_end_date.value:
        _s_dt = datetime.combine(
            custom_start_date.value, datetime.min.time(), tzinfo=timezone.utc
        )
        _e_dt = datetime.combine(
            custom_end_date.value, datetime.max.time(), tzinfo=timezone.utc
        )
        _c_start_ms = int(_s_dt.timestamp() * 1000)
        _c_end_ms = int(_e_dt.timestamp() * 1000)

    if _c_start_ms is not None and _c_end_ms is not None and _c_start_ms > _c_end_ms:
        _raw_start_ms, _raw_end_ms = dq.resolve_window_bounds("7d", now_ms=now_ms)
    else:
        _raw_start_ms, _raw_end_ms = dq.resolve_window_bounds(
            _preset, now_ms=now_ms, custom_start_ms=_c_start_ms, custom_end_ms=_c_end_ms
        )
    allowed = dq.allowed_buckets(max(0, _raw_end_ms - _raw_start_ms))
    bucket_dropdown = mo.ui.dropdown(
        options=["auto", *allowed],
        value="auto",
        label="Bucket",
    )
    return (bucket_dropdown,)


@app.cell
def _(
    bucket_dropdown,
    custom_end_date,
    custom_start_date,
    datetime,
    dq,
    min_count_input,
    now_ms,
    preset_dropdown,
    routes_multiselect,
    timezone,
):
    selected_preset = preset_dropdown.value or "7d"
    requested_bucket = bucket_dropdown.value or "auto"
    selected_routes = list(routes_multiselect.value or [])
    low_count_threshold = int(min_count_input.value or dq.DEFAULT_LOW_COUNT_THRESHOLD)

    c_start_ms = None
    c_end_ms = None
    if (
        selected_preset == "custom"
        and custom_start_date.value
        and custom_end_date.value
    ):
        s_dt = datetime.combine(
            custom_start_date.value, datetime.min.time(), tzinfo=timezone.utc
        )
        e_dt = datetime.combine(
            custom_end_date.value, datetime.max.time(), tzinfo=timezone.utc
        )
        c_start_ms = int(s_dt.timestamp() * 1000)
        c_end_ms = int(e_dt.timestamp() * 1000)

    range_error: str | None = None
    if c_start_ms is not None and c_end_ms is not None and c_start_ms > c_end_ms:
        range_error = (
            f"Custom start date ({custom_start_date.value}) must be on or before "
            f"end date ({custom_end_date.value})."
        )
        start_ms, end_ms, bucket = dq.resolve_window(
            "7d", now_ms=now_ms, requested_bucket=requested_bucket
        )
    else:
        start_ms, end_ms, bucket = dq.resolve_window(
            selected_preset,
            now_ms=now_ms,
            custom_start_ms=c_start_ms,
            custom_end_ms=c_end_ms,
            requested_bucket=requested_bucket,
        )
    return (
        bucket,
        end_ms,
        low_count_threshold,
        range_error,
        selected_routes,
        start_ms,
    )


@app.cell
def _(
    add_time_label,
    alt,
    bucket,
    con,
    dq,
    end_ms,
    last_brush,
    mo,
    pd,
    range_error,
    selected_source,
    selected_sources,
    set_brush,
    start_ms,
    time_x,
    utc_df,
):
    releases_by_source = {
        src: (
            pd.DataFrame()
            if range_error
            else utc_df(dq.query_release_markers(con, src, start_ms, end_ms), "ts")
        )
        for src in selected_sources
    }
    restarts_by_source = {
        src: (
            pd.DataFrame()
            if range_error
            else utc_df(dq.query_restart_markers(con, src, start_ms, end_ms), "ts")
        )
        for src in selected_sources
    }
    releases_df = releases_by_source[selected_source]
    restarts_df = restarts_by_source[selected_source]

    def add_markers(
        base_chart,
        include_restarts: bool = False,
        tick_values: list[int] | None = None,
        source: str | None = None,
    ):
        src = source or selected_source
        rel_df = releases_by_source.get(src, pd.DataFrame())
        rst_df = restarts_by_source.get(src, pd.DataFrame())
        w_ticks = tick_values if bucket == "week" else None
        layers = [base_chart]
        if not rel_df.empty:
            rel_layer = (
                alt.Chart(add_time_label(rel_df, "ts", "hour"))
                .mark_rule(color="#d97706", strokeDash=[5, 4], strokeWidth=1.5)
                .encode(
                    x=time_x("ts", bucket, tick_values=w_ticks),
                    tooltip=[
                        alt.Tooltip("_time_label:N", title="Release time"),
                        alt.Tooltip("short_build:N", title="Build"),
                        alt.Tooltip("prev_build:N", title="Prev build"),
                    ],
                )
            )
            layers.append(rel_layer)
        if include_restarts and not rst_df.empty:
            rst_layer = (
                alt.Chart(add_time_label(rst_df, "ts", "hour"))
                .mark_rule(color="#dc2626", strokeDash=[2, 3], strokeWidth=1.5)
                .encode(
                    x=time_x("ts", bucket, tick_values=w_ticks),
                    tooltip=[
                        alt.Tooltip("_time_label:N", title="Restart time"),
                        alt.Tooltip("boot_id:N", title="Boot ID"),
                        alt.Tooltip("prev_boot_id:N", title="Prev boot ID"),
                    ],
                )
            )
            layers.append(rst_layer)
        return alt.layer(*layers) if len(layers) > 1 else base_chart

    def _parse_brush_ms(val: object) -> int | None:
        if isinstance(val, (int, float)):
            return int(val)
        if isinstance(val, str):
            try:
                return int(pd.Timestamp(val, tz="UTC").timestamp() * 1000)
            except ValueError:
                return None
        return None

    def brushable_chart(
        chart,
        *,
        source: str,
        route: str | None = None,
    ):
        """Wraps an Altair chart with an x-axis drag brush that opens the drill-down."""
        brush = alt.selection_interval(encodings=["x"], name="time_brush")
        chart_with_brush = chart.add_params(brush)
        holder: dict[str, object] = {}

        def _on_change(_val: object) -> None:
            widget = holder.get("w")
            if widget is None:
                return
            sel = getattr(widget, "selections", None)
            if not isinstance(sel, dict):
                return
            tb = sel.get("time_brush")
            if not isinstance(tb, dict):
                return
            if not tb:
                if last_brush["v"] is not None:
                    last_brush["v"] = None
                    set_brush(None)
                return
            for bounds in tb.values():
                if isinstance(bounds, (list, tuple)) and len(bounds) == 2:
                    t0 = _parse_brush_ms(bounds[0])
                    t1 = _parse_brush_ms(bounds[1])
                    if t0 is not None and t1 is not None:
                        snapped = dq.snap_brush_range(t0, t1, bucket, start_ms, end_ms)
                        if snapped is None:
                            return
                        lo, hi = snapped
                        next_brush = {
                            "source": source,
                            "route": route,
                            "start_ms": lo,
                            "end_ms": hi,
                        }
                        if next_brush != last_brush["v"]:
                            last_brush["v"] = next_brush
                            set_brush(next_brush)
                        return

        widget = mo.ui.altair_chart(
            chart_with_brush,
            chart_selection=False,
            legend_selection=False,
            on_change=_on_change,
        )
        holder["w"] = widget
        return widget

    return (
        add_markers,
        brushable_chart,
        releases_by_source,
        releases_df,
        restarts_by_source,
        restarts_df,
    )


@app.cell
def _(
    add_markers,
    alt,
    brushable_chart,
    bucket,
    con,
    dq,
    end_ms,
    layout_source_panels,
    line_with_partial,
    mo,
    range_error,
    releases_by_source,
    restarts_by_source,
    selected_sources,
    start_ms,
    utc_df,
    week_tick_values,
):
    resources_chart = None
    if range_error:
        resources_tab = mo.callout(mo.md(range_error), kind="warn")
    else:
        mem_cols = [
            "rss_mib",
            "heap_used_mib",
            "heap_total_mib",
            "external_mib",
            "array_buffers_mib",
        ]
        rows_by_src = {
            src: dq.query_resources(con, src, start_ms, end_ms, bucket)
            for src in selected_sources
        }
        shared_y_domain: tuple[float, float] | None = None
        if len(selected_sources) > 1:
            max_mib = 0.0
            for _rlist in rows_by_src.values():
                for _row in _rlist:
                    for _col in mem_cols:
                        _val = _row.get(_col)
                        if _val is not None and float(_val) > max_mib:
                            max_mib = float(_val)
            if max_mib > 0:
                shared_y_domain = (0.0, round(max_mib * 1.05, 1))

        res_panels: list[tuple[str, object]] = []
        for _src in selected_sources:
            res_rows = rows_by_src[_src]
            if not res_rows:
                res_panels.append(
                    (
                        _src,
                        mo.callout(
                            mo.md(
                                "No `ServerHealth` memory rows in the selected window."
                            ),
                            kind="neutral",
                        ),
                    )
                )
                continue
            res_df = utc_df(res_rows, "bucket_ts", "bucket_end_ts")
            res_long = res_df.melt(
                id_vars=["bucket_ts", "in_progress", "bucket_status", "sample_count"],
                value_vars=mem_cols,
                var_name="metric",
                value_name="mib",
            )
            res_chart = line_with_partial(
                res_long,
                y_field="mib",
                y_title="Memory (MiB)",
                title="Process Memory (MiB) — dashed tail = in progress, orange = release, red = restart",
                bucket=bucket,
                color_field="metric",
                color_title="Metric",
                height=360 if len(selected_sources) == 1 else 320,
                extra_tooltips=[alt.Tooltip("sample_count:Q", title="Samples")],
                y_domain=shared_y_domain,
            )
            layered_res = add_markers(
                res_chart,
                include_restarts=True,
                tick_values=week_tick_values(res_df) if bucket == "week" else None,
                source=_src,
            )
            if resources_chart is None:
                resources_chart = layered_res
            n_rel = len(releases_by_source.get(_src, []))
            n_rst = len(restarts_by_source.get(_src, []))
            res_panels.append(
                (
                    _src,
                    mo.vstack(
                        [
                            brushable_chart(layered_res, source=_src),
                            mo.md(
                                f"Markers in window: **{n_rel}** release(s), **{n_rst}** restart(s)."
                            ),
                        ]
                    ),
                )
            )
        resources_tab = layout_source_panels(res_panels)
    return resources_chart, resources_tab


@app.cell
def _(
    add_markers,
    alt,
    brushable_chart,
    bucket,
    con,
    dq,
    end_ms,
    layout_source_panels,
    line_with_partial,
    low_count_threshold,
    mo,
    range_error,
    selected_routes,
    selected_sources,
    start_ms,
    utc_df,
    vega_truthy,
    week_tick_values,
):
    latency_sample_chart = None
    if range_error:
        latency_tab = mo.callout(mo.md(range_error), kind="warn")
    else:
        lat_rows_by_src = {
            src: dq.query_latency(
                con,
                src,
                start_ms,
                end_ms,
                bucket,
                routes=selected_routes or None,
                min_count=low_count_threshold,
            )
            for src in selected_sources
        }
        all_lat_routes = sorted(
            {
                str(r["name"])
                for rlist in lat_rows_by_src.values()
                for r in rlist
                if r.get("name") is not None
            }
        )
        route_y_domains: dict[str, tuple[float, float]] = {}
        if len(selected_sources) > 1:
            for route_name in all_lat_routes:
                max_ms = 0.0
                fallback_max_ms = 0.0
                for _rlist in lat_rows_by_src.values():
                    for _r in _rlist:
                        if str(_r.get("name")) != route_name:
                            continue
                        _is_faded = bool(_r.get("low_count")) or bool(
                            _r.get("in_progress")
                        )
                        for _col in ("p50_ms", "p90_ms", "p99_ms"):
                            _val = _r.get(_col)
                            if _val is not None:
                                _fval = float(_val)
                                if _fval > fallback_max_ms:
                                    fallback_max_ms = _fval
                                if not _is_faded and _fval > max_ms:
                                    max_ms = _fval
                _effective_max = max_ms if max_ms > 0 else fallback_max_ms
                if _effective_max >= 0.1:
                    route_y_domains[route_name] = (0.0, round(_effective_max * 1.05, 1))

        lat_fade = (
            f"({vega_truthy('datum.low_count')} || {vega_truthy('datum.in_progress')})"
        )
        lat_panels: list[tuple[str, object]] = []
        for _src in selected_sources:
            lat_rows = lat_rows_by_src[_src]
            if not lat_rows:
                lat_panels.append(
                    (
                        _src,
                        mo.callout(
                            mo.md(
                                "No `ApiCalls` latency rows matching the current filters."
                            ),
                            kind="neutral",
                        ),
                    )
                )
                continue
            lat_df = utc_df(lat_rows, "bucket_ts", "bucket_end_ts").rename(
                columns={"p50_ms": "p50", "p90_ms": "p90", "p99_ms": "p99"}
            )
            lat_df["sample_size"] = lat_df["request_count"].map(
                lambda n: f"n = {int(n)} requests"
            )
            lat_long = lat_df.melt(
                id_vars=[
                    "bucket_ts",
                    "in_progress",
                    "bucket_status",
                    "name",
                    "sample_size",
                    "low_count",
                ],
                value_vars=["p50", "p90", "p99"],
                var_name="percentile",
                value_name="latency_ms",
            )
            src_routes = (
                all_lat_routes
                if len(selected_sources) > 1
                else sorted(lat_df["name"].unique())
            )
            route_cards = []
            for route_name in src_routes:
                sub_df = lat_long[lat_long["name"] == route_name]
                if sub_df.empty:
                    route_cards.append(
                        mo.callout(
                            mo.md(f"No `{route_name}` latency rows in window."),
                            kind="neutral",
                        )
                    )
                    continue
                route_lat_chart = line_with_partial(
                    sub_df,
                    y_field="latency_ms",
                    y_title="Latency (ms)",
                    title=f"{route_name} (p50 / p90 / p99)",
                    bucket=bucket,
                    color_field="percentile",
                    color_title="Percentile",
                    height=200,
                    faded_expr=lat_fade,
                    extra_tooltips=[
                        alt.Tooltip("sample_size:N", title="Sample size"),
                        alt.Tooltip("low_count:N", title="Low count"),
                    ],
                    y_domain=route_y_domains.get(route_name),
                )
                layered_lat = add_markers(
                    route_lat_chart,
                    tick_values=week_tick_values(sub_df) if bucket == "week" else None,
                    source=_src,
                )
                if latency_sample_chart is None:
                    latency_sample_chart = layered_lat
                route_cards.append(
                    brushable_chart(layered_lat, source=_src, route=route_name)
                )

            if len(selected_sources) == 1:
                grid_rows = [
                    mo.hstack(route_cards[i : i + 2], widths="equal", gap=1)
                    for i in range(0, len(route_cards), 2)
                ]
                lat_panels.append((_src, mo.vstack(grid_rows)))
            else:
                lat_panels.append((_src, mo.vstack(route_cards)))

        if not any(lat_rows_by_src.values()):
            latency_tab = mo.callout(
                mo.md("No `ApiCalls` latency rows matching the current filters."),
                kind="neutral",
            )
        else:
            latency_tab = mo.vstack(
                [
                    mo.md(
                        f"Latency excludes aborted requests. Points with `< {low_count_threshold}` requests or in-progress buckets are faded; hover a point to see its request count."
                    ),
                    layout_source_panels(lat_panels),
                ]
            )
    return latency_sample_chart, latency_tab


@app.cell
def _(
    add_markers,
    alt,
    bar_chart,
    brushable_chart,
    bucket,
    con,
    dq,
    end_ms,
    is_dark,
    layout_source_panels,
    low_count_threshold,
    mo,
    pd,
    range_error,
    selected_routes,
    selected_sources,
    start_ms,
    time_x,
    utc_df,
    vega_truthy,
    week_tick_values,
):
    traffic_people_vs_bots_chart = None
    if range_error:
        traffic_tab = mo.callout(mo.md(range_error), kind="warn")
    else:
        cat_specs = [
            ("human", "human_share", "Human", 0),
            ("bot_light", "bot_light_share", "Bot (light)", 1),
            ("bot_heavy", "bot_heavy_share", "Bot (heavy)", 2),
        ]
        cat_domain = ["Human", "Bot (light)", "Bot (heavy)"]
        # Distinct blue for Human; two shades of rose for Bot (light) / Bot (heavy).
        cat_range = ["#2563eb", "#fb7185", "#9f1239"]
        fmt = "%b %d %H:%M UTC" if bucket in ("5min", "hour") else "%a %b %d, %Y"
        fade_filter = (
            f"({vega_truthy('datum.low_count')} || {vega_truthy('datum.in_progress')})"
        )
        bot_tooltips = [
            alt.Tooltip("bucket_label:N", title="Bucket"),
            alt.Tooltip("hover_text:N", title="Share"),
            alt.Tooltip("bucket_note:N", title="Status"),
        ]
        color_enc = alt.Color(
            "category:N",
            title="Traffic class",
            scale=alt.Scale(domain=cat_domain, range=cat_range),
            legend=alt.Legend(symbolOpacity=1.0),
        )
        color_enc_faded = alt.Color(
            "category:N",
            title="Traffic class",
            scale=alt.Scale(domain=cat_domain, range=cat_range),
            legend=None,
        )
        veil_color = "#18181b" if is_dark else "#ffffff"

        traffic_panels: list[tuple[str, object]] = []
        for _src in selected_sources:
            route_rows = dq.query_traffic_by_route(
                con,
                _src,
                start_ms,
                end_ms,
                bucket,
                routes=selected_routes or None,
            )
            bot_rows = dq.query_traffic_people_vs_bots(
                con,
                _src,
                start_ms,
                end_ms,
                bucket,
                min_count=low_count_threshold,
            )
            parts = []
            if route_rows:
                route_df = utc_df(route_rows, "bucket_ts", "bucket_end_ts")
                route_chart = bar_chart(
                    route_df,
                    y_field="request_count",
                    color_field="name",
                    y_title="Human requests",
                    color_title="Route",
                    title="Human Traffic by Route (ApiCalls) — faded final bar = in progress",
                    bucket=bucket,
                    height=300,
                )
                parts.append(
                    brushable_chart(
                        add_markers(
                            route_chart,
                            tick_values=(
                                week_tick_values(route_df) if bucket == "week" else None
                            ),
                            source=_src,
                        ),
                        source=_src,
                    )
                )
            else:
                parts.append(
                    mo.callout(
                        mo.md("No `ApiCalls` traffic in window."), kind="neutral"
                    )
                )

            bot_wide = (
                utc_df(bot_rows, "bucket_ts", "bucket_end_ts") if bot_rows else None
            )
            if bot_wide is not None and not bot_wide.empty:
                bot_wide = bot_wide.loc[bot_wide["total_requests"] > 0].copy()

            if bot_wide is not None and not bot_wide.empty:
                min_ts = bot_wide["bucket_ts"].min()
                max_ts = bot_wide["bucket_ts"].max()
                if len(bot_wide) >= 2:
                    half = (bot_wide["bucket_end_ts"] - bot_wide["bucket_ts"]) / 2
                    bot_wide["fade_start_ts"] = (bot_wide["bucket_ts"] - half).clip(
                        lower=min_ts
                    )
                    bot_wide["fade_end_ts"] = (bot_wide["bucket_ts"] + half).clip(
                        upper=max_ts
                    )
                else:
                    bot_wide["fade_start_ts"] = bot_wide["bucket_ts"]
                    bot_wide["fade_end_ts"] = bot_wide["bucket_bar_end_ts"]

                bot_wide["fade_zero"] = 0.0
                bot_wide["fade_one"] = 1.0
                long_rows = []
                for row in bot_wide.to_dict("records"):
                    total = int(row["total_requests"])
                    is_part = bool(row["in_progress"])
                    is_low = bool(row["low_count"])
                    if is_part and is_low:
                        note = f"in progress · low volume (< {low_count_threshold})"
                    elif is_part:
                        note = "in progress (partial)"
                    elif is_low:
                        note = f"low volume (< {low_count_threshold})"
                    else:
                        note = "complete"
                    bucket_label = row["bucket_ts"].strftime(fmt)
                    for cnt_col, share_col, label, order_idx in cat_specs:
                        cnt = int(row[cnt_col])
                        share = float(row[share_col])
                        pct = round(share * 100)
                        long_rows.append(
                            {
                                "bucket_ts": row["bucket_ts"],
                                "fade_start_ts": row["fade_start_ts"],
                                "fade_end_ts": row["fade_end_ts"],
                                "in_progress": is_part,
                                "low_count": is_low,
                                "bucket_label": bucket_label,
                                "bucket_note": note,
                                "category": label,
                                "stack_order": order_idx,
                                "share": share,
                                "hover_text": f"{label} {pct}% · {cnt:,} of {total:,} requests",
                            }
                        )
                bot_long = pd.DataFrame(long_rows)
                w_ticks = week_tick_values(bot_long) if bucket == "week" else None

                if len(bot_wide) >= 2:
                    area_layer = (
                        alt.Chart(bot_long)
                        .mark_area(opacity=0.92)
                        .encode(
                            x=time_x("bucket_ts", bucket, tick_values=w_ticks),
                            y=alt.Y(
                                "share:Q",
                                stack="normalize",
                                axis=alt.Axis(format=".0%"),
                                title="Share of requests",
                            ),
                            color=color_enc,
                            order=alt.Order("stack_order:Q"),
                            tooltip=bot_tooltips,
                        )
                    )
                    fade_veil_layer = (
                        alt.Chart(bot_wide)
                        .transform_filter(fade_filter)
                        .mark_rect(fill=veil_color, opacity=0.65)
                        .encode(
                            x=time_x("fade_start_ts", bucket, tick_values=w_ticks),
                            x2="fade_end_ts:T",
                            y=alt.Y(
                                "fade_one:Q",
                                axis=alt.Axis(format=".0%"),
                                title="Share of requests",
                            ),
                            y2="fade_zero:Q",
                        )
                    )
                    hover_hit_layer = (
                        alt.Chart(bot_long)
                        .transform_stack(
                            stack="share",
                            groupby=["bucket_ts"],
                            sort=[alt.SortField("stack_order")],
                            offset="normalize",
                            as_=["_y0", "_y1"],
                        )
                        .mark_rect(fill=veil_color, opacity=0.001)
                        .encode(
                            x=time_x("fade_start_ts", bucket, tick_values=w_ticks),
                            x2="fade_end_ts:T",
                            y=alt.Y(
                                "_y1:Q",
                                axis=alt.Axis(format=".0%"),
                                title="Share of requests",
                            ),
                            y2="_y0:Q",
                            tooltip=bot_tooltips,
                        )
                    )
                    share_chart = alt.layer(
                        area_layer, fade_veil_layer, hover_hit_layer
                    ).properties(
                        title="Share of Requests: Humans vs Bots",
                        height=260,
                        width="container",
                    )
                else:
                    stacked_single = alt.Chart(bot_long).transform_stack(
                        stack="share",
                        groupby=["bucket_ts"],
                        sort=[alt.SortField("stack_order")],
                        offset="normalize",
                        as_=["_y0", "_y1"],
                    )
                    single_enc = {
                        "x": time_x("fade_start_ts", bucket, tick_values=w_ticks),
                        "x2": "fade_end_ts:T",
                        "y": alt.Y(
                            "_y1:Q",
                            axis=alt.Axis(format=".0%"),
                            title="Share of requests",
                        ),
                        "y2": "_y0:Q",
                        "tooltip": bot_tooltips,
                    }
                    lone_is_faded = bool(
                        bot_wide["low_count"].iloc[0] or bot_wide["in_progress"].iloc[0]
                    )
                    share_chart = alt.layer(
                        stacked_single.transform_filter(f"!({fade_filter})")
                        .mark_rect(opacity=0.92)
                        .encode(
                            **single_enc,
                            color=color_enc_faded if lone_is_faded else color_enc,
                        ),
                        stacked_single.transform_filter(fade_filter)
                        .mark_rect(opacity=0.32)
                        .encode(
                            **single_enc,
                            color=color_enc if lone_is_faded else color_enc_faded,
                        ),
                    ).properties(
                        title="Share of Requests: Humans vs Bots",
                        height=260,
                        width="container",
                    )

                layered_bot = add_markers(share_chart, tick_values=w_ticks, source=_src)
                if traffic_people_vs_bots_chart is None:
                    traffic_people_vs_bots_chart = layered_bot
                parts.append(brushable_chart(layered_bot, source=_src))
            else:
                parts.append(
                    mo.callout(
                        mo.md("No `ServerHealth` traffic counters in window."),
                        kind="neutral",
                    )
                )
            traffic_panels.append((_src, mo.vstack(parts)))

        traffic_tab = mo.vstack(
            [
                layout_source_panels(traffic_panels),
                mo.md(
                    f"Share sums to 100% (`Human` + `Bot (light)` + `Bot (heavy)`). Buckets with `< {low_count_threshold}` total requests or in-progress buckets are faded; hover a band to inspect exact counts and shares."
                ),
            ]
        )
    return traffic_people_vs_bots_chart, traffic_tab


@app.cell
def _(
    add_markers,
    alt,
    archived_set,
    bar_chart,
    brushable_chart,
    bucket,
    con,
    dq,
    end_ms,
    html_escape,
    layout_source_panels,
    line_with_partial,
    mo,
    now_ms,
    pd,
    range_error,
    selected_sources,
    start_ms,
    utc_df,
    week_tick_values,
):
    _badge_css = (
        "<style>"
        ".tel-table{width:100%;border-collapse:collapse;font-size:14px;margin-bottom:6px;}"
        ".tel-table thead tr{text-align:left;background:var(--muted,#f8fafc);border-bottom:2px solid var(--border,#cbd5e1);}"
        ".tel-table th,.tel-table td{padding:8px 12px;}"
        ".tel-table td{border-bottom:1px solid var(--border,#e2e8f0);}"
        ".tel-muted{color:var(--muted-foreground,#64748b);font-size:12px;}"
        ".tel-badge{padding:2px 8px;border-radius:9999px;font-weight:600;font-size:12px;display:inline-block;}"
        ".tel-badge-green{background:#dcfce7;color:#166534;}"
        ".tel-badge-yellow{background:#fef9c3;color:#854d0e;}"
        ".tel-badge-red{background:#fee2e2;color:#991b1b;}"
        ".tel-badge-neutral{background:var(--muted,#f1f5f9);color:var(--foreground,#334155);}"
        ".dark .tel-badge-green,[data-theme='dark'] .tel-badge-green{background:rgba(22,163,74,0.22);color:#86efac;}"
        ".dark .tel-badge-yellow,[data-theme='dark'] .tel-badge-yellow{background:rgba(234,179,8,0.22);color:#fde047;}"
        ".dark .tel-badge-red,[data-theme='dark'] .tel-badge-red{background:rgba(239,68,68,0.22);color:#fca5a5;}"
        ".dark .tel-badge-neutral,[data-theme='dark'] .tel-badge-neutral{background:rgba(148,163,184,0.2);color:#e2e8f0;}"
        "</style>"
    )
    _badge_dots = {"green": "🟢", "yellow": "🟡", "red": "🔴", "neutral": "⚪"}

    def _badge(status: str, text: str) -> str:
        dot = _badge_dots[status]
        return f"<span class='tel-badge tel-badge-{status}'>{dot} {html_escape(text)}</span>"

    def _render_status_table(rows_list: list[dict[str, object]]):
        tr_html = "".join(
            "<tr>"
            f"<td style='font-weight:600;'>{html_escape(str(r['source']))}</td>"
            f"<td>{_badge(str(r['last_received_status']), str(r['last_received_text']))}</td>"
            f"<td>{_badge(str(r['upload_delay_status']), str(r['upload_delay_text']))}</td>"
            f"<td>{_badge(str(r['data_lost_status']), str(r['lost_rows']))}</td>"
            f"<td>{_badge('neutral', str(r['upload_retries']))} <span class='tel-muted'>(retries are normal)</span></td>"
            "</tr>"
            for r in rows_list
        )
        return mo.md(
            f"{_badge_css}<table class='tel-table'>"
            "<thead><tr>"
            "<th>Source</th>"
            "<th>Last data received</th>"
            "<th>Upload delay</th>"
            "<th>Data lost in window</th>"
            "<th>Upload retries in window</th>"
            "</tr></thead>"
            f"<tbody>{tr_html}</tbody></table>"
        )

    upload_delay_chart = None
    if range_error:
        health_tab = mo.callout(mo.md(range_error), kind="warn")
    else:
        status_rows = dq.query_pipeline_status_rows(con, start_ms, end_ms, now_ms)
        if not status_rows:
            status_block = mo.callout(
                mo.md("No telemetry sources found in local cache."), kind="neutral"
            )
        else:
            active_status_rows, archived_status_rows = dq.partition_status_rows(
                status_rows, archived_set
            )
            status_parts = []
            if active_status_rows:
                status_parts.append(_render_status_table(active_status_rows))
            else:
                status_parts.append(
                    mo.callout(
                        mo.md("All telemetry sources are currently archived."),
                        kind="neutral",
                    )
                )
            status_parts.append(
                mo.md(
                    "_Each server buffers telemetry on disk and uploads it to R2 hourly. "
                    "Upload delay is how long the oldest not-yet-uploaded data has been waiting._"
                )
            )
            if archived_status_rows:
                status_parts.append(
                    mo.accordion(
                        {
                            f"Archived sources ({len(archived_status_rows)})": _render_status_table(
                                archived_status_rows
                            )
                        }
                    )
                )
            status_block = mo.vstack(status_parts)

        pipe_panels: list[tuple[str, object]] = []
        ref_expected_df = pd.DataFrame([{"y": 60.0, "label": "1h (expected)"}])
        ref_alert_df = pd.DataFrame([{"y": 120.0, "label": "2h (alert)"}])
        ref_expected_rule = (
            alt.Chart(ref_expected_df)
            .mark_rule(color="#64748b", strokeDash=[6, 4], strokeWidth=1.5)
            .encode(y="y:Q")
        )
        ref_expected_text = (
            alt.Chart(ref_expected_df)
            .mark_text(align="left", dx=6, dy=-6, fontSize=11, color="#94a3b8")
            .encode(x=alt.value(0), y="y:Q", text="label:N")
        )
        ref_alert_rule = (
            alt.Chart(ref_alert_df)
            .mark_rule(color="#dc2626", strokeDash=[6, 4], strokeWidth=1.5)
            .encode(y="y:Q")
        )
        ref_alert_text = (
            alt.Chart(ref_alert_df)
            .mark_text(align="left", dx=6, dy=-6, fontSize=11, color="#dc2626")
            .encode(x=alt.value(0), y="y:Q", text="label:N")
        )

        for _src in selected_sources:
            pipe = dq.query_pipeline(con, _src, start_ms, end_ms, bucket)
            series = pipe["series"]
            if not series:
                pipe_panels.append(
                    (
                        _src,
                        mo.callout(
                            mo.md("No `ServerHealth` samples in selected window."),
                            kind="neutral",
                        ),
                    )
                )
                continue
            pipe_df = utc_df(series, "bucket_ts", "bucket_end_ts")
            w_ticks_health = week_tick_values(pipe_df) if bucket == "week" else None
            delay_base = line_with_partial(
                pipe_df,
                y_field="max_oldest_pending_min",
                y_title="Upload delay (min)",
                title=f"Upload Delay Over Time ({_src}) — dashed tail = in progress, orange = release, red = restart",
                bucket=bucket,
                height=300,
                fixed_color="#7c3aed",
                extra_tooltips=[
                    alt.Tooltip("max_oldest_pending_sec:Q", title="Seconds"),
                ],
            )
            src_delay_chart = add_markers(
                alt.layer(
                    delay_base,
                    ref_expected_rule,
                    ref_expected_text,
                    ref_alert_rule,
                    ref_alert_text,
                ),
                include_restarts=True,
                tick_values=w_ticks_health,
                source=_src,
            )
            if upload_delay_chart is None:
                upload_delay_chart = src_delay_chart

            spool_mib_chart = line_with_partial(
                pipe_df,
                y_field="max_spool_mib",
                y_title="Spool (MiB)",
                title="Max Spool Backlog (MiB)",
                bucket=bucket,
                height=200,
                fixed_color="#2563eb",
            )
            spool_seg_chart = line_with_partial(
                pipe_df,
                y_field="max_spool_segments",
                y_title="Segments (count)",
                title="Max Spool Segments",
                bucket=bucket,
                height=200,
                fixed_color="#0891b2",
            )
            err_df = pipe_df.melt(
                id_vars=[
                    "bucket_ts",
                    "bucket_bar_end_ts",
                    "in_progress",
                    "bucket_status",
                ],
                value_vars=["upload_failures", "dropped_rows", "corrupt_lines"],
                var_name="counter",
                value_name="count",
            )
            err_chart = bar_chart(
                err_df,
                y_field="count",
                color_field="counter",
                y_title="Count",
                color_title="Counter",
                title="Upload Retries, Dropped Rows, and Corrupt Lines",
                bucket=bucket,
                height=220,
            )
            details_accordion = mo.accordion(
                {
                    "Details": mo.vstack(
                        [
                            mo.hstack(
                                [
                                    mo.vstack(
                                        [
                                            mo.ui.altair_chart(
                                                add_markers(
                                                    spool_mib_chart,
                                                    tick_values=w_ticks_health,
                                                    source=_src,
                                                )
                                            ),
                                            mo.md(
                                                "_Spool backlog: data on the server's disk waiting to upload._"
                                            ),
                                        ]
                                    ),
                                    mo.vstack(
                                        [
                                            mo.ui.altair_chart(
                                                add_markers(
                                                    spool_seg_chart,
                                                    tick_values=w_ticks_health,
                                                    source=_src,
                                                )
                                            ),
                                            mo.md(
                                                "_Spool segments: buffered log files on disk pending upload._"
                                            ),
                                        ]
                                    ),
                                ],
                                widths="equal",
                                gap=1,
                            ),
                            mo.ui.altair_chart(
                                add_markers(
                                    err_chart,
                                    tick_values=w_ticks_health,
                                    source=_src,
                                )
                            ),
                            mo.md(
                                "_Upload retries are normal during transient network blips; "
                                "dropped rows and corrupt lines indicate lost telemetry._"
                            ),
                        ]
                    )
                }
            )
            pipe_panels.append(
                (
                    _src,
                    mo.vstack(
                        [
                            brushable_chart(src_delay_chart, source=_src),
                            details_accordion,
                        ]
                    ),
                )
            )
        health_tab = mo.vstack([status_block, layout_source_panels(pipe_panels)])
    return health_tab, upload_delay_chart


@app.cell
def _(
    bucket,
    bucket_dropdown,
    custom_end_date,
    custom_start_date,
    min_count_input,
    mo,
    preset_dropdown,
    range_error,
    routes_multiselect,
    source_picker,
):
    items = [
        mo.hstack(
            [
                source_picker,
                preset_dropdown,
                bucket_dropdown,
                routes_multiselect,
                min_count_input,
            ],
            justify="start",
            align="center",
            wrap=True,
        ),
        mo.md(f"Active bucket: `{bucket}` (UTC-aligned)"),
    ]
    if (preset_dropdown.value or "7d") == "custom":
        items.append(
            mo.hstack(
                [custom_start_date, custom_end_date],
                justify="start",
            )
        )
    if range_error:
        items.append(mo.callout(mo.md(range_error), kind="warn"))
    mo.vstack(items, gap=0.25)
    return ()


@app.cell
def _(mo):
    drilldown_status_dropdown = mo.ui.dropdown(
        options={
            "All": "all",
            "5xx errors": "5xx",
            "4xx errors": "4xx",
            "4xx + 5xx": "errors",
            "Aborted only": "aborted",
            "2xx OK": "2xx",
        },
        value="All",
        label="Status",
    )
    drilldown_min_latency = mo.ui.number(
        start=0,
        stop=60_000,
        step=50,
        value=0,
        label="Min latency (ms)",
    )
    drilldown_search = mo.ui.text(
        value="",
        placeholder="params or user agent...",
        label="Search",
    )
    drilldown_sort_dropdown = mo.ui.dropdown(
        options={
            "Slowest first": "latency_desc",
            "Most recent": "recent",
            "Largest output": "output_desc",
        },
        value="Slowest first",
        label="Sort",
    )
    return (
        drilldown_min_latency,
        drilldown_search,
        drilldown_sort_dropdown,
        drilldown_status_dropdown,
    )


@app.cell
def _(health_tab, latency_tab, mo, resources_tab, traffic_tab):
    mo.ui.tabs(
        {
            "Resources": resources_tab,
            "Latency": latency_tab,
            "Traffic": traffic_tab,
            "Telemetry health": health_tab,
        }
    )
    return ()


@app.cell
def _(
    con,
    datetime,
    dq,
    drilldown_min_latency,
    drilldown_search,
    drilldown_sort_dropdown,
    drilldown_status_dropdown,
    end_ms,
    get_brush,
    html_escape,
    last_brush,
    mo,
    pd,
    selected_routes,
    selected_sources,
    set_brush,
    start_ms,
    timezone,
):
    _brush = get_brush()
    _brush_valid = (
        isinstance(_brush, dict)
        and str(_brush.get("source")) in selected_sources
        and int(_brush["end_ms"]) >= start_ms
        and int(_brush["start_ms"]) <= end_ms
    )
    if not _brush_valid:
        drilldown_panel = mo.md(
            "_Tip: click and drag across any chart above to drill into the requests in that time range._"
        )
    else:
        assert isinstance(_brush, dict)
        _b_src = str(_brush["source"])
        _b_route = _brush.get("route")
        _b_start_ms = max(start_ms, int(_brush["start_ms"]))
        _b_end_ms = min(end_ms, int(_brush["end_ms"]))
        _eff_routes = [str(_b_route)] if _b_route else (selected_routes or None)

        _start_label = datetime.fromtimestamp(
            _b_start_ms / 1000.0, tz=timezone.utc
        ).strftime("%b %d %H:%M UTC")
        _end_label = datetime.fromtimestamp(
            _b_end_ms / 1000.0, tz=timezone.utc
        ).strftime("%b %d %H:%M UTC")

        def _clear_brush(_: object) -> None:
            last_brush["v"] = None
            set_brush(None)

        _clear_btn = mo.ui.button(
            label="Clear selection",
            kind="neutral",
            on_click=_clear_brush,
        )
        _route_badge = f" · route `{_b_route}`" if _b_route else ""
        _header = mo.hstack(
            [
                mo.md(
                    f"### Drill-down: `{_b_src}`{_route_badge} ({_start_label} – {_end_label})"
                ),
                _clear_btn,
            ],
            justify="space-between",
            align="center",
        )

        _req_filters = mo.hstack(
            [
                drilldown_status_dropdown,
                drilldown_min_latency,
                drilldown_search,
                drilldown_sort_dropdown,
            ],
            justify="start",
            align="end",
            wrap=True,
        )

        _status_filter = str(drilldown_status_dropdown.value or "all")
        _min_lat = float(drilldown_min_latency.value or 0)
        _search = str(drilldown_search.value or "")
        _sort_by = str(drilldown_sort_dropdown.value or "latency_desc")

        _summary = dq.query_inspector_summary(
            con,
            [_b_src],
            _b_start_ms,
            _b_end_ms,
            routes=_eff_routes,
            status_filter=_status_filter,
            min_latency_ms=_min_lat if _min_lat > 0 else None,
            search_text=_search or None,
        )
        _breakdowns = dq.query_inspector_breakdowns(
            con,
            [_b_src],
            _b_start_ms,
            _b_end_ms,
            routes=_eff_routes,
            status_filter=_status_filter,
            min_latency_ms=_min_lat if _min_lat > 0 else None,
            search_text=_search or None,
        )
        _samples = dq.query_inspector_samples(
            con,
            [_b_src],
            _b_start_ms,
            _b_end_ms,
            routes=_eff_routes,
            status_filter=_status_filter,
            min_latency_ms=_min_lat if _min_lat > 0 else None,
            search_text=_search or None,
            sort_by=_sort_by,
        )

        _insp_css = (
            "<style>"
            ".insp-strip{display:flex;flex-wrap:wrap;gap:10px 20px;padding:8px 12px;"
            "border-radius:8px;border:1px solid var(--border,#e2e8f0);"
            "background:var(--muted,#f8fafc);font-size:13px;}"
            ".insp-stat{display:flex;flex-direction:column;gap:1px;}"
            ".insp-stat-label{font-size:11px;color:var(--muted-foreground,#64748b);text-transform:uppercase;letter-spacing:0.03em;}"
            ".insp-stat-val{font-weight:600;color:var(--foreground,#0f172a);}"
            ".insp-stat-err{color:#dc2626;}"
            "</style>"
        )

        def _fmt_ms(val: object) -> str:
            return f"{float(val):,.1f} ms" if isinstance(val, (int, float)) else "n/a"

        _total = int(_summary["total_requests"])
        _err5 = int(_summary["err_5xx"])
        _err4 = int(_summary["err_4xx"])
        _aborted = int(_summary["aborted_count"])
        _err5_pct = (100.0 * _err5 / _total) if _total else 0.0
        _aborted_pct = (100.0 * _aborted / _total) if _total else 0.0
        _phases_str = (
            f"{_fmt_ms(_summary['avg_lookup_ms'])} / "
            f"{_fmt_ms(_summary['avg_ssr_ms'])} / "
            f"{_fmt_ms(_summary['avg_flush_ms'])}"
        )

        _strip_html = (
            f"{_insp_css}<div class='insp-strip'>"
            f"<div class='insp-stat'><span class='insp-stat-label'>Requests</span>"
            f"<span class='insp-stat-val'>{_total:,}</span></div>"
            f"<div class='insp-stat'><span class='insp-stat-label'>p50 / p95 / p99</span>"
            f"<span class='insp-stat-val'>{_fmt_ms(_summary['p50_ms'])} / "
            f"{_fmt_ms(_summary['p95_ms'])} / {_fmt_ms(_summary['p99_ms'])}</span></div>"
            f"<div class='insp-stat'><span class='insp-stat-label'>Avg lookup / SSR / flush</span>"
            f"<span class='insp-stat-val'>{html_escape(_phases_str)}</span></div>"
            f"<div class='insp-stat'><span class='insp-stat-label'>5xx</span>"
            f"<span class='insp-stat-val{' insp-stat-err' if _err5 > 0 else ''}'>"
            f"{_err5:,} ({_err5_pct:.1f}%)</span></div>"
            f"<div class='insp-stat'><span class='insp-stat-label'>4xx</span>"
            f"<span class='insp-stat-val'>{_err4:,}</span></div>"
            f"<div class='insp-stat'><span class='insp-stat-label'>Aborted</span>"
            f"<span class='insp-stat-val'>{_aborted:,} ({_aborted_pct:.1f}%)</span></div>"
            "</div>"
        )

        if _total == 0:
            _body = mo.callout(
                mo.md(
                    "No `ApiCalls` rows in the selected range matching current filters."
                ),
                kind="neutral",
            )
        else:
            _ua_df = pd.DataFrame(_breakdowns["by_user_agent"]).rename(
                columns={
                    "user_agent": "User Agent",
                    "requests": "Reqs",
                    "share_pct": "Share %",
                    "p95_ms": "p95 ms",
                    "err_5xx": "5xx",
                    "no_sec_fetch_pct": "No Sec-Fetch %",
                }
            )
            _signals_df = pd.DataFrame(_breakdowns["by_signals"]).rename(
                columns={
                    "status": "Status",
                    "aborted": "Aborted",
                    "ui": "UI",
                    "fetch_mode": "Fetch mode",
                    "fetch_site": "Fetch site",
                    "short_build": "Build",
                    "requests": "Reqs",
                    "share_pct": "Share %",
                    "p95_ms": "p95 ms",
                }
            )
            _ua_tab = mo.vstack(
                [
                    mo.ui.table(_ua_df, selection=None, pagination=True, page_size=10),
                    mo.accordion(
                        {
                            f"Signals & build breakdown ({len(_signals_df)})": mo.ui.table(
                                _signals_df,
                                selection=None,
                                pagination=True,
                                page_size=10,
                            )
                        }
                    ),
                ],
                gap=0.5,
            )

            _params_df = pd.DataFrame(_breakdowns["by_params"]).rename(
                columns={
                    "route": "Route",
                    "params": "Params",
                    "requests": "Reqs",
                    "share_pct": "Share %",
                    "p95_ms": "p95 ms",
                    "avg_output_kb": "Avg KB",
                    "err_5xx": "5xx",
                }
            )
            _params_tab = mo.ui.table(
                _params_df, selection=None, pagination=True, page_size=10
            )

            _samples_df = pd.DataFrame(_samples)
            _sample_cols = [
                "time_utc",
                "build",
                "route",
                "status",
                "aborted",
                "latency_ms",
                "lookup_ms",
                "ssr_ms",
                "flush_ms",
                "output_length",
                "fetch_mode",
                "fetch_site",
                "params",
                "user_agent",
            ]
            _samples_df = _samples_df[
                [c for c in _sample_cols if c in _samples_df.columns]
            ]
            _requests_tab = mo.ui.table(
                _samples_df, selection=None, pagination=True, page_size=15
            )

            _body = mo.ui.tabs(
                {
                    "User Agents": _ua_tab,
                    "Routes & Params": _params_tab,
                    "Requests": _requests_tab,
                }
            )

        _panel_items = [_header, _req_filters, mo.md(_strip_html)]
        if _b_route and _aborted > 0:
            _panel_items.append(
                mo.md(
                    "_Note: Latency charts exclude aborted requests; drill-down includes them unless filtered._"
                )
            )
        _panel_items.append(_body)
        drilldown_panel = mo.vstack(_panel_items, gap=0.5)
    mo.output.replace(drilldown_panel)
    return (drilldown_panel,)


if __name__ == "__main__":
    app.run()
