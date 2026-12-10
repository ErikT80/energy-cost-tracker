"""Recorder-backed device tracker sharing one immutable household source profile."""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import logging
import math
import re
from uuid import uuid4
from zoneinfo import ZoneInfo

from .cashflow import QUARTER
from .cashflow_runtime import _source_signature, _ids, RECORDER_LAG, CHUNK_SECONDS
from .const import (
    CONF_BATTERY_CHARGE_ENERGY, CONF_BATTERY_DISCHARGE_ENERGY,
    CONF_BATTERY_POWER, CONF_BATTERY_SOC, CONF_BATTERY_EMPTY_SOC, DEFAULTS,
)
from .device_accounting import reconstruct_mix, reconstruct_device

_LOGGER = logging.getLogger(__name__)
BATCH_SIZE = 12


def _utc(ts):
    return datetime.fromtimestamp(ts, timezone.utc)


def _internal_signature(config):
    return {
        "dc_charge": _ids(config.get(CONF_BATTERY_CHARGE_ENERGY)),
        "dc_discharge": _ids(config.get(CONF_BATTERY_DISCHARGE_ENERGY)),
        "soc_entities": _ids(config.get(CONF_BATTERY_SOC)),
        "empty_soc": float(config.get(CONF_BATTERY_EMPTY_SOC, DEFAULTS[CONF_BATTERY_EMPTY_SOC])),
    }


def _has_battery(config):
    return any(config.get(key) for key in (CONF_BATTERY_CHARGE_ENERGY,
                                          CONF_BATTERY_DISCHARGE_ENERGY,CONF_BATTERY_POWER))


def _signature(runtime):
    signature = {**_source_signature(runtime.config), **_internal_signature(runtime.config),
                 "timezone": runtime.hass.config.time_zone}
    ac = runtime.cashflow.profile
    if _has_battery(runtime.config) and not ac:
        raise ValueError("device_requires_ac_battery_tracking")
    signature["charge_entities"] = list(ac["charge_entities"]) if ac else []
    signature["discharge_entities"] = list(ac["discharge_entities"]) if ac else []
    # An AC meter must not be interpreted as a second independent internal DC meter.
    ac_meters = set(signature["charge_entities"] + signature["discharge_entities"])
    if ac_meters & set(signature["dc_charge"] + signature["dc_discharge"]):
        signature["dc_charge"] = []
        signature["dc_discharge"] = []
    return signature


def _date_start(value, tz):
    day = datetime.strptime(value,"%Y-%m-%d")
    if day.date().isoformat() != value or day.date() > datetime.now(tz).date():
        raise ValueError("device_invalid_date")
    stamp = int(day.replace(tzinfo=tz).timestamp())
    if stamp % QUARTER:
        raise ValueError("device_invalid_date")
    return stamp


def _history(hass, entities, start, end):
    from homeassistant.components.recorder.history import get_significant_states
    if not entities:
        return {}
    return get_significant_states(
        hass,_utc(start)-timedelta(microseconds=1),_utc(end)+timedelta(microseconds=1),
        entity_ids=sorted(set(entities)),include_start_time_state=True,
        significant_changes_only=True,minimal_response=False,no_attributes=False,
    )


def _read_mix(hass, profile, start, end, inventory):
    from .runtime import _energy_kwh, _float_state, _price_per_kwh

    energy = sorted(set(entity for field in (
        "grid_import","grid_export","pv","charge_entities","discharge_entities",
        "dc_charge","dc_discharge") for entity in profile[field]))
    states = _history(hass,energy+profile["soc_entities"]+
                      [profile["import_entity"],profile["export_entity"]],start,end)
    def points(entity,convert):
        return [(s.last_updated.timestamp(),convert(s)) for s in states.get(entity,[])]
    data = {entity:points(entity,_energy_kwh) for entity in energy}
    data.update({entity:points(entity,_float_state) for entity in profile["soc_entities"]})
    for key in ("import","export"):
        data["_"+key+"_price"] = points(
            profile[key+"_entity"],
            lambda state: _price_per_kwh(state,profile[key+"_multiplier"],profile[key+"_adjustment"]),
        )
    return reconstruct_mix(start,end,data,profile,inventory)


def _read_devices(hass, profile, devices, mix):
    from .runtime import _energy_kwh
    if not mix:
        return {}
    states = _history(hass,[d["energy_entity"] for d in devices],
                      mix[0]["start_ts"],mix[-1]["end_ts"])
    return {
        d["id"]:reconstruct_device(mix,[(s.last_updated.timestamp(),_energy_kwh(s))
                     for s in states.get(d["energy_entity"],[])],profile["timezone"])
        for d in devices
    }


