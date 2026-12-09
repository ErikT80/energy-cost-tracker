"""Pure AC cashflow regression tests (no Home Assistant or private data)."""
from __future__ import annotations

import importlib.util
from pathlib import Path
import sys
from types import ModuleType
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

PKG = "_ect_cashflow_test"
root = Path(__file__).parents[1] / "custom_components" / "energy_cost_tracker"
pkg = ModuleType(PKG)
pkg.__path__ = [str(root)]
sys.modules[PKG] = pkg
from _ect_cashflow_test.cashflow import Series, reconstruct


START = int(datetime(2026, 12, 4, tzinfo=ZoneInfo("Europe/Amsterdam")).timestamp())
END = START + 900
PROFILE = {
    "charge_entities": ["c1", "c2"], "discharge_entities": ["d1", "d2"],
    "grid_import": ["gi"], "grid_export": ["ge"], "pv": ["pv"],
    "import_price": "ip", "export_price": "ep", "timezone": "Europe/Amsterdam",
}


def history(**overrides):
    data = {key: [(START, 0.0)] for key in ("c1", "c2", "d1", "d2", "gi", "ge", "pv")}
    data["ip"] = [(START, 0.3)]
    data["ep"] = [(START, 0.1)]
    data.update(overrides)
    return data


def test_free_commissioning_stock_and_later_ac_input_costs():
    data = history(
        c1=[(START, 10.0), (START + 60, 10.5)],
        c2=[(START, 4.0), (START + 60, 4.5)],
        d1=[(START, 20.0), (START + 120, 20.4)],
        d2=[(START, 6.0), (START + 120, 6.6)],
        gi=[(START, 100.0), (START + 60, 101.0)],
        ge=[(START, 20.0), (START + 120, 20.5)],
    )
    row = reconstruct(START, END, data, PROFILE)[0]
    assert row["local_day"] == "2026-12-04"
    assert row["charge_kwh"] == pytest.approx(1.0)
    assert row["discharge_kwh"] == pytest.approx(1.0)
    assert row["charge_cost"] == pytest.approx(0.3)
    # Half is exported and half serves the house.
    assert row["discharge_value"] == pytest.approx(0.2)
    assert row["missing_charge_cost"] == row["missing_discharge_value"] == 0


def test_initial_stock_is_not_a_charge_and_negative_tariffs_are_preserved():
    data = history(
        d1=[(START, 10), (START+60, 11)],
        c1=[(START, 20), (START+120, 21)],
        ip=[(START, 0.4), (START+60, -0.2)],
        ep=[(START, 0.4), (START+60, -0.2)],
    )
    row = reconstruct(START, END, data, PROFILE)[0]
    assert row["discharge_value"] == pytest.approx(0.4)
    assert row["charge_cost"] == pytest.approx(-0.2)
    assert row["discharge_value"] - row["charge_cost"] == pytest.approx(0.6)


def test_pv_opportunity_cost_and_standby_are_included():
    data = history(
        c1=[(START, 1.0), (START+60, 1.2), (START+120, 1.201)],
        pv=[(START, 0), (START+60, 0.2)],
        gi=[(START, 0), (START+120, 0.001)],
    )
    row = reconstruct(START, END, data, PROFILE)[0]
    assert row["charge_kwh"] == pytest.approx(0.201)
    assert row["charge_cost"] == pytest.approx(0.0203)


def test_equal_tariff_does_not_require_grid_or_pv_for_valuation():
    data = history(
        c1=[(START, 0), (START+60, 1)],
        d1=[(START, 0), (START+120, 2)],
        ip=[(START, 0.25)], ep=[(START, 0.25)],
    )
    for entity in ("gi", "ge", "pv"):
        data.pop(entity)
    row = reconstruct(START, END, data, PROFILE)[0]
    assert row["charge_cost"] == pytest.approx(0.25)
    assert row["discharge_value"] == pytest.approx(0.5)
    assert not row["missing_charge_cost"]
    assert not row["missing_discharge_value"]


