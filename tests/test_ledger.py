from datetime import datetime, timedelta, timezone
from pathlib import Path
import importlib.util
import sys
import sqlite3
import json

import pytest
from zoneinfo import ZoneInfo

MODULE = Path(__file__).parents[1] / "custom_components" / "energy_cost_tracker" / "ledger.py"
spec = importlib.util.spec_from_file_location("ect_ledger", MODULE)
mod = importlib.util.module_from_spec(spec)
assert spec.loader is not None
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)


def test_counter_reset_starts_new_segment(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    first = ledger._observe_source("grid_import", "sensor.grid", 100.0, "2026-08-20T10:00:00+00:00")
    assert first["delta"] == 0.0
    normal = ledger._observe_source("grid_import", "sensor.grid", 100.5, "2026-08-20T10:01:00+00:00")
    assert normal["delta"] == 0.5
    reset = ledger._observe_source("grid_import", "sensor.grid", 0.2, "2026-08-20T10:02:00+00:00")
    assert reset["event"] == "counter_reset"
    assert reset["delta"] == 0.2


def test_negative_correction_is_not_huge_energy(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    ledger._observe_source("grid_import", "sensor.grid", 100.0, "2026-08-20T10:00:00+00:00")
    corrected = ledger._observe_source("grid_import", "sensor.grid", 98.0, "2026-08-20T10:01:00+00:00")
    assert corrected["event"] == "negative_correction"
    assert corrected["delta"] == 0.0


def test_entity_replacement_sets_new_baseline(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    ledger._observe_source("grid_import", "sensor.old", 12345.0, "2026-08-20T10:00:00+00:00")
    changed = ledger._observe_source("grid_import", "sensor.new", 321.0, "2026-08-20T10:01:00+00:00")
    assert changed["event"] == "source_changed"
    assert changed["delta"] == 0.0
    next_value = ledger._observe_source("grid_import", "sensor.new", 321.4, "2026-08-20T10:02:00+00:00")
    assert round(next_value["delta"], 6) == 0.4


def test_period_summary_prorates_boundary_crossing_row(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    ledger._insert_interval(
        {
            "start_ts": "2026-08-20T23:59:00+00:00",
            "end_ts": "2026-08-21T00:01:00+00:00",
            "seconds": 120.0,
            "grid_import_kwh": 2.0,
            "import_cost": 1.0,
            "export_revenue": 0.0,
            "fixed_cost": 0.2,
            "net_cost": 1.2,
            "quality": "estimated",
        }
    )
    first = ledger._period_summary(
        "2026-08-20T00:00:00+00:00", "2026-08-21T00:00:00+00:00"
    )
    second = ledger._period_summary(
        "2026-08-21T00:00:00+00:00", "2026-08-22T00:00:00+00:00"
    )
    assert round(first["grid_import_kwh"], 6) == 1.0
    assert round(second["grid_import_kwh"], 6) == 1.0
    assert round(first["net_cost"], 6) == 0.6
    assert round(second["net_cost"], 6) == 0.6


def test_incomplete_cost_summary_does_not_look_like_zero(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    ledger._insert_interval(
        {
            "start_ts": "2026-08-20T10:00:00+00:00",
            "end_ts": "2026-08-20T10:01:00+00:00",
            "seconds": 60.0,
            "grid_import_kwh": 0.5,
            "import_cost": None,
            "export_revenue": 0.0,
            "fixed_cost": 0.01,
            "net_cost": None,
            "quality": "missing_price",
        }
    )
    summary = ledger._period_summary(None, None)
    assert summary["net_cost"] is None
    assert summary["import_cost"] is None
    assert summary["incomplete_cost_intervals"] == 1


def test_history_activity_filter(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    for minute, pv, quality in [(0, 0.0, "exact"), (1, 1.0, "exact"), (2, 0.0, "estimated")]:
        ledger._insert_interval(
            {
                "start_ts": f"2026-08-20T10:0{minute}:00+00:00",
                "end_ts": f"2026-08-20T10:0{minute + 1}:00+00:00",
                "seconds": 60.0,
                "pv_production_kwh": pv,
                "fixed_cost": 0.0,
                "net_cost": 0.0,
                "quality": quality,
            }
        )
    pv_rows = ledger._query_intervals(None, None, None, "pv", 100, 0)
    issue_rows = ledger._query_intervals(None, None, None, "issues", 100, 0)
    assert pv_rows["total"] == 1
    assert issue_rows["total"] == 1


def test_small_counter_negative_correction_is_not_reset(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    ledger._observe_source("daily_meter", "sensor.daily", 0.5, "2026-08-20T10:00:00+00:00")
    corrected = ledger._observe_source("daily_meter", "sensor.daily", 0.4, "2026-08-20T10:01:00+00:00")
    assert corrected["event"] == "negative_correction"
    assert corrected["delta"] == 0.0


def test_incomplete_period_keeps_known_subtotals(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()

    ledger._insert_interval(
        {
            "start_ts": "2026-08-25T16:00:00+00:00",
            "end_ts": "2026-08-25T16:01:00+00:00",
            "seconds": 60.0,
            "grid_export_kwh": 0.1,
            "pv_production_kwh": 0.1,
            "import_cost": 0.0,
            "export_revenue": None,
            "fixed_cost": 0.01,
            "net_cost": None,
            "pv_value": None,
            "quality": "missing_price",
        }
    )
    ledger._insert_interval(
        {
            "start_ts": "2026-08-25T16:01:00+00:00",
            "end_ts": "2026-08-25T16:02:00+00:00",
            "seconds": 60.0,
            "grid_import_kwh": 0.2,
            "pv_production_kwh": 0.1,
            "import_cost": 0.05,
            "export_revenue": 0.0,
            "fixed_cost": 0.01,
            "net_cost": 0.06,
            "pv_value": 0.03,
            "quality": "exact",
        }
    )

    summary = ledger._period_summary(None, None)

    assert summary["net_cost"] is None
    assert summary["pv_value"] is None
    assert summary["known_import_cost"] == 0.05
    assert summary["known_export_revenue"] == 0.0
    assert summary["known_pv_value"] == 0.03
    assert round(summary["known_net_cost"], 6) == 0.07
    assert summary["incomplete_cost_intervals"] == 1
    assert summary["incomplete_pv_intervals"] == 1
    assert summary["financial_complete"] is False
    assert summary["pv_complete"] is False


def test_chart_auto_granularity_drills_down_with_range():
    from datetime import datetime, timezone

    start = datetime(2026, 8, 1, tzinfo=timezone.utc)
    assert mod.Ledger._chart_granularity(start, datetime(2026, 8, 31, tzinfo=timezone.utc), "auto") == "day"
    assert mod.Ledger._chart_granularity(start, datetime(2026, 8, 2, tzinfo=timezone.utc), "auto") == "hour"
    assert mod.Ledger._chart_granularity(start, datetime(2026, 8, 1, 2, tzinfo=timezone.utc), "auto") == "quarter"


def test_chart_series_returns_quarter_financial_buckets(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    ledger._insert_interval(
        {
            "start_ts": "2026-08-25T16:00:00+00:00",
            "end_ts": "2026-08-25T16:15:00+00:00",
            "seconds": 900.0,
            "grid_import_kwh": 0.5,
            "pv_production_kwh": 0.25,
            "pv_direct_kwh": 0.15,
            "pv_export_kwh": 0.05,
            "pv_to_battery_kwh": 0.05,
            "battery_charge_kwh": 0.05,
            "battery_discharge_kwh": 0.02,
            "battery_charge_cost": 0.01,
            "battery_discharge_value": 0.008,
            "import_cost": 0.15,
            "export_revenue": 0.0,
            "fixed_cost": 0.01,
            "net_cost": 0.16,
            "pv_value": 0.08,
            "battery_profit": 0.02,
            "quality": "exact",
        }
    )
    ledger._insert_interval(
        {
            "start_ts": "2026-08-25T16:15:00+00:00",
            "end_ts": "2026-08-25T16:30:00+00:00",
            "seconds": 900.0,
            "grid_export_kwh": 0.4,
            "pv_production_kwh": 0.5,
            "import_cost": 0.0,
            "export_revenue": None,
            "fixed_cost": 0.01,
            "net_cost": None,
            "pv_value": None,
            "battery_profit": 0.0,
            "quality": "missing_price",
        }
    )

    result = ledger._chart_series(
        "2026-08-25T16:00:00+00:00",
        "2026-08-25T16:30:00+00:00",
        "quarter",
        "Europe/Amsterdam",
    )

    assert result["granularity"] == "quarter"
    assert len(result["rows"]) == 2
    first, second = result["rows"]
    assert round(first["net_cost"], 6) == 0.16
    assert round(first["pv_value"], 6) == 0.08
    assert round(first["battery_profit"], 6) == 0.02
    assert round(first["pv_production_kwh"], 6) == 0.25
    assert round(first["pv_direct_kwh"], 6) == 0.15
    assert round(first["pv_export_kwh"], 6) == 0.05
    assert round(first["pv_to_battery_kwh"], 6) == 0.05
    assert round(first["battery_charge_kwh"], 6) == 0.05
    assert round(first["battery_discharge_kwh"], 6) == 0.02
    assert round(first["battery_charge_cost"], 6) == 0.01
    assert round(first["battery_discharge_value"], 6) == 0.008
    assert first["financial_complete"] is True
    assert round(second["net_cost"], 6) == 0.01
    assert second["financial_complete"] is False
    assert second["pv_complete"] is False


def test_prepare_backup_removes_wal_sidecars_and_preserves_data(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    ledger._insert_interval(
        {
            "start_ts": "2026-08-28T04:00:00+00:00",
            "end_ts": "2026-08-28T04:01:00+00:00",
            "seconds": 60.0,
            "grid_import_kwh": 0.1,
            "import_cost": 0.03,
            "export_revenue": 0.0,
            "fixed_cost": 0.0,
            "net_cost": 0.03,
            "quality": "exact",
        }
    )

    # Exercise a normal WAL connection before backup preparation.
    conn = ledger._connect()
    conn.execute("SELECT 1").fetchone()
    conn.close()

    ledger._prepare_backup()

    assert ledger.path.exists()
    assert not Path(f"{ledger.path}-wal").exists()
    assert not Path(f"{ledger.path}-shm").exists()

    with sqlite3.connect(ledger.path) as verify:
        assert verify.execute("PRAGMA journal_mode").fetchone()[0].lower() == "delete"
        assert verify.execute("SELECT COUNT(*) FROM ledger").fetchone()[0] == 1


def test_normal_connection_can_restore_wal_after_backup(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    ledger._prepare_backup()

    with ledger._connect() as conn:
        assert conn.execute("PRAGMA journal_mode").fetchone()[0].lower() == "wal"


def test_ledger_operations_close_sqlite_connections(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    ledger._set_meta("test", "value")
    assert ledger._get_meta("test") == "value"

    # WAL sidecars may exist while a connection is open, but all ledger helpers
    # must close their connection before returning. Otherwise Home Assistant can
    # enumerate a transient -shm file and then fail when it disappears mid-backup.
    assert not Path(f"{ledger.path}-wal").exists()
    assert not Path(f"{ledger.path}-shm").exists()


def test_async_backup_barrier_blocks_database_access(tmp_path):
    import asyncio

    class FakeHass:
        async def async_add_executor_job(self, func, *args):
            return await asyncio.to_thread(func, *args)

    async def scenario():
        ledger = mod.Ledger(FakeHass(), tmp_path / "ledger.db")
        await ledger.async_initialize()
        await ledger.async_set_meta("before_backup", "ok")

        await ledger.async_prepare_backup()
        pending_read = asyncio.create_task(ledger.async_get_meta("before_backup"))
        await asyncio.sleep(0.02)
        assert not pending_read.done()

        await ledger.async_finish_backup()
        assert await asyncio.wait_for(pending_read, timeout=1) == "ok"

    asyncio.run(scenario())


def test_chart_series_exposes_energy_weighted_effective_prices(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    ledger._insert_interval(
        {
            "start_ts": "2026-08-28T08:00:00+00:00",
            "end_ts": "2026-08-28T08:05:00+00:00",
            "seconds": 300.0,
            "grid_import_kwh": 0.1,
            "grid_export_kwh": 0.05,
            "import_price": 0.20,
            "export_price": 0.10,
            "import_cost": 0.02,
            "export_revenue": 0.005,
            "fixed_cost": 0.0,
            "net_cost": 0.015,
            "quality": "exact",
        }
    )
    ledger._insert_interval(
        {
            "start_ts": "2026-08-28T08:05:00+00:00",
            "end_ts": "2026-08-28T08:15:00+00:00",
            "seconds": 600.0,
            "grid_import_kwh": 0.2,
            "grid_export_kwh": 0.15,
            "import_price": 0.35,
            "export_price": 0.25,
            "import_cost": 0.07,
            "export_revenue": 0.0375,
            "fixed_cost": 0.0,
            "net_cost": 0.0325,
            "quality": "exact",
        }
    )

    result = ledger._chart_series(
        "2026-08-28T08:00:00+00:00",
        "2026-08-28T08:15:00+00:00",
        "quarter",
        "Europe/Amsterdam",
    )

    assert len(result["rows"]) == 1
    row = result["rows"][0]
    assert round(row["import_price"], 6) == 0.30
    assert round(row["export_price"], 6) == 0.2125
    # Chart tariff lines are time/tariff based rather than consumption weighted.
    assert round(row["import_tariff_price"], 6) == 0.30
    assert round(row["export_tariff_price"], 6) == 0.20
    assert round(result["averages"]["import_price"], 6) == 0.30
    assert round(result["averages"]["export_price"], 6) == 0.2125


def test_chart_detail_lines_keep_native_interval_prices(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    for idx, price in enumerate((0.10, 0.20, 0.30, 0.40)):
        minute = idx * 15
        ledger._insert_interval(
            {
                "start_ts": f"2026-08-28T10:{minute:02d}:00+00:00",
                "end_ts": f"2026-08-28T10:{minute + 15:02d}:00+00:00" if minute < 45 else "2026-08-28T11:00:00+00:00",
                "seconds": 900.0,
                "grid_import_kwh": 0.25,
                "import_price": price,
                "export_price": price / 2,
                "import_cost": 0.25 * price,
                "export_revenue": 0.0,
                "fixed_cost": 0.0,
                "net_cost": 0.25 * price,
                "quality": "exact",
            }
        )
    result = ledger._chart_series(
        "2026-08-28T10:00:00+00:00",
        "2026-08-28T11:00:00+00:00",
        "hour",
        "Europe/Amsterdam",
    )
    assert len(result["rows"]) == 1
    assert len(result["line_rows"]) == 4
    assert [round(row["import_tariff_price"], 2) for row in result["line_rows"]] == [0.10, 0.20, 0.30, 0.40]
    assert result["line_detail_available"] is True


def test_chart_averages_include_solar_and_battery_realized_values(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    ledger._insert_interval(
        {
            "start_ts": "2026-08-28T09:00:00+00:00",
            "end_ts": "2026-08-28T09:15:00+00:00",
            "seconds": 900.0,
            "pv_production_kwh": 1.0,
            "pv_export_kwh": 0.4,
            "export_price": 0.10,
            "pv_value": 0.20,
            "battery_charge_kwh": 0.5,
            "battery_charge_cost": 0.05,
            "battery_discharge_kwh": 0.4,
            "battery_discharge_value": 0.12,
            "import_cost": 0.0,
            "export_revenue": 0.04,
            "fixed_cost": 0.0,
            "net_cost": -0.04,
            "battery_profit": 0.04,
            "quality": "exact",
        }
    )
    ledger._insert_interval(
        {
            "start_ts": "2026-08-28T09:15:00+00:00",
            "end_ts": "2026-08-28T09:30:00+00:00",
            "seconds": 900.0,
            "pv_production_kwh": 2.0,
            "pv_export_kwh": 0.5,
            "export_price": 0.20,
            "pv_value": 0.70,
            "battery_charge_kwh": 0.5,
            "battery_charge_cost": 0.15,
            "battery_discharge_kwh": 0.6,
            "battery_discharge_value": 0.24,
            "import_cost": 0.0,
            "export_revenue": 0.10,
            "fixed_cost": 0.0,
            "net_cost": -0.10,
            "battery_profit": 0.09,
            "quality": "exact",
        }
    )

    result = ledger._chart_series(
        "2026-08-28T09:00:00+00:00",
        "2026-08-28T09:30:00+00:00",
        "quarter",
        "Europe/Amsterdam",
    )
    avg = result["averages"]
    first, second = result["rows"]
    assert round(first["pv_value_per_kwh"], 6) == 0.20
    assert round(first["pv_export_price"], 6) == 0.10
    assert round(first["battery_charge_cost_per_kwh"], 6) == 0.10
    assert round(first["battery_discharge_value_per_kwh"], 6) == 0.30
    assert round(second["pv_value_per_kwh"], 6) == 0.35
    assert round(second["pv_export_price"], 6) == 0.20
    assert round(second["battery_charge_cost_per_kwh"], 6) == 0.30
    assert round(second["battery_discharge_value_per_kwh"], 6) == 0.40
    assert round(avg["pv_value_per_kwh"], 6) == 0.3
    assert round(avg["pv_export_price"], 6) == round(0.14 / 0.9, 6)
    assert round(avg["battery_charge_cost_per_kwh"], 6) == 0.2
    assert round(avg["battery_discharge_value_per_kwh"], 6) == 0.36


def test_effective_average_ignores_unpriced_energy(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    ledger._insert_interval(
        {
            "start_ts": "2026-08-28T10:00:00+00:00",
            "end_ts": "2026-08-28T10:15:00+00:00",
            "seconds": 900.0,
            "grid_import_kwh": 1.0,
            "import_price": 0.25,
            "import_cost": 0.25,
            "export_revenue": 0.0,
            "fixed_cost": 0.0,
            "net_cost": 0.25,
            "quality": "exact",
        }
    )
    ledger._insert_interval(
        {
            "start_ts": "2026-08-28T10:15:00+00:00",
            "end_ts": "2026-08-28T10:30:00+00:00",
            "seconds": 900.0,
            "grid_import_kwh": 2.0,
            "import_price": None,
            "import_cost": None,
            "export_revenue": 0.0,
            "fixed_cost": 0.0,
            "net_cost": None,
            "quality": "missing_price",
        }
    )
    summary = ledger._period_summary(None, None)
    assert round(summary["grid_import_kwh"], 6) == 3.0
    assert round(summary["priced_import_kwh"], 6) == 1.0
    assert summary["avg_import_price"] == 0.25


def test_period_summary_includes_uncommitted_pending_row(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    ledger._insert_interval(
        {
            "start_ts": "2026-08-29T10:00:00+00:00",
            "end_ts": "2026-08-29T10:15:00+00:00",
            "seconds": 900.0,
            "grid_import_kwh": 1.0,
            "import_price": 0.20,
            "import_cost": 0.20,
            "export_revenue": 0.0,
            "fixed_cost": 0.0,
            "net_cost": 0.20,
            "quality": "exact",
        }
    )
    pending = {
        "start_ts": "2026-08-29T10:15:00+00:00",
        "end_ts": "2026-08-29T10:20:00+00:00",
        "seconds": 300.0,
        "grid_import_kwh": 0.5,
        "grid_export_kwh": 0.0,
        "house_consumption_kwh": 0.5,
        "pv_production_kwh": 0.0,
        "battery_charge_kwh": 0.0,
        "battery_discharge_kwh": 0.0,
        "import_price": 0.30,
        "export_price": 0.10,
        "import_cost": 0.15,
        "export_revenue": 0.0,
        "fixed_cost": 0.0,
        "net_cost": 0.15,
        "pv_value": 0.0,
        "battery_charge_cost": 0.0,
        "battery_discharge_value": 0.0,
        "battery_discharge_cost_basis": 0.0,
        "battery_profit": 0.0,
        "battery_loss_cost": 0.0,
        "quality": "exact",
    }
    summary = ledger._period_summary(None, None, pending)
    assert round(summary["grid_import_kwh"], 6) == 1.5
    assert round(summary["net_cost"], 6) == 0.35
    assert summary["intervals"] == 2
    assert round(summary["avg_import_price"], 6) == round(0.35 / 1.5, 6)


def test_commit_pending_interval_clears_checkpoint_atomically(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    ledger._set_meta("pending_interval", '{"pending":true}')
    ledger._commit_pending_interval(
        {
            "start_ts": "2026-08-29T10:00:00+00:00",
            "end_ts": "2026-08-29T10:15:00+00:00",
            "seconds": 900.0,
            "grid_import_kwh": 0.1,
            "import_cost": 0.02,
            "export_revenue": 0.0,
            "fixed_cost": 0.0,
            "net_cost": 0.02,
            "quality": "exact",
        }
    )
    assert ledger._get_meta("pending_interval") is None
    with sqlite3.connect(ledger.path) as conn:
        assert conn.execute("SELECT COUNT(*) FROM ledger").fetchone()[0] == 1


def test_multiple_battery_sources_keep_independent_baselines(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    ledger._observe_source("battery_charge:sensor.battery_a_charge", "sensor.battery_a_charge", 10.0, "2026-08-29T20:00:00+00:00")
    ledger._observe_source("battery_charge:sensor.battery_b_charge", "sensor.battery_b_charge", 20.0, "2026-08-29T20:00:00+00:00")
    a = ledger._observe_source("battery_charge:sensor.battery_a_charge", "sensor.battery_a_charge", 10.3, "2026-08-29T20:01:00+00:00")
    b = ledger._observe_source("battery_charge:sensor.battery_b_charge", "sensor.battery_b_charge", 20.4, "2026-08-29T20:01:00+00:00")
    assert round(a["delta"] + b["delta"], 6) == 0.7


def test_manual_battery_empty_event_is_auditable(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    ledger._add_event(
        "2026-08-30T04:00:00+00:00",
        "battery_manual_empty",
        "battery_inventory",
        {"discarded_virtual_energy_kwh": 0.4},
    )
    events = ledger._recent_events(10)
    assert events[0]["event_type"] == "battery_manual_empty"
    assert events[0]["source_key"] == "battery_inventory"
    assert '0.4' in events[0]["details"]


def test_controlled_fixed_cost_update_only_changes_fixed_and_net(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    row_id = ledger._insert_interval(
        {
            "start_ts": "2026-08-20T10:00:00+00:00",
            "end_ts": "2026-08-20T10:15:00+00:00",
            "seconds": 900.0,
            "grid_import_kwh": 1.25,
            "pv_production_kwh": 0.7,
            "import_cost": 0.30,
            "export_revenue": 0.05,
            "fixed_cost": 0.01,
            "net_cost": 0.26,
            "pv_value": 0.16,
            "battery_profit": 0.04,
            "quality": "exact",
        }
    )
    changed = ledger._apply_fixed_cost_updates(
        [(0.02, 0.27, row_id)], {"profiles": [{"effective_from": "2026-08-20"}]}
    )
    assert changed == 1
    row = ledger._query_intervals(None, None, None, None, 10, 0)["rows"][0]
    assert row["fixed_cost"] == 0.02
    assert row["net_cost"] == 0.27
    assert row["grid_import_kwh"] == 1.25
    assert row["pv_value"] == 0.16
    assert row["battery_profit"] == 0.04
    events = ledger._recent_events(5)
    assert events[0]["event_type"] == "fixed_cost_schedule_recalculated"


def test_interval_bounds_returns_only_overlapping_rows(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    for hour in (9, 10, 11):
        ledger._insert_interval(
            {
                "start_ts": f"2026-08-20T{hour:02d}:00:00+00:00",
                "end_ts": f"2026-08-20T{hour + 1:02d}:00:00+00:00",
                "seconds": 3600.0,
                "fixed_cost": 0.0,
                "net_cost": 0.0,
                "quality": "exact",
            }
        )
    rows = ledger._interval_bounds("2026-08-20T09:30:00+00:00", "2026-08-20T11:00:00+00:00")
    assert len(rows) == 2
    assert rows[0]["start_ts"].startswith("2026-08-20T09:00")
    assert rows[1]["start_ts"].startswith("2026-08-20T10:00")


def test_chart_tariff_rows_keep_all_exact_prices_through_end_of_range(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    prices = [0.31, 0.32, 0.33, 0.34, 0.35, 0.36]
    for idx, price in enumerate(prices):
        minute = idx * 15
        hour = 17 + minute // 60
        mm = minute % 60
        end_minute = minute + 15
        end_hour = 17 + end_minute // 60
        end_mm = end_minute % 60
        ledger._insert_interval({
            "start_ts": f"2026-09-02T{hour:02d}:{mm:02d}:00+00:00",
            "end_ts": f"2026-09-02T{end_hour:02d}:{end_mm:02d}:00+00:00",
            "seconds": 900.0,
            "grid_import_kwh": 0.1,
            "grid_export_kwh": 0.2,
            "import_price": price,
            "export_price": price / 2,
            "import_cost": 0.1 * price,
            "export_revenue": 0.2 * price / 2,
            "fixed_cost": 0.0,
            "net_cost": 0.0,
            "quality": "exact",
        })
    result = ledger._chart_series(
        "2026-09-02T17:00:00+00:00",
        "2026-09-02T19:00:00+00:00",
        "quarter",
        "Europe/Amsterdam",
    )
    assert result["tariff_detail_available"] is True
    assert len(result["tariff_rows"]) == len(prices)
    assert [round(row["import_price"], 2) for row in result["tariff_rows"]] == prices
    assert round(result["tariff_rows"][-1]["export_price"], 3) == round(prices[-1] / 2, 3)


def test_chart_price_rows_follow_bucket_granularity(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    # Four quarter-hours in one hour with deliberately unequal energy volumes.
    # The visible hourly line must be the realized, energy-weighted price for
    # that hour, not four native tariff points and not a simple mean.
    imports = [1.0, 2.0, 1.0, 0.5]
    exports = [0.5, 0.0, 1.5, 1.0]
    prices = [0.10, 0.20, 0.40, 0.60]
    export_prices = [0.05, 0.10, 0.20, 0.30]
    for idx in range(4):
        minute = idx * 15
        end = minute + 15
        ledger._insert_interval({
            "start_ts": f"2026-09-02T10:{minute:02d}:00+00:00",
            "end_ts": "2026-09-02T11:00:00+00:00" if end == 60 else f"2026-09-02T10:{end:02d}:00+00:00",
            "seconds": 900.0,
            "grid_import_kwh": imports[idx],
            "grid_export_kwh": exports[idx],
            "import_price": prices[idx],
            "export_price": export_prices[idx],
            "import_cost": imports[idx] * prices[idx],
            "export_revenue": exports[idx] * export_prices[idx],
            "fixed_cost": 0.0,
            "net_cost": imports[idx] * prices[idx] - exports[idx] * export_prices[idx],
            "quality": "exact",
        })

    result = ledger._chart_series(
        "2026-09-02T10:00:00+00:00",
        "2026-09-02T11:00:00+00:00",
        "hour",
        "UTC",
    )
    assert len(result["rows"]) == 1
    row = result["rows"][0]
    expected_import = sum(e * p for e, p in zip(imports, prices)) / sum(imports)
    expected_export = sum(e * p for e, p in zip(exports, export_prices)) / sum(exports)
    assert round(row["import_price"], 9) == round(expected_import, 9)
    assert round(row["export_price"], 9) == round(expected_export, 9)


def test_chart_tariff_bucket_is_independent_from_realized_import_weighting(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    prices = (0.10, 0.20, 0.30, 0.40)
    imports = (0.10, 0.10, 0.10, 0.70)
    for idx, (price, imported) in enumerate(zip(prices, imports, strict=True)):
        start_minute = idx * 15
        end_minute = (idx + 1) * 15
        start = f"2026-08-28T17:{start_minute:02d}:00+00:00"
        end = (
            f"2026-08-28T17:{end_minute:02d}:00+00:00"
            if end_minute < 60
            else "2026-08-28T18:00:00+00:00"
        )
        ledger._insert_interval(
            {
                "start_ts": start,
                "end_ts": end,
                "seconds": 900.0,
                "grid_import_kwh": imported,
                "grid_export_kwh": 0.0,
                "import_price": price,
                "export_price": 0.05,
                "import_cost": imported * price,
                "export_revenue": 0.0,
                "fixed_cost": 0.0,
                "net_cost": imported * price,
                "quality": "exact",
            }
        )

    result = ledger._chart_series(
        "2026-08-28T17:00:00+00:00",
        "2026-08-28T18:00:00+00:00",
        "hour",
        "UTC",
    )
    row = result["rows"][0]
    # Graph tariff line: mean tariff over time, independent from imported volume.
    assert round(row["import_tariff_price"], 6) == 0.25
    # Period KPI: actual price paid, weighted by the imported kWh.
    assert round(result["averages"]["import_price"], 6) == 0.34


def test_solar_and_battery_period_kpis_are_weighted_by_actual_activity(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    rows = [
        {
            "start_ts": "2026-08-28T10:00:00+00:00",
            "end_ts": "2026-08-28T10:15:00+00:00",
            "seconds": 900.0,
            "pv_production_kwh": 1.0,
            "pv_export_kwh": 0.25,
            "export_price": 0.10,
            "pv_value": 0.15,
            "battery_charge_kwh": 0.25,
            "battery_charge_cost": 0.025,
            "battery_discharge_kwh": 0.25,
            "battery_discharge_value": 0.05,
            "import_cost": 0.0,
            "export_revenue": 0.025,
            "fixed_cost": 0.0,
            "net_cost": -0.025,
            "battery_profit": 0.025,
            "quality": "exact",
        },
        {
            "start_ts": "2026-08-28T10:15:00+00:00",
            "end_ts": "2026-08-28T10:30:00+00:00",
            "seconds": 900.0,
            "pv_production_kwh": 3.0,
            "pv_export_kwh": 1.0,
            "export_price": 0.30,
            "pv_value": 0.90,
            "battery_charge_kwh": 0.75,
            "battery_charge_cost": 0.225,
            "battery_discharge_kwh": 0.75,
            "battery_discharge_value": 0.30,
            "import_cost": 0.0,
            "export_revenue": 0.30,
            "fixed_cost": 0.0,
            "net_cost": -0.30,
            "battery_profit": 0.075,
            "quality": "exact",
        },
    ]
    for row in rows:
        ledger._insert_interval(row)
    result = ledger._chart_series(
        "2026-08-28T10:00:00+00:00",
        "2026-08-28T10:30:00+00:00",
        "quarter",
        "UTC",
    )
    averages = result["averages"]
    assert round(averages["pv_value_per_kwh"], 6) == round(1.05 / 4.0, 6)
    assert round(averages["pv_export_price"], 6) == round(0.325 / 1.25, 6)
    assert round(averages["battery_charge_cost_per_kwh"], 6) == round(0.25 / 1.0, 6)
    assert round(averages["battery_discharge_value_per_kwh"], 6) == round(0.35 / 1.0, 6)


def test_schema_v1_is_migrated_forward_without_losing_rows(tmp_path):
    path = tmp_path / "ledger.db"
    ledger = mod.Ledger(None, path)
    ledger._initialize()
    ledger._insert_interval(
        {
            "start_ts": "2026-08-20T10:00:00+00:00",
            "end_ts": "2026-08-20T10:15:00+00:00",
            "seconds": 900.0,
            "grid_import_kwh": 0.25,
            "import_cost": 0.05,
            "export_revenue": 0.0,
            "fixed_cost": 0.01,
            "net_cost": 0.06,
            "quality": "exact",
        }
    )
    with sqlite3.connect(path) as conn:
        conn.execute("UPDATE meta SET value='1' WHERE key='schema_version'")
        conn.commit()

    ledger._initialize()

    with sqlite3.connect(path) as conn:
        version = conn.execute(
            "SELECT value FROM meta WHERE key='schema_version'"
        ).fetchone()[0]
        count = conn.execute("SELECT COUNT(*) FROM ledger").fetchone()[0]
    assert version == str(mod.SCHEMA_VERSION)
    assert count == 1


def test_newer_schema_is_refused(tmp_path):
    path = tmp_path / "ledger.db"
    ledger = mod.Ledger(None, path)
    ledger._initialize()
    with sqlite3.connect(path) as conn:
        conn.execute("UPDATE meta SET value='999' WHERE key='schema_version'")
        conn.commit()

    try:
        ledger._initialize()
    except RuntimeError as err:
        assert "newer" in str(err)
    else:
        raise AssertionError("newer database schema must not be opened")


def test_existing_unversioned_ledger_is_refused(tmp_path):
    path = tmp_path / "ledger.db"
    ledger = mod.Ledger(None, path)
    ledger._initialize()
    ledger._insert_interval(
        {
            "start_ts": "2026-08-20T10:00:00+00:00",
            "end_ts": "2026-08-20T10:15:00+00:00",
            "seconds": 900.0,
            "fixed_cost": 0.0,
            "net_cost": 0.0,
            "quality": "exact",
        }
    )
    with sqlite3.connect(path) as conn:
        conn.execute("DELETE FROM meta WHERE key='schema_version'")
        conn.commit()

    try:
        ledger._initialize()
    except RuntimeError as err:
        assert "no schema version" in str(err)
    else:
        raise AssertionError("existing unversioned ledger must not be guessed")


def test_chart_buckets_preserve_both_hours_during_dst_fall_back():
    start = datetime(2026, 10, 24, 22, 0, tzinfo=timezone.utc)
    end = datetime(2026, 10, 25, 23, 0, tzinfo=timezone.utc)

    hourly = mod.Ledger._chart_bucket_bounds(start, end, "hour", "Europe/Amsterdam")
    quarters = mod.Ledger._chart_bucket_bounds(start, end, "quarter", "Europe/Amsterdam")
    daily = mod.Ledger._chart_bucket_bounds(start, end, "day", "Europe/Amsterdam")

    assert len(hourly) == 25
    assert len(quarters) == 100
    assert len(daily) == 1
    assert daily[0][1] - daily[0][0] == timedelta(hours=25)
    assert all(bucket_end - bucket_start == timedelta(hours=1) for bucket_start, bucket_end in hourly)
    assert all(bucket_end - bucket_start == timedelta(minutes=15) for bucket_start, bucket_end in quarters)

    tz = ZoneInfo("Europe/Amsterdam")
    repeated_two_oclock = [
        bucket_start.astimezone(tz)
        for bucket_start, _bucket_end in hourly
        if bucket_start.astimezone(tz).hour == 2
    ]
    assert len(repeated_two_oclock) == 2
    assert {value.utcoffset() for value in repeated_two_oclock} == {
        timedelta(hours=1),
        timedelta(hours=2),
    }


def test_rebaseline_source_starts_fresh_segment_without_booking_gap(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    first = ledger._observe_source(
        "battery_charge:sensor.battery", "sensor.battery", 10.0, "2026-10-27T10:00:00+00:00"
    )
    assert first["delta"] == 0.0
    normal = ledger._observe_source(
        "battery_charge:sensor.battery", "sensor.battery", 10.5, "2026-10-27T10:01:00+00:00"
    )
    assert normal["delta"] == 0.5

    ledger._rebaseline_source(
        "battery_charge:sensor.battery",
        "sensor.battery",
        12.0,
        "2026-10-27T10:10:00+00:00",
        "source_recovered_rebaseline",
    )
    after = ledger._observe_source(
        "battery_charge:sensor.battery", "sensor.battery", 12.1, "2026-10-27T10:11:00+00:00"
    )
    assert round(after["delta"], 6) == 0.1
    events = ledger._recent_events(5)
    assert any(event["event_type"] == "source_recovered_rebaseline" for event in events)


def test_battery_unavailable_note_marks_period_battery_incomplete(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    ledger._insert_interval({
        "start_ts": "2026-10-27T10:00:00+00:00",
        "end_ts": "2026-10-27T10:15:00+00:00",
        "seconds": 900.0,
        "grid_import_kwh": 0.4,
        "grid_export_kwh": 0.0,
        "import_cost": 0.12,
        "export_revenue": 0.0,
        "fixed_cost": 0.01,
        "net_cost": 0.13,
        "battery_profit": None,
        "quality": "estimated",
        "notes": "battery_energy_unavailable",
    })
    summary = ledger._period_summary(
        "2026-10-27T10:00:00+00:00", "2026-10-27T10:15:00+00:00"
    )
    assert summary["financial_complete"] is True
    assert summary["net_cost"] == 0.13
    assert summary["battery_complete"] is False
    assert summary["incomplete_battery_intervals"] == 1


# RC6: historical repair is deliberately limited to measured and valued flows.
def _basis_repair_ledger(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "basis.db")
    ledger._initialize()
    ledger._set_meta("battery_inventory", '{"energy_kwh":0,"cost_basis":0,"basis_known":false}')
    return ledger


def _basis_row(ledger, begin_minute, end_minute, **fields):
    start = datetime(2026, 12, 4, 23, tzinfo=timezone.utc)
    a = start + timedelta(minutes=begin_minute)
    b = start + timedelta(minutes=end_minute)
    row = {
        "start_ts": a.isoformat(), "end_ts": b.isoformat(),
        "seconds": (b - a).total_seconds(), "quality": "exact",
        "battery_charge_cost": 0.0, "battery_discharge_value": 0.0,
        "battery_discharge_cost_basis": 0.0, "battery_profit": 0.0,
        "grid_import_kwh": 0.1, "grid_export_kwh": 0.02,
        "import_cost": 0.03, "export_revenue": 0.004,
        "fixed_cost": 0.001, "net_cost": 0.027,
        "pv_value": 0.012, **fields,
    }
    ledger._set_meta("last_tick", b.isoformat())
    return ledger._insert_interval(row)


def _unknown_discharge(ledger, begin, end, kwh=1.0, value=0.4):
    return _basis_row(ledger, begin, end,
        battery_discharge_kwh=kwh, battery_discharge_value=value,
        battery_discharge_cost_basis=None, battery_profit=None,
        quality="unknown_battery_basis", notes="battery_cost_basis_incomplete")


def _basis_rows(ledger):
    with ledger._connection() as conn:
        return [dict(row) for row in conn.execute("SELECT * FROM ledger ORDER BY id")]


def test_free_opening_stock_is_not_free_later_charging(tmp_path):
    ledger = _basis_repair_ledger(tmp_path)
    start = "2026-12-04T23:00:00+00:00"
    _basis_row(ledger, -15, 0, battery_profit=0.6)
    _unknown_discharge(ledger, 0, 15, kwh=1.0, value=0.4)
    _basis_row(ledger, 15, 30, battery_charge_kwh=1.0, battery_charge_cost=0.2)
    _unknown_discharge(ledger, 30, 45, kwh=1.0, value=0.4)
    before = _basis_rows(ledger)
    preview = ledger._repair_battery_basis(start, 1.0, 0.0, False, True)
    assert preview["repaired_intervals"] == 2
    assert preview["live_inventory_initialized"]
    assert preview["remaining_energy_kwh"] == 0
    assert _basis_rows(ledger) == before
    assert not json.loads(ledger._get_meta("battery_inventory"))["basis_known"]

    result = ledger._repair_battery_basis(start, 1.0, 0.0, True, True)
    assert result["repaired_intervals"] == 2
    assert result["applied"]
    rows = _basis_rows(ledger)
    assert rows[0] == before[0]
    assert rows[1]["battery_profit"] == pytest.approx(0.4)
    assert rows[3]["battery_profit"] == pytest.approx(0.2)
    assert rows[3]["battery_discharge_cost_basis"] == pytest.approx(0.2)
    assert rows[3]["quality"] == "reconstructed"
    for old, new in zip(before, rows):
        assert {k: v for k, v in old.items() if k not in (
            "battery_profit", "battery_discharge_cost_basis", "quality", "notes"
        )} == {k: v for k, v in new.items() if k not in (
            "battery_profit", "battery_discharge_cost_basis", "quality", "notes"
        )}
    assert json.loads(ledger._get_meta("battery_inventory")) == {
        "energy_kwh": 0.0, "cost_basis": 0.0, "basis_known": True
    }
    with ledger._connection() as conn:
        originals = conn.execute(
            "SELECT original_basis,original_profit,original_quality FROM battery_basis_audit ORDER BY ledger_id"
        ).fetchall()
    assert [tuple(x) for x in originals] == [(None, None, "unknown_battery_basis")] * 2
    assert ledger._repair_battery_basis(start, 1.0, 0.0, True, True)["repaired_intervals"] == 0


def test_replay_does_not_invent_energy_in_missing_intervals(tmp_path):
    ledger = _basis_repair_ledger(tmp_path)
    start = "2026-12-04T23:00:00+00:00"
    _unknown_discharge(ledger, 0, 15, kwh=0.5)
    _basis_row(ledger, 15, 30, quality="estimated", notes="battery_energy_unavailable",
        battery_charge_cost=None, battery_discharge_value=None,
        battery_discharge_cost_basis=None, battery_profit=None)
    _unknown_discharge(ledger, 30, 45, kwh=0.5)
    _basis_row(ledger, 45, 60, battery_discharge_kwh=0.1,
        battery_discharge_value=0.04, battery_discharge_cost_basis=0.02, battery_profit=0.02)
    before = _basis_rows(ledger)
    result = ledger._repair_battery_basis(start, 1.0, 0.0, True, True)
    assert result["repaired_intervals"] == 1
    assert result["unresolved_intervals"] == 2
    assert result["unavailable_intervals"] == 1
    assert result["first_blocker"]["reason"] == "missing_battery_measurements"
    assert not result["live_inventory_initialized"]
    assert _basis_rows(ledger)[1:] == before[1:]
    assert not json.loads(ledger._get_meta("battery_inventory"))["basis_known"]


def test_replay_can_resume_at_explicit_healthy_empty_checkpoint(tmp_path):
    ledger = _basis_repair_ledger(tmp_path)
    start = "2026-12-04T23:00:00+00:00"
    _basis_row(ledger, 0, 15, quality="estimated", notes="battery_energy_unavailable",
        battery_profit=None)
    _basis_row(ledger, 15, 16, notes="battery_empty_reconciled")
    _basis_row(ledger, 16, 30, battery_charge_kwh=1.0, battery_charge_cost=-0.1)
    _unknown_discharge(ledger, 30, 45, kwh=0.5, value=0.2)
    result = ledger._repair_battery_basis(start, 0.0, 0.0, True, True)
    assert result["unresolved_intervals"] == 1
    assert result["repaired_intervals"] == 1
    assert result["remaining_energy_kwh"] == pytest.approx(0.5)
    assert result["remaining_cost_basis"] == pytest.approx(-0.05)
    assert _basis_rows(ledger)[-1]["battery_profit"] == pytest.approx(0.25)


@pytest.mark.parametrize("reason,fields,begin", [
    ("opening_boundary_contains_battery_activity", {"battery_charge_kwh": 1.0, "battery_charge_cost": 0.1}, -1),
    ("unknown_intra_interval_charge_discharge_order", {"battery_charge_kwh": 1.0, "battery_discharge_kwh": 1.0}, 0),
    ("insufficient_opening_energy", {"battery_discharge_kwh": 2.0, "battery_profit": None}, 0),
    ("missing_charge_cost", {"battery_charge_kwh": 1.0, "battery_charge_cost": None}, 0),
    ("missing_or_overlapping_intervals", {}, 5),
])
def test_replay_stops_on_ambiguous_evidence(tmp_path, reason, fields, begin):
    ledger = _basis_repair_ledger(tmp_path)
    _basis_row(ledger, begin, 15, **fields)
    result = ledger._repair_battery_basis("2026-12-04T23:00:00+00:00", 1.0, 0.0, False, True)
    assert result["first_blocker"]["reason"] == reason
    assert not result["live_inventory_initialized"]


def test_current_seed_is_audited_and_does_not_overwrite_known_inventory(tmp_path):
    ledger = _basis_repair_ledger(tmp_path)
    _unknown_discharge(ledger, 0, 15)
    before = _basis_rows(ledger)
    result = ledger._repair_battery_basis(None, 1.2, 0.25, True, True)
    assert result["live_inventory_initialized"]
    assert _basis_rows(ledger) == before
    inventory = json.loads(ledger._get_meta("battery_inventory"))
    assert inventory["energy_kwh"] == pytest.approx(1.2)
    assert inventory["cost_basis"] == pytest.approx(0.3)
    assert inventory["basis_known"]
    assert ledger._recent_events(1)[0]["event_type"] == "battery_basis_initialized"
    with pytest.raises(ValueError, match="current_basis_already_known"):
        ledger._repair_battery_basis(None, 5.0, 0.0, True, True)


def test_replay_honors_historical_counter_reset_events(tmp_path):
    ledger = _basis_repair_ledger(tmp_path)
    _basis_row(ledger, 0, 15, battery_charge_kwh=1.0, battery_charge_cost=0.2,
        quality="reconstructed")
    _unknown_discharge(ledger, 15, 30)
    ledger._add_event("2026-12-04T23:10:00+00:00", "counter_reset",
                      "battery_charge:sensor.battery", {"previous": 10, "current": 0.1})
    result = ledger._repair_battery_basis("2026-12-04T23:00:00+00:00", 0.0, 0.0, True, True)
    assert result["first_blocker"]["reason"] == "battery_counter_discontinuity"
    assert result["repaired_intervals"] == 0
    assert not result["live_inventory_initialized"]


def _cashflow_test_row(start, **fields):
    return {
        "start_ts": start, "end_ts": start + 900, "local_day": "2026-12-04",
        "samples": 15, "charge_kwh": 1.0, "discharge_kwh": 0.5,
        "charge_cost": 0.2, "discharge_value": 0.3,
        "missing_charge_kwh": 0, "missing_discharge_kwh": 0,
        "missing_charge_cost": 0, "missing_discharge_value": 0,
        **fields,
    }


def test_ac_cashflow_schema_migration_preserves_existing_ledger(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    _basis_row(ledger, 0, 15, battery_profit=0.25)
    original = _basis_rows(ledger)
    with ledger._connection() as conn:
        conn.execute("DROP TABLE battery_cashflow")
        conn.execute("UPDATE meta SET value='2' WHERE key='schema_version'")
    ledger._initialize()
    assert _basis_rows(ledger) == original
    assert ledger._get_meta("schema_version") == "5"
    assert ledger._cashflow_profile() is None


def test_ac_cashflow_cursor_summary_and_profile_isolation(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    first = {"id":"p1", "start_ts":1796338800}
    second = {"id":"p2", "start_ts":1796338800}
    ledger._activate_cashflow_profile(first)
    assert ledger._cashflow_cursor(first) == first["start_ts"]
    row = _cashflow_test_row(first["start_ts"])
    ledger._append_cashflow(first, [row])
    # Retry or accidental discontinuity cannot double-count or advance cursor.
    with pytest.raises(ValueError, match="noncontiguous"):
        ledger._append_cashflow(first, [row])
    with pytest.raises(ValueError, match="noncontiguous"):
        ledger._append_cashflow(first, [_cashflow_test_row(first["start_ts"]+1800)])
    ledger._append_cashflow(first, [_cashflow_test_row(first["start_ts"]+900,
        missing_charge_cost=2, charge_cost=0.1)])
    restored = mod.Ledger(None, tmp_path / "ledger.db")
    restored._initialize()
    assert restored._cashflow_profile() == first
    summary = restored._cashflow_summary(first, "2026-12-04", "2026-12-01")
    assert summary["covered_until"] == first["start_ts"] + 1800
    assert summary["total"]["net_return"] == pytest.approx(0.3)
    assert not summary["total"]["complete"]
    assert summary["total"]["missing_charge_cost"] == 2
    assert len(summary["days"]) == 1
    restored._activate_cashflow_profile(second)
    assert restored._cashflow_cursor(second) == second["start_ts"]
    assert restored._cashflow_summary(second,"2026-12-04","2026-12-01")["total"]["net_return"] is None
    with pytest.raises(ValueError, match="profile_changed"):
        restored._append_cashflow(first, [_cashflow_test_row(first["start_ts"]+1800)])
    restored._deactivate_cashflow_profile()
    assert restored._cashflow_profile() is None
    assert restored._cashflow_cursor(first) == first["start_ts"] + 1800


def test_ac_summary_unrecorded_does_not_appear_as_zero(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    profile = {"id":"p1","start_ts":1796338800}
    ledger._activate_cashflow_profile(profile)
    row = _cashflow_test_row(profile["start_ts"], charge_kwh=0, discharge_kwh=0,
        charge_cost=0, discharge_value=0, missing_charge_kwh=15,
        missing_discharge_kwh=15, missing_charge_cost=15, missing_discharge_value=15)
    ledger._append_cashflow(profile,[row])
    summary = ledger._cashflow_summary(profile,"2026-12-04","2026-12-01")["total"]
    assert summary["charge_cost"] is None
    assert summary["net_return"] is None
    assert not summary["complete"]


def _flow_fields():
    return {
        "charge_from_solar_kwh": .4, "charge_from_grid_kwh": .6,
        "discharge_to_home_kwh": .2, "discharge_to_grid_kwh": .3,
        **{"missing_"+f:0 for f in mod.AC_FLOW_FIELDS},
    }


def test_rc7_upgrade_and_backfill_do_not_reprice_or_double_count(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    profile = {"id":"p1","start_ts":1796338800}
    start = profile["start_ts"]
    ledger._activate_cashflow_profile(profile)
    ledger._append_cashflow(profile, [_cashflow_test_row(start)])
    with ledger._connection() as conn:
        for field in mod.AC_FLOW_FIELDS:
            conn.execute(f"ALTER TABLE battery_cashflow DROP COLUMN {field}")
            conn.execute(f"ALTER TABLE battery_cashflow DROP COLUMN missing_{field}")
        conn.execute("UPDATE meta SET value='3' WHERE key='schema_version'")
    ledger._initialize()
    before = ledger._cashflow_summary(profile,"2026-12-04","2026-12-01")
    assert before["flow_backfill_pending"] == 1
    assert before["total"]["charge_from_solar_kwh"] is None
    rebuilt = _cashflow_test_row(start, charge_cost=999, discharge_value=888, **_flow_fields())
    ledger._backfill_cashflow_flows(profile,[rebuilt])
    ledger._backfill_cashflow_flows(profile,[rebuilt])
    after = ledger._cashflow_summary(profile,"2026-12-04","2026-12-01")
    assert after["flow_backfill_pending"] == 0
    assert after["total"]["flows_complete"]
    assert after["total"]["charge_from_solar_kwh"] == pytest.approx(.4)
    assert after["total"]["net_return"] == before["total"]["net_return"]
    assert after["total"]["charge_cost"] == before["total"]["charge_cost"]
    assert after["total"]["discharge_value"] == before["total"]["discharge_value"]
    assert ledger._cashflow_cursor(profile) == start + 900


def test_flow_backfill_mismatched_history_keeps_finances_but_flags_split(tmp_path):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    profile = {"id":"p1","start_ts":1796338800}
    start = profile["start_ts"]
    ledger._activate_cashflow_profile(profile)
    ledger._append_cashflow(profile, [_cashflow_test_row(start)])
    row = _cashflow_test_row(start,charge_kwh=0.0,missing_charge_kwh=15,**_flow_fields())
    ledger._backfill_cashflow_flows(profile,[row])
    total = ledger._cashflow_summary(profile,"2026-12-04","2026-12-01")["total"]
    assert total["complete"]
    assert not total["flows_complete"]
    assert total["charge_from_solar_kwh"] is None
    assert total["discharge_to_home_kwh"] == pytest.approx(.2)
    assert total["net_return"] == pytest.approx(.1)


@pytest.mark.parametrize("granularity",["quarter","hour","day","month"])
def test_ac_chart_uses_only_profile_rows_and_aggregates_correctly(tmp_path,granularity):
    ledger = mod.Ledger(None, tmp_path / "ledger.db")
    ledger._initialize()
    start = 1796338800
    profile = {"id":"p1","start_ts":start}
    ledger._activate_cashflow_profile(profile)
    ledger._append_cashflow(profile,[
        _cashflow_test_row(start,**_flow_fields()),
        _cashflow_test_row(start+900,**_flow_fields()),
    ])
    begin = datetime.fromtimestamp(start-900,timezone.utc).isoformat()
    end = datetime.fromtimestamp(start+3600,timezone.utc).isoformat()
    result = ledger._cashflow_chart(profile,begin,end,granularity,"Europe/Amsterdam")
    assert len(result["rows"]) == (2 if granularity == "quarter" else 1)
    assert sum(r["net_return"] for r in result["rows"]) == pytest.approx(.2)
    assert result["total"]["charge_kwh"] == pytest.approx(2)
    assert result["total"]["charge_from_grid_kwh"] == pytest.approx(1.2)
    assert result["total"]["complete"]
    assert result["total"]["flows_complete"]
    assert result["total"]["intervals"] == 2


def test_ac_chart_does_not_invent_zero_before_start(tmp_path):
    ledger = mod.Ledger(None,tmp_path/"ledger.db")
    ledger._initialize()
    start = 1796338800
    profile = {"id":"p1","start_ts":start}
    ledger._activate_cashflow_profile(profile)
    result = ledger._cashflow_chart(profile,datetime.fromtimestamp(start-900,timezone.utc).isoformat(),
                                   datetime.fromtimestamp(start,timezone.utc).isoformat(),"quarter","Europe/Amsterdam")
    assert result["rows"] == []
    assert result["total"]["net_return"] is None


def _device_test_profile():
    return {"start_ts":1796338800,"opening_inventory":{"energy_kwh":0,"cost_basis":0,"basis_known":True}}


def _device_test_config(profile,id="d1",entity="sensor.device_energy"):
    return {"id":id,"name":"Test","energy_entity":entity,"power_entity":"",
            "start_date":"2026-12-04","start_ts":profile["start_ts"],"enabled":True,"create_sensors":False}


def _device_mix_row(start):
    return {"start_ts":start,"end_ts":start+900,"slices":[[start,start+900,1,1,0,.3,.1,None]],
            "inventory":{"energy_kwh":0,"cost_basis":0,"basis_known":True}}


def _device_row(start,**kwargs):
    return {**dict.fromkeys(mod.DEVICE_COLUMNS,0.0),"start_ts":start,"end_ts":start+900,
            "local_day":"2026-12-04","samples":15,"missing_energy":0,
            "energy_kwh":1.0,"grid_kwh":.5,"solar_kwh":.5,"cost":.2,"grid_cost":.15,
            "solar_cost":.05,"priced_kwh":1,"grid_priced_kwh":.5,"solar_priced_kwh":.5,**kwargs}


def test_schema4_migration_preserves_all_original_accounting(tmp_path):
    ledger=mod.Ledger(None,tmp_path/"ledger.db")
    ledger._initialize()
    _basis_row(ledger,0,15,battery_profit=.25)
    original=_basis_rows(ledger)
    ac={"id":"p1","start_ts":1796338800}
    ledger._activate_cashflow_profile(ac)
    ledger._append_cashflow(ac,[_cashflow_test_row(ac["start_ts"])])
    before=ledger._cashflow_summary(ac,"2026-12-04","2026-12-01")
    with ledger._connection() as conn:
        for table in ("device_mix","tracked_devices","device_ledger"):
            conn.execute("DROP TABLE "+table)
        conn.execute("UPDATE meta SET value='4' WHERE key='schema_version'")
    ledger._initialize()
    assert ledger._get_meta("schema_version")=="5"
    assert _basis_rows(ledger)==original
    assert ledger._cashflow_summary(ac,"2026-12-04","2026-12-01")==before
    assert ledger._device_configs()==[]


def test_device_mix_shared_cursor_and_immutable_profiles(tmp_path):
    ledger=mod.Ledger(None,tmp_path/"ledger.db")
    ledger._initialize()
    profile=_device_test_profile()
    start=profile["start_ts"]
    d1=_device_test_config(profile)
    ledger._device_add(profile,d1)
    with pytest.raises(ValueError,match="duplicate"):
        ledger._device_add(profile,_device_test_config(profile,"d2"))
    d2=_device_test_config(profile,"d2","sensor.other_energy")
    ledger._device_add(profile,d2)
    with pytest.raises(ValueError,match="profile_changed"):
        ledger._device_add({**profile,"start_ts":start+900},_device_test_config(profile,"d3","sensor.third"))
    ledger._device_append_mix(profile,[_device_mix_row(start),_device_mix_row(start+900)])
    with pytest.raises(ValueError,match="noncontiguous"):
        ledger._device_append_mix(profile,[_device_mix_row(start)])
    assert ledger._device_read_mix(start,start+1800)[0]["slices"]==_device_mix_row(start)["slices"]
    ledger._device_append_rows({"d1":[_device_row(start)],"d2":[_device_row(start,energy_kwh=0.5)]})
    with pytest.raises(ValueError,match="noncontiguous"):
        ledger._device_append_rows({"d1":[_device_row(start)]})
    ledger._device_set_enabled("d2",False)
    with pytest.raises(ValueError,match="not_active"):
        ledger._device_append_rows({"d2":[_device_row(start+900)]})
    restored=mod.Ledger(None,tmp_path/"ledger.db")
    restored._initialize()
    assert restored._device_profile()==profile
    assert restored._device_mix_checkpoint(profile)[0]==start+1800
    assert [r["cursor"] for r in restored._device_configs()]==[start+900,start+900]
    restored._device_append_rows({"d1":[_device_row(start+900)]})
    summary=restored._device_summary("2026-12-04","2026-12-01","2026-01-01")
    assert summary[0]["periods"]["today"]["cost"]==pytest.approx(.4)
    assert summary[0]["periods"]["today"]["average_price"]==pytest.approx(.2)


@pytest.mark.parametrize("granularity",["quarter","hour","day","month"])
def test_device_chart_totals_and_priced_energy_averages(tmp_path,granularity):
    ledger=mod.Ledger(None,tmp_path/"ledger.db")
    ledger._initialize()
    p=_device_test_profile()
    start=p["start_ts"]
    ledger._device_add(p,_device_test_config(p))
    ledger._device_append_mix(p,[_device_mix_row(start),_device_mix_row(start+900)])
    ledger._device_append_rows({"d1":[_device_row(start),_device_row(start+900,
        energy_kwh=2,grid_kwh=1,solar_kwh=0,battery_kwh=1,priced_kwh=1,grid_priced_kwh=1,
        solar_priced_kwh=0,cost=.4,grid_cost=.4,solar_cost=0)]})
    chart=ledger._device_chart("d1",datetime.fromtimestamp(start-900,timezone.utc).isoformat(),
        datetime.fromtimestamp(start+1800,timezone.utc).isoformat(),granularity,"Europe/Amsterdam")
    assert len(chart["rows"])==(2 if granularity=="quarter" else 1)
    assert chart["total"]["energy_kwh"]==pytest.approx(3)
    assert chart["total"]["priced_kwh"]==pytest.approx(2)
    assert chart["total"]["average_price"]==pytest.approx(.3)
    assert chart["total"]["energy_complete"]
    assert chart["total"]["sources_complete"]
    assert not chart["total"]["cost_complete"]


def test_device_summary_missing_energy_is_not_zero(tmp_path):
    ledger=mod.Ledger(None,tmp_path/"ledger.db")
    ledger._initialize()
    p=_device_test_profile()
    start=p["start_ts"]
    ledger._device_add(p,_device_test_config(p))
    ledger._device_append_mix(p,[_device_mix_row(start)])
    ledger._device_append_rows({"d1":[_device_row(start,**dict.fromkeys(mod.DEVICE_COLUMNS,0.0),missing_energy=15)]})
    data=ledger._device_summary("2026-12-04","2026-12-01","2026-01-01")[0]["periods"]["total"]
    assert data["energy_kwh"] is None
    assert data["cost"] is None
    assert not data["energy_complete"]