class DeviceTracker:
    """Optional independent accounting; all writes use the existing backup barrier."""
    def __init__(self,runtime):
        self.runtime = runtime
        self.hass = runtime.hass
        self.profile = None
        self.configs = []
        self._lock = asyncio.Lock()
        self._stopped = False
        self._cache = None
        self._cache_day = ""
        self._revision = 0
        self.error = None

    @property
    def ledger(self):
        return self.runtime.ledger

    async def _db(self,func,*args):
        return await self.ledger._async_run(func,*args)

    async def async_load(self):
        self.profile = await self._db(self.ledger._device_profile)
        self.configs = await self._db(self.ledger._device_configs)

    async def async_stop(self):
        self._stopped = True
        async with self._lock:
            pass

    def _blocked(self):
        return self._stopped or self.runtime._backup_in_progress

    def _invalidate(self):
        self._cache = None
        self._revision += 1

    def _validate_profile(self):
        current = _signature(self.runtime)
        if any(self.profile.get(k) != v for k,v in current.items()):
            raise ValueError("device_source_configuration_changed")

    async def async_add(self, name, energy_entity, power_entity, start_date,
                        mix_start_date, opening_energy, opening_price, create_sensors):
        from .runtime import _energy_kwh
        from homeassistant.helpers.recorder import get_instance

        name = name.strip()
        if not name or len(name)>100:
            raise ValueError("device_invalid_name")
        if not re.fullmatch(r"sensor\.[a-z0-9_]+",energy_entity):
            raise ValueError("device_invalid_energy_meter")
        if _energy_kwh(self.hass.states.get(energy_entity)) is None:
            raise ValueError("device_invalid_or_unavailable_energy_meter")
        if power_entity:
            if not re.fullmatch(r"sensor\.[a-z0-9_]+",power_entity):
                raise ValueError("device_invalid_power_meter")
            state = self.hass.states.get(power_entity)
            if state is None or state.attributes.get("unit_of_measurement") not in {"W","kW"}:
                raise ValueError("device_invalid_power_meter")
        try:
            get_instance(self.hass)
        except (KeyError,AttributeError) as err:
            raise ValueError("recorder_unavailable") from err
        tz = ZoneInfo(self.hass.config.time_zone)
        start = _date_start(start_date,tz)
        async with self._lock:
            if self._blocked():
                raise ValueError("accounting_unavailable")
            profile = self.profile
            if profile:
                self._validate_profile()
            else:
                signature = _signature(self.runtime)
                if not signature["grid_import"] or not signature["grid_export"] or not all(
                    signature[k] for k in ("import_entity","export_entity")
                ):
                    raise ValueError("device_requires_grid_and_tariffs")
                if any(not math.isfinite(signature[k]) for k in (
                    "import_multiplier","export_multiplier","import_adjustment","export_adjustment","empty_soc"
                )):
                    raise ValueError("device_invalid_source_config")
                mix_start_date = mix_start_date or start_date
                begin = _date_start(mix_start_date,tz)
                ac = self.runtime.cashflow.profile
                if ac and begin < ac["start_ts"]:
                    raise ValueError("device_start_before_ac_profile")
                if (opening_energy is None) != (opening_price is None):
                    raise ValueError("device_opening_energy_and_price_required")
                if opening_energy is not None:
                    if not signature["dc_charge"] or not signature["dc_discharge"]:
                        raise ValueError("device_requires_internal_energy_meters")
                    if not math.isfinite(opening_energy) or not math.isfinite(opening_price) or opening_energy < 0:
                        raise ValueError("device_invalid_opening_inventory")
                    if not math.isfinite(opening_energy*opening_price):
                        raise ValueError("device_invalid_opening_inventory")
                profile = {
                    "version":1,"start_ts":begin,"start_date":mix_start_date,**signature,
                    "opening_inventory":{
                        "energy_kwh":opening_energy or 0.0,
                        "cost_basis":(opening_energy or 0.0)*(opening_price or 0.0),
                        "basis_known":opening_energy is not None or not signature["charge_entities"],
                    },
                }
                # Never replay across a known historic configuration change using today's definitions.
                recorded = await self.ledger.async_cashflow_source_profiles(
                    _utc(begin).isoformat(),datetime.now(timezone.utc).isoformat()
                )
                for config in recorded:
                    if any(profile[k]!=v for k,v in _source_signature(config).items()):
                        raise ValueError("device_historical_source_config_changed")
                    if _has_battery(config) != _has_battery(self.runtime.config):
                        raise ValueError("device_historical_battery_config_changed")
                    if profile["dc_charge"] and any(profile[k]!=v for k,v in _internal_signature(config).items()):
                        raise ValueError("device_historical_battery_config_changed")
            if start < profile["start_ts"]:
                raise ValueError("device_start_before_shared_history")
            meters = set(entity for key in ("grid_import","grid_export","pv","charge_entities",
                         "discharge_entities","dc_charge","dc_discharge","soc_entities") for entity in profile[key])
            if energy_entity in meters:
                raise ValueError("device_energy_meter_is_system_meter")
            device = {"id":uuid4().hex,"name":name,"energy_entity":energy_entity,
                      "power_entity":power_entity or "", "start_date":start_date,"start_ts":start,
                      "enabled":True,"create_sensors":bool(create_sensors)}
            await self._db(self.ledger._device_add,profile,device)
            self.profile = profile
            self.configs = await self._db(self.ledger._device_configs)
            self._invalidate()
            self.error = None
            return device["id"]

    async def async_set_enabled(self,device_id,enabled):
        async with self._lock:
            if self._blocked():
                raise ValueError("accounting_unavailable")
            await self._db(self.ledger._device_set_enabled,device_id,enabled)
            self.configs = await self._db(self.ledger._device_configs)
            self._invalidate()

    @staticmethod
    def target(now):
        return int((now.timestamp()-RECORDER_LAG)//QUARTER)*QUARTER

    async def async_update(self,now):
        if not self.profile or self._blocked() or self._lock.locked() or not any(d["enabled"] for d in self.configs):
            return False
        async with self._lock:
            old_error = self.error
            changed = False
            try:
                self._validate_profile()
                from homeassistant.helpers.recorder import get_instance
                recorder = get_instance(self.hass)
                profile = self.profile
                target = self.target(now)
                cursor,inventory = await self._db(self.ledger._device_mix_checkpoint,profile)
                # One common block per tick; device catch-up is independent of mix catch-up.
                if cursor < target and not self._blocked():
                    end = min(target,cursor+CHUNK_SECONDS)
                    rows = await recorder.async_add_executor_job(
                        _read_mix,self.hass,profile,cursor,end,inventory
                    )
                    if len(rows)!=(end-cursor)//QUARTER:
                        raise ValueError("device_mix_incomplete")
                    if self._blocked():
                        return changed
                    await self._db(self.ledger._device_append_mix,profile,rows)
                    cursor=end
                    changed=True
                # Process the oldest and newest pending cursor, sharing one history
                # query for devices at the same cursor. This avoids starving live devices.
                for iteration in range(2):
                    if self._blocked():
                        break
                    pending=[d for d in self.configs if d["enabled"] and d["cursor"]<cursor]
                    if not pending:
                        break
                    begin=(min if iteration==0 else max)(d["cursor"] for d in pending)
                    batch=[d for d in pending if d["cursor"]==begin][:BATCH_SIZE]
                    end=min(cursor,begin+CHUNK_SECONDS)
                    mix=await self._db(self.ledger._device_read_mix,begin,end)
                    if len(mix)!=(end-begin)//QUARTER:
                        raise ValueError("device_mix_missing")
                    rows=await recorder.async_add_executor_job(_read_devices,self.hass,profile,batch,mix)
                    if self._blocked():
                        break
                    if set(rows)!={d["id"] for d in batch} or any(len(r)!=len(mix) for r in rows.values()):
                        raise ValueError("device_reconstruction_incomplete")
                    await self._db(self.ledger._device_append_rows,rows)
                    self.configs=await self._db(self.ledger._device_configs)
                    changed=True
                self.error=None
            except Exception as err:
                self.error=str(err) if isinstance(err,ValueError) else "device_recorder_error"
                if old_error!=self.error:
                    _LOGGER.warning("Device accounting paused: %s",self.error,exc_info=True)
            finally:
                if changed or self.error!=old_error:
                    self._invalidate()
            return changed or old_error!=self.error

    async def async_summary(self,now):
        if not self.profile:
            return {"profile":None,"items":[],"error":self.error}
        today=now.astimezone(ZoneInfo(self.profile["timezone"])).date().isoformat()
        if self._cache is None or self._cache_day!=today:
            revision=self._revision
            rows=await self._db(self.ledger._device_summary,today,today[:7]+"-01",today[:4]+"-01-01")
            if revision==self._revision:
                self._cache=rows
                self._cache_day=today
        else:
            rows=self._cache
        target=self.target(now)
        items=[]
        for row in rows:
            power=None
            if row["power_entity"]:
                from .runtime import _float_state
                state=self.hass.states.get(row["power_entity"])
                if state and state.attributes.get("unit_of_measurement") in {"W","kW"}:
                    value=_float_state(state)
                    if value is not None:
                        power=value*(1000 if state.attributes["unit_of_measurement"]=="kW" else 1)
            items.append({**row,"power_w":power,"caught_up":row["cursor"]>=target})
        return {"profile":self.profile,"items":items,"target_until":target,"error":self.error}

    async def async_chart(self,device_id,start,end,granularity,tz_name):
        return await self._db(self.ledger._device_chart,device_id,start,end,granularity,tz_name)