def test_unavailable_ac_meter_is_not_zero_and_other_direction_can_be_valued():
    data = history(
        c1=[(START, None), (START+60, 10)],
        d1=[(START, 0), (START+60, 1)],
        ip=[(START, 0.25)], ep=[(START, 0.25)],
    )
    row = reconstruct(START, END, data, PROFILE)[0]
    assert row["missing_charge_kwh"] == 1
    assert row["missing_charge_cost"] == 1
    assert row["discharge_value"] == pytest.approx(0.25)
    assert not row["missing_discharge_value"]


@pytest.mark.parametrize("points,expected", [
    ([(0, 3.0), (10, None), (20, 3.0)], 0.0),
    ([(0, 3.0), (10, None), (20, 4.0)], None),
    ([(0, 3.0), (10, 0.0), (20, 4.0)], None),
    ([(10, 1.0), (20, 2.0)], None),
])
def test_counter_gap_reset_or_missing_baseline(points, expected):
    assert Series(points).delta(0, 20) == expected


def test_tariff_change_inside_minute_splits_valuation_without_double_count():
    data = history(
        c1=[(START, 0), (START+20, 0.1), (START+50, 0.2)],
        ip=[(START, 0.1), (START+30, 0.5)],
        ep=[(START, 0.1), (START+30, 0.5)],
    )
    row = reconstruct(START, END, data, PROFILE)[0]
    assert row["charge_kwh"] == pytest.approx(0.2)
    assert row["charge_cost"] == pytest.approx(0.06)


def test_missing_different_tariff_allocation_not_invented():
    data = history(c1=[(START, 0), (START+60, 1)])
    data.pop("pv")
    row = reconstruct(START, END, data, PROFILE)[0]
    assert row["charge_kwh"] == 1
    assert row["missing_charge_cost"] == 1


@pytest.mark.parametrize("date,quarters", [((2026, 3, 29), 92), ((2026, 10, 25), 100)])
def test_dst_local_day(date, quarters):
    tz = ZoneInfo("Europe/Amsterdam")
    start = int(datetime(*date, tzinfo=tz).timestamp())
    end = start + quarters * 900
    data = {key: [(start, 0)] for key in ("c1","c2","d1","d2","gi","ge","pv")}
    data.update(ip=[(start,0.2)], ep=[(start,0.2)])
    rows = reconstruct(start,end,data,PROFILE)
    assert len(rows) == quarters
    assert len({row["local_day"] for row in rows}) == 1
    assert rows[-1]["end_ts"] == end


def test_flow_attribution_with_equal_tariffs_and_mixed_sources():
    data = history(
        c1=[(START, 0), (START+60, 2)],
        pv=[(START, 0), (START+60, 1)],
        gi=[(START, 0), (START+60, 1)],
        d1=[(START, 0), (START+120, 1)],
        ge=[(START, 0), (START+120, 0.4)],
        ip=[(START, 0.25)], ep=[(START, 0.25)],
    )
    row = reconstruct(START, END, data, PROFILE)[0]
    assert row["charge_from_solar_kwh"] == pytest.approx(1)
    assert row["charge_from_grid_kwh"] == pytest.approx(1)
    assert row["discharge_to_home_kwh"] == pytest.approx(0.6)
    assert row["discharge_to_grid_kwh"] == pytest.approx(0.4)
    assert row["charge_cost"] == pytest.approx(0.5)
    assert row["discharge_value"] == pytest.approx(0.25)
    for field in ("charge_from_solar_kwh","charge_from_grid_kwh",
                  "discharge_to_home_kwh","discharge_to_grid_kwh"):
        assert row["missing_" + field] == 0


def test_equal_tariff_keeps_finances_known_when_source_attribution_missing():
    data = history(c1=[(START,0),(START+60,1)],
                   d1=[(START,0),(START+120,2)],
                   ip=[(START,.25)],ep=[(START,.25)])
    data.pop("gi")
    row = reconstruct(START, END, data, PROFILE)[0]
    assert row["charge_cost"] == pytest.approx(.25)
    assert row["discharge_value"] == pytest.approx(.5)
    assert row["missing_charge_cost"] == row["missing_discharge_value"] == 0
    assert row["missing_charge_from_solar_kwh"] == 1
    assert row["missing_charge_from_grid_kwh"] == 1
    assert row["missing_discharge_to_home_kwh"] == 1
    assert row["missing_discharge_to_grid_kwh"] == 1
