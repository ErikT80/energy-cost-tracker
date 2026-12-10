"""Regression tests for source-availability classification."""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest
import importlib.util
from pathlib import Path
import sys
from types import ModuleType, SimpleNamespace

ROOT = Path(__file__).parents[1]
INTEGRATION = ROOT / "custom_components" / "energy_cost_tracker"


def _install_homeassistant_stubs() -> None:
    homeassistant = ModuleType("homeassistant")
    const = ModuleType("homeassistant.const")
    core = ModuleType("homeassistant.core")
    helpers = ModuleType("homeassistant.helpers")
    helpers_event = ModuleType("homeassistant.helpers.event")
    util = ModuleType("homeassistant.util")
    dt_mod = ModuleType("homeassistant.util.dt")
    conversion = ModuleType("homeassistant.util.unit_conversion")

    class UnitOfEnergy:
        KILO_WATT_HOUR = "kWh"

    class EnergyConverter:
        VALID_UNITS = {"Wh", "kWh", "MWh"}

        @staticmethod
        def converter_factory(_from, _to):
            return lambda value: value

    const.UnitOfEnergy = UnitOfEnergy
    core.Event = object
    core.EventStateChangedData = object
    core.HomeAssistant = object
    core.callback = lambda func: func
    helpers_event.async_track_point_in_utc_time = lambda *args, **kwargs: None
    helpers_event.async_track_state_change_event = lambda *args, **kwargs: None
    helpers_event.async_track_time_interval = lambda *args, **kwargs: None
    dt_mod.utcnow = lambda: datetime.now(timezone.utc)
    dt_mod.now = lambda: datetime.now(timezone.utc)
    dt_mod.as_utc = lambda value: value.astimezone(timezone.utc)
    dt_mod.get_time_zone = lambda _name: timezone.utc
    conversion.EnergyConverter = EnergyConverter
    util.dt = dt_mod

    sys.modules.update({
        "homeassistant": homeassistant,
        "homeassistant.const": const,
        "homeassistant.core": core,
        "homeassistant.helpers": helpers,
        "homeassistant.helpers.event": helpers_event,
        "homeassistant.util": util,
        "homeassistant.util.dt": dt_mod,
        "homeassistant.util.unit_conversion": conversion,
    })


