"""Device energy mix and weighted battery-cost model tests."""
from __future__ import annotations

from pathlib import Path
import sys
from types import ModuleType
from datetime import datetime
from zoneinfo import ZoneInfo
import pytest

PKG="_ect_device_test"
pkg=ModuleType(PKG)
pkg.__path__=[str(Path(__file__).parents[1]/"custom_components"/"energy_cost_tracker")]
sys.modules[PKG]=pkg
from _ect_device_test.device_accounting import reconstruct_mix,reconstruct_device,_internal_delta
from _ect_device_test.cashflow import Series

START=int(datetime(2026,12,4,tzinfo=ZoneInfo("Europe/Amsterdam")).timestamp())
PROFILE={
    "timezone":"Europe/Amsterdam","grid_import":["gi"],"grid_export":["ge"],"pv":["pv"],
    "charge_entities":[],"discharge_entities":[],"dc_charge":[],"dc_discharge":[],
    "soc_entities":[],"empty_soc":5.0,
}
BATTERY={
    **PROFILE,"charge_entities":["ac_c"],"discharge_entities":["ac_d"],
    "dc_charge":["dc_c"],"dc_discharge":["dc_d"],"soc_entities":["soc"]
}
EMPTY={"energy_kwh":0.0,"cost_basis":0.0,"basis_known":True}


def history(**kwargs):
    data={key:[(START,0.0)] for key in ("gi","ge","pv","ac_c","ac_d","dc_c","dc_d")}
    data.update(_import_price=[(START,.30)],_export_price=[(START,.10)],soc=[(START,50.0)])
    data.update(kwargs)
    return data


def test_proportional_grid_and_solar_cost_and_no_extra_invoice_cost():
    data=history(gi=[(START,0),(START+60,1)],pv=[(START,0),(START+60,1)])
    mix=reconstruct_mix(START,START+900,data,PROFILE,EMPTY)
    first=reconstruct_device(mix,[(START,10),(START+60,11)],PROFILE["timezone"])[0]
    second=reconstruct_device(mix,[(START,20),(START+60,20.5)],PROFILE["timezone"])[0]
    assert first["energy_kwh"]==1
    assert first["grid_kwh"]==pytest.approx(.5)
    assert first["solar_kwh"]==pytest.approx(.5)
    assert first["cost"]==pytest.approx(.20)
    assert second["cost"]==pytest.approx(.10)
    assert first["priced_kwh"]==pytest.approx(1)
    assert first["unknown_kwh"]==0


def test_battery_dc_charge_and_ac_output_include_conversion_losses_and_exports():
    data=history(gi=[(START,0),(START+60,1)],
                 ac_c=[(START,0),(START+60,1)],
                 dc_c=[(START,0),(START+60,.8)],
                 dc_d=[(START,0),(START+960,.8)],
                 ac_d=[(START,0),(START+960,.72)],
                 ge=[(START,0),(START+960,.22)],
                 _import_price=[(START,.20),(START+900,.50)])
    mix=reconstruct_mix(START,START+1800,data,BATTERY,EMPTY)
    assert mix[0]["inventory"]["cost_basis"]==pytest.approx(.20)
    assert mix[0]["inventory"]["energy_kwh"]==pytest.approx(.8)
    result=reconstruct_device(mix,[(START,0),(START+960,.5)],PROFILE["timezone"])[1]
    assert result["battery_kwh"]==pytest.approx(.5)
    assert result["battery_cost"]==pytest.approx(.5*.20/.72)
    assert result["cost"]==pytest.approx(.5*.20/.72)
    assert mix[1]["inventory"]["energy_kwh"]==0


def test_internal_standby_discharge_is_loss_not_unknown_basis():
    data=history(dc_d=[(START,0),(START+60,.01),(START+960,.91)],
                 ac_d=[(START,0),(START+960,.8)])
    mix=reconstruct_mix(START,START+1800,data,BATTERY,
                        {"energy_kwh":1,"cost_basis":.2,"basis_known":True})
    assert mix[0]["inventory"]["basis_known"]
    assert mix[0]["inventory"]["cost_basis"]==pytest.approx(.198)
    result=reconstruct_device(mix,[(START,0),(START+960,.8)],PROFILE["timezone"])[1]
    assert result["battery_cost"]==pytest.approx(.18)
    assert result["priced_kwh"]==pytest.approx(.8)


def test_opening_stock_free_and_missing_basis_are_distinct():
    data=history(ac_d=[(START,0),(START+60,.8)],dc_d=[(START,0),(START+60,1)])
    energy=[(START,0),(START+60,.8)]
    known=reconstruct_mix(START,START+900,data,BATTERY,
                          {"energy_kwh":1,"cost_basis":0,"basis_known":True})
    unknown=reconstruct_mix(START,START+900,data,BATTERY,
                            {"energy_kwh":1,"cost_basis":0,"basis_known":False})
    a=reconstruct_device(known,energy,PROFILE["timezone"])[0]
    b=reconstruct_device(unknown,energy,PROFILE["timezone"])[0]
    assert a["cost"]==0 and a["priced_kwh"]==pytest.approx(.8)
    assert b["battery_kwh"]==pytest.approx(.8)
    assert b["priced_kwh"]==0


def test_short_internal_counter_gap_with_movement_can_be_recovered():
    assert _internal_delta(Series([(0,2),(50,None),(80,2.1),(900,2.2)]),0,900)==pytest.approx(.2)
    assert _internal_delta(Series([(0,2),(50,None),(400,2.1),(900,2.2)]),0,900) is None
    assert _internal_delta(Series([(0,2),(50,None),(80,0.1),(900,2.2)]),0,900) is None
    assert _internal_delta(Series([(0,None),(80,2.1),(900,2.2)]),0,900) is None


def test_unknown_inventory_recovers_only_after_empty_observation():
    data=history(ac_c=[(START,0),(START+960,1)],dc_c=[(START,0),(START+960,.8)],
                 gi=[(START,0),(START+960,1)],
                 ac_d=[(START,0),(START+60,.8),(START+1860,1.52)],
                 dc_d=[(START,0),(START+60,1),(START+1860,1.8)],
                 soc=[(START,50),(START+800,5),(START+960,80)])
    mix=reconstruct_mix(START,START+2700,data,BATTERY,
                        {"energy_kwh":1,"cost_basis":0,"basis_known":False})
    assert mix[0]["inventory"]["basis_known"]
    result=reconstruct_device(mix,[(START,0),(START+60,.8),(START+1860,1.52)],PROFILE["timezone"])
    assert result[0]["priced_kwh"]==0
    assert result[2]["priced_kwh"]==pytest.approx(.72)
    assert result[2]["cost"]==pytest.approx(.30)


def test_mismatched_household_energy_is_retained_as_unknown_not_invented():
    data=history(gi=[(START,0),(START+60,.5)])
    mix=reconstruct_mix(START,START+900,data,PROFILE,EMPTY)
    row=reconstruct_device(mix,[(START,0),(START+60,1)],PROFILE["timezone"])[0]
    assert row["energy_kwh"]==1
    assert row["grid_kwh"]==pytest.approx(.5)
    assert row["unknown_kwh"]==pytest.approx(.5)
    assert row["priced_kwh"]==pytest.approx(.5)


def test_missing_device_or_grid_history_does_not_invent_cost():
    data=history()
    data.pop("gi")
    mix=reconstruct_mix(START,START+900,data,PROFILE,EMPTY)
    row=reconstruct_device(mix,[(START,0),(START+60,1)],PROFILE["timezone"])[0]
    assert row["unknown_kwh"]==1
    assert row["priced_kwh"]==0
    missing=reconstruct_device(mix,[],PROFILE["timezone"])[0]
    assert missing["missing_energy"]==missing["samples"]


def test_tariff_change_inside_minute_and_negative_prices():
    data=history(gi=[(START,0),(START+20,.1),(START+50,.2)],
                 _import_price=[(START,.1),(START+30,-.2)])
    mix=reconstruct_mix(START,START+900,data,PROFILE,EMPTY)
    row=reconstruct_device(mix,[(START,0),(START+20,.1),(START+50,.2)],PROFILE["timezone"])[0]
    assert row["cost"]==pytest.approx(-.01)
    assert row["energy_kwh"]==pytest.approx(.2)


@pytest.mark.parametrize("date,quarters",[((2026,3,29),92),((2026,10,25),100)])
def test_dst_quarter_count_and_local_day(date,quarters):
    start=int(datetime(*date,tzinfo=ZoneInfo(PROFILE["timezone"])).timestamp())
    end=start+quarters*900
    data={k:[(start,0.)] for k in ("gi","ge","pv")}
    data.update(_import_price=[(start,.2)],_export_price=[(start,.1)])
    rows=reconstruct_mix(start,end,data,PROFILE,EMPTY)
    result=reconstruct_device(rows,[(start,0.)],PROFILE["timezone"])
    assert len(result)==quarters
    assert len({r["local_day"] for r in result})==1