def _load_runtime_module():
    _install_homeassistant_stubs()
    package_name = "_ect_source_availability_test"
    package = ModuleType(package_name)
    package.__path__ = [str(INTEGRATION)]
    sys.modules[package_name] = package
    module_name = f"{package_name}.runtime"
    spec = importlib.util.spec_from_file_location(module_name, INTEGRATION / "runtime.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


RUNTIME = _load_runtime_module()


def _runtime():
    entry = SimpleNamespace(
        data={
            RUNTIME.CONF_GRID_IMPORT_ENERGY: "sensor.grid_import",
            RUNTIME.CONF_GRID_EXPORT_ENERGY: "sensor.grid_export",
            RUNTIME.CONF_BATTERY_CHARGE_ENERGY: ["sensor.bat1_charge", "sensor.bat2_charge"],
            RUNTIME.CONF_BATTERY_DISCHARGE_ENERGY: ["sensor.bat1_discharge", "sensor.bat2_discharge"],
            RUNTIME.CONF_BATTERY_POWER: ["sensor.bat1_power", "sensor.bat2_power"],
        },
        options={},
    )
    hass = SimpleNamespace(config=SimpleNamespace(time_zone="UTC", currency="EUR"))
    return RUNTIME.EnergyCostRuntime(hass, entry, SimpleNamespace())


def test_battery_energy_unavailability_is_degraded_not_critical():
    runtime = _runtime()
    critical, degraded = runtime._split_unavailable_energy_sources(
        ["sensor.bat1_charge", "sensor.grid_export"]
    )
    assert critical == ["sensor.grid_export"]
    assert degraded == ["sensor.bat1_charge"]


def test_battery_power_sensors_are_not_cumulative_accounting_sources():
    runtime = _runtime()
    configured = runtime._configured_energy_entities()
    assert "sensor.bat1_power" not in configured
    assert "sensor.bat2_power" not in configured
    assert "sensor.bat1_charge" in configured
    assert "sensor.bat1_discharge" in configured


def _live_runtime(tmp_path):
    runtime = _runtime()
    start = datetime(2026, 12, 4, 23, 12, tzinfo=timezone.utc)
    states = {
        entity: SimpleNamespace(state="10", attributes={"unit_of_measurement": "kWh"})
        for entity in runtime._configured_energy_entities()
    }
    runtime.hass.states = states
    async def executor(func, *args):
        return func(*args)
    runtime.hass.async_add_executor_job = executor
    runtime.ledger = RUNTIME.Ledger(runtime.hass, tmp_path / "ledger.db")
    runtime.ledger._initialize()
    runtime.inventory = RUNTIME.BatteryInventory(energy_kwh=4.0, cost_basis=1.0, basis_known=True)
    for key, entity in runtime._battery_counter_map().items():
        runtime.ledger._observe_source(key, entity, 10.0, start.isoformat())
    runtime.ledger._set_meta("last_tick", start.isoformat())
    return runtime, states, start


@pytest.mark.parametrize("restart", [False, True])
def test_short_unchanged_fleet_outage_preserves_basis(tmp_path, restart):
    runtime, states, start = _live_runtime(tmp_path)
    async def scenario():
        entity = "sensor.bat1_charge"
        states[entity].state = "unavailable"
        assert await runtime._async_update_battery_outage(start + timedelta(minutes=1), {entity}, False)
        assert runtime.inventory.basis_known
        await runtime._async_save_inventory()
        if restart:
            runtime._battery_outage = None
            runtime._degraded_battery_sources.clear()
            await runtime._async_load_inventory()
            await runtime._async_load_degraded_battery_sources()
        states[entity].state = "10"
        assert not await runtime._async_update_battery_outage(start + timedelta(minutes=3), set(), False)
        assert runtime.inventory.basis_known
        assert runtime.inventory.energy_kwh == 4.0
        assert runtime.inventory.cost_basis == 1.0
        assert all(row["segment"] == 1 for row in runtime.ledger._source_states())
    asyncio.run(scenario())


@pytest.mark.parametrize("entity,value,minutes", [
    ("sensor.bat1_charge", "10.1", 2),
    ("sensor.bat2_discharge", "10.1", 2),
    ("sensor.bat1_charge", "0", 2),
    ("sensor.bat1_charge", "10", 6),
])
def test_unsafe_recovery_rebaselines_fleet(tmp_path, entity, value, minutes):
    runtime, states, start = _live_runtime(tmp_path)
    async def scenario():
        missing = "sensor.bat1_charge"
        states[missing].state = "unavailable"
        assert await runtime._async_update_battery_outage(start + timedelta(minutes=1), {missing}, False)
        states[missing].state = "10"
        states[entity].state = value
        assert await runtime._async_update_battery_outage(start + timedelta(minutes=minutes), set(), False)
        assert not runtime.inventory.basis_known
        assert all(row["segment"] == 2 for row in runtime.ledger._source_states())
        assert runtime._battery_outage is None
        for key, source in runtime._battery_counter_map().items():
            delta, _quality = await runtime._source_delta(key, source, start + timedelta(minutes=minutes+1))
            assert delta == 0
    asyncio.run(scenario())


def test_observed_fleet_movement_latches_even_if_reading_returns(tmp_path):
    runtime, states, start = _live_runtime(tmp_path)
    async def scenario():
        missing = "sensor.bat1_charge"
        states[missing].state = "unavailable"
        states["sensor.bat2_discharge"].state = "10.1"
        assert await runtime._async_update_battery_outage(start + timedelta(minutes=1), {missing}, False)
        assert not runtime.inventory.basis_known
        states[missing].state = "10"
        states["sensor.bat2_discharge"].state = "10"
        assert await runtime._async_update_battery_outage(start + timedelta(minutes=2), set(), False)
        assert not runtime.inventory.basis_known
    asyncio.run(scenario())


def test_legacy_rc4_checkpoint_recovery_is_conservative(tmp_path):
    runtime, states, start = _live_runtime(tmp_path)
    async def scenario():
        await runtime.ledger.async_set_meta("degraded_battery_sources", '["sensor.bat1_charge"]')
        await runtime._async_load_degraded_battery_sources()
        assert await runtime._async_update_battery_outage(start + timedelta(minutes=1), set(), False)
        assert not runtime.inventory.basis_known
    asyncio.run(scenario())


@pytest.mark.parametrize("value", ["nan", "inf", "-inf", "-1"])
def test_invalid_cumulative_energy_rejected(value):
    assert RUNTIME._energy_kwh(SimpleNamespace(state=value, attributes={"unit_of_measurement": "kWh"})) is None


def test_investment_start_uses_local_midnight_and_preserves_total(tmp_path, monkeypatch):
    runtime, states, start = _live_runtime(tmp_path)
    runtime.hass.config.time_zone = "Europe/Amsterdam"
    tz = ZoneInfo("Europe/Amsterdam")
    monkeypatch.setattr(RUNTIME.dt_util, "get_time_zone", lambda _name: tz)
    monkeypatch.setattr(RUNTIME.dt_util, "now", lambda: datetime(2026, 12, 5, 12, tzinfo=tz))
    runtime.entry.options[RUNTIME.CONF_BATTERY_INVESTMENT_START] = "2026-12-05"
    for a, b, profit in [
        ("2026-12-04T22:45:00+00:00", "2026-12-04T23:00:00+00:00", 3.0),
        ("2026-12-04T23:00:00+00:00", "2026-12-04T23:15:00+00:00", 2.0),
    ]:
        runtime.ledger._insert_interval({"start_ts": a, "end_ts": b, "seconds": 900.0,
            "battery_profit": profit, "net_cost": 0.0, "quality": "exact"})
    asyncio.run(runtime.async_refresh_summary())
    assert runtime.summary["periods"]["total"]["battery_profit"] == pytest.approx(5.0)
    assert runtime.summary["periods"]["battery_investment"]["battery_profit"] == pytest.approx(2.0)
    assert runtime.summary["periods"]["battery_investment"]["period_start"] == "2026-12-05T00:00:00+01:00"


def test_outage_grid_accounting_continues_and_soc_cannot_clear_basis(tmp_path, monkeypatch):
    runtime, states, start = _live_runtime(tmp_path)
    runtime.config[RUNTIME.CONF_BATTERY_SOC] = ["sensor.soc1", "sensor.soc2"]
    for entity in runtime.config[RUNTIME.CONF_BATTERY_SOC]:
        states[entity] = SimpleNamespace(state="5", attributes={})
    runtime.config[RUNTIME.CONF_IMPORT_PRICE] = "sensor.price"
    states["sensor.price"] = SimpleNamespace(state="0.25", attributes={"unit_of_measurement": "EUR/kWh"})
    runtime.ledger._observe_source("grid_import", "sensor.grid_import", 10.0, start.isoformat())
    runtime.ledger._observe_source("grid_export", "sensor.grid_export", 10.0, start.isoformat())
    now = [start + timedelta(minutes=1)]
    monkeypatch.setattr(RUNTIME.dt_util, "utcnow", lambda: now[0])
    monkeypatch.setattr(RUNTIME.dt_util, "now", lambda: now[0])
    states["sensor.bat1_charge"].state = "unavailable"
    states["sensor.bat2_discharge"].state = "10.1"
    states["sensor.grid_import"].state = "10.1"
    async def scenario():
        await runtime.async_process_tick(force_flush=True)
        assert runtime.summary["live"]["accounting_degraded"]
        assert not runtime.inventory.basis_known
        assert runtime.inventory.energy_kwh == 4.0
        total = runtime.summary["periods"]["total"]
        assert total["grid_import_kwh"] == pytest.approx(0.1)
        assert total["import_cost"] == pytest.approx(0.025)
        assert total["incomplete_battery_intervals"] == 1
        states["sensor.bat1_charge"].state = "10"
        now[0] += timedelta(minutes=1)
        await runtime.async_process_tick(force_flush=True)
        assert not runtime.inventory.basis_known
        now[0] += timedelta(minutes=1)
        await runtime.async_process_tick(force_flush=True)
        assert runtime.inventory.basis_known
        assert runtime.inventory.energy_kwh == 0.0
    asyncio.run(scenario())


def test_current_initialization_requires_fresh_unchanged_preview(tmp_path, monkeypatch):
    runtime, states, start = _live_runtime(tmp_path)
    runtime.inventory.basis_known = False
    now = [start + timedelta(minutes=1)]
    monkeypatch.setattr(RUNTIME.dt_util, "utcnow", lambda: now[0])
    monkeypatch.setattr(RUNTIME.dt_util, "now", lambda: now[0])

    async def scenario():
        preview = await runtime.async_repair_battery_basis("", 1.5, 0.0, False)
        assert preview["live_inventory_initialized"]
        assert not runtime.inventory.basis_known
        states["sensor.bat1_charge"].state = "10.1"
        now[0] += timedelta(minutes=1)
        with pytest.raises(ValueError, match="preview_changed"):
            await runtime.async_repair_battery_basis(
                "", 1.5, 0.0, True, preview["preview_token"]
            )
        preview = await runtime.async_repair_battery_basis("", 1.6, 0.0, False)
        result = await runtime.async_repair_battery_basis(
            "", 1.6, 0.0, True, preview["preview_token"]
        )
        assert result["applied"]
        assert runtime.inventory.basis_known
        assert runtime.inventory.energy_kwh == pytest.approx(1.6)
        assert runtime.inventory.cost_basis == 0
        await runtime._async_load_inventory()
        assert runtime.inventory.basis_known

    asyncio.run(scenario())


def test_ac_cashflow_does_not_require_known_internal_inventory(tmp_path):
    runtime, states, start = _live_runtime(tmp_path)
    runtime.inventory.basis_known = False
    profile = {"id": "p1", "start_ts": 1796338800, "start_date": "2026-12-04",
               "timezone": "Europe/Amsterdam"}
    runtime.ledger._activate_cashflow_profile(profile)
    runtime.ledger._append_cashflow(profile, [{
        "start_ts": profile["start_ts"], "end_ts": profile["start_ts"]+900,
        "local_day":"2026-12-04", "samples":15, "charge_kwh":0.1, "discharge_kwh":1.0,
        "charge_cost":0.03, "discharge_value":0.5,
        "missing_charge_kwh":0, "missing_discharge_kwh":0,
        "missing_charge_cost":0, "missing_discharge_value":0,
    }])
    async def scenario():
        await runtime.cashflow.async_load()
        await runtime.async_refresh_summary()
        assert runtime.summary["battery_cashflow"]["total"]["net_return"] == pytest.approx(0.47)
        assert not runtime.inventory.basis_known
        await runtime.cashflow.async_disable()
        assert await runtime.cashflow.async_summary(start) is None
        assert runtime.ledger._cashflow_cursor(profile) == profile["start_ts"] + 900
    asyncio.run(scenario())


def test_recorder_adapter_reads_exact_boundary_and_normalizes_units(monkeypatch):
    module = sys.modules[f"{RUNTIME.__package__}.cashflow_runtime"]
    start = 1796338800
    history_module = ModuleType("homeassistant.components.recorder.history")
    # Emulate Recorder's strict start/end queries and synthetic start state.
    energy = {
        "sensor.c": [(start-60, 10.0), (start, 11.0), (start+900, 12.0),
                     (start+1800, 13.0)],
        "sensor.d": [(start-60, 20.0)],
        "sensor.gi": [(start-60, 100.0)],
        "sensor.ge": [(start-60, 50.0)],
    }
    prices = {"sensor.tariff": [(start-60, 0.25)]}

    def fake_history(hass, begin, end, **kwargs):
        assert kwargs["include_start_time_state"]
        assert not kwargs["minimal_response"]
        assert not kwargs["no_attributes"]
        a, b = begin.timestamp(), end.timestamp()
        result = {}
        for key in kwargs["entity_ids"]:
            points = (energy | prices)[key]
            prior = [point for point in points if point[0] < a]
            selected = ([(a, prior[-1][1])] if prior else []) + [
                point for point in points if a < point[0] < b
            ]
            result[key] = [
                SimpleNamespace(state=str(value),
                    last_updated=datetime.fromtimestamp(ts, timezone.utc),
                    attributes={"unit_of_measurement": "EUR/kWh" if key in prices else "kWh"})
                for ts, value in selected
            ]
        return result

    history_module.get_significant_states = fake_history
    monkeypatch.setitem(sys.modules, "homeassistant.components.recorder.history", history_module)
    profile = {
        "timezone":"Europe/Amsterdam", "charge_entities":["sensor.c"], "discharge_entities":["sensor.d"],
        "grid_import":["sensor.gi"], "grid_export":["sensor.ge"], "pv":[],
        "import_price":"_import_price","export_price":"_export_price",
        "import_entity":"sensor.tariff","export_entity":"sensor.tariff",
        "import_multiplier":1.0,"export_multiplier":1.0,
        "import_adjustment":0.0,"export_adjustment":0.0,
    }
    rows = module._read_and_reconstruct(None, profile, start, start+900)
    rows += module._read_and_reconstruct(None, profile, start+900, start+1800)
    assert [row["charge_kwh"] for row in rows] == pytest.approx([1.0, 1.0])
    assert [row["charge_cost"] for row in rows] == pytest.approx([0.25, 0.25])
    assert all(not row["missing_charge_cost"] for row in rows)



def test_chart_preserves_legacy_fields_and_exposes_ac_projection(tmp_path):
    runtime, states, start = _live_runtime(tmp_path)
    profile = {"id":"p1","start_ts":1796338800,"start_date":"2026-12-04","timezone":"Europe/Amsterdam"}
    runtime.ledger._activate_cashflow_profile(profile)
    runtime.ledger._append_cashflow(profile,[{
        "start_ts":profile["start_ts"],"end_ts":profile["start_ts"]+900,
        "local_day":"2026-12-04","samples":15,"charge_kwh":1.0,"discharge_kwh":.5,
        "charge_cost":.2,"discharge_value":.3,"missing_charge_kwh":0,"missing_discharge_kwh":0,
        "missing_charge_cost":0,"missing_discharge_value":0,
    }])
    async def scenario():
        await runtime.cashflow.async_load()
        a = datetime.fromtimestamp(profile["start_ts"],timezone.utc).isoformat()
        b = datetime.fromtimestamp(profile["start_ts"]+900,timezone.utc).isoformat()
        legacy = await runtime.ledger.async_chart_series(a,b,"quarter","Europe/Amsterdam",runtime.pending_ledger_row)
        chart = await runtime.async_chart_series(a,b,"quarter","Europe/Amsterdam")
        assert chart["rows"] == legacy["rows"]
        assert chart["averages"] == legacy["averages"]
        assert chart["ac_cashflow"]["profile_id"] == "p1"
        assert chart["ac_cashflow"]["rows"][0]["net_return"] == pytest.approx(.1)
    asyncio.run(scenario())


def test_device_tracker_recorder_batch_and_restart(tmp_path,monkeypatch):
    runtime,states,_=_live_runtime(tmp_path)
    tracker=runtime.devices
    module=sys.modules[f"{RUNTIME.__package__}.device_runtime"]
    start=1796338800
    p={"start_ts":start,"timezone":"Europe/Amsterdam",
       "opening_inventory":{"energy_kwh":0,"cost_basis":0,"basis_known":True}}
    device={"id":"d1","name":"Device","energy_entity":"sensor.load","power_entity":"",
            "start_date":"2026-12-04","start_ts":start,"enabled":True,"create_sensors":False}
    runtime.ledger._device_add(p,device)
    monkeypatch.setattr(tracker,"_validate_profile",lambda:None)
    helper=ModuleType("homeassistant.helpers.recorder")
    async def executor(func,*args):
        return func(*args)
    helper.get_instance=lambda hass:SimpleNamespace(async_add_executor_job=executor)
    monkeypatch.setitem(sys.modules,"homeassistant.helpers.recorder",helper)
    def mix(hass,profile,begin,end,inv):
        return [{"start_ts":q,"end_ts":q+900,"slices":[[q,q+900,1,0,0,.2,.1,None]],"inventory":inv}
                for q in range(begin,end,900)]
    def devices(hass,profile,batch,mix_rows):
        from _ect_source_availability_test.device_accounting import reconstruct_device
        return {d["id"]:reconstruct_device(mix_rows,[(start,0),(start+900,1)],p["timezone"]) for d in batch}
    monkeypatch.setattr(module,"_read_mix",mix)
    monkeypatch.setattr(module,"_read_devices",devices)
    async def scenario():
        await tracker.async_load()
        now=datetime.fromtimestamp(start+900+180,timezone.utc)
        assert await tracker.async_update(now)
        summary=await tracker.async_summary(now)
        assert summary["items"][0]["periods"]["total"]["cost"]==pytest.approx(.2)
        assert summary["items"][0]["caught_up"]
        assert not await tracker.async_update(now)
        second=module.DeviceTracker(runtime)
        await second.async_load()
        assert second.configs[0]["cursor"]==start+900
        assert second.profile==p
    asyncio.run(scenario())
