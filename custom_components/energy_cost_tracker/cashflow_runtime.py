"""Optional AC-side financial ledger fed by Home Assistant Recorder.

The existing internal battery inventory and immutable energy ledger stay unchanged.
Recorder is imported lazily so integrations without Recorder can still use ECT.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import hashlib
import json
import logging
import math
import re
from typing import Any
from zoneinfo import ZoneInfo

from .cashflow import QUARTER, reconstruct
from .const import (
    CONF_GRID_IMPORT_ENERGY, CONF_GRID_EXPORT_ENERGY, CONF_PV_ENERGY,
    CONF_IMPORT_PRICE, CONF_EXPORT_PRICE, CONF_IMPORT_PRICE_MULTIPLIER,
    CONF_EXPORT_PRICE_MULTIPLIER, CONF_IMPORT_PRICE_ADJUSTMENT,
    CONF_EXPORT_PRICE_ADJUSTMENT, DEFAULTS,
)

_LOGGER = logging.getLogger(__name__)
# Wait for Recorder commits and late state reports before finalizing a quarter.
RECORDER_LAG = 180
# Bound each Recorder query to six hours. Scheduled updates automatically catch up.
CHUNK_SECONDS = 6 * 3600
CHUNKS_PER_UPDATE = 2


def _ids(value) -> list[str]:
    return sorted(set([value] if isinstance(value, str) else (value or [])))


def _source_signature(config: dict[str, Any]) -> dict[str, Any]:
    return {
        "grid_import": _ids(config.get(CONF_GRID_IMPORT_ENERGY)),
        "grid_export": _ids(config.get(CONF_GRID_EXPORT_ENERGY)),
        "pv": _ids(config.get(CONF_PV_ENERGY)),
        "import_entity": config.get(CONF_IMPORT_PRICE),
        "export_entity": config.get(CONF_EXPORT_PRICE),
        "import_multiplier": float(config.get(CONF_IMPORT_PRICE_MULTIPLIER, DEFAULTS[CONF_IMPORT_PRICE_MULTIPLIER])),
        "export_multiplier": float(config.get(CONF_EXPORT_PRICE_MULTIPLIER, DEFAULTS[CONF_EXPORT_PRICE_MULTIPLIER])),
        "import_adjustment": float(config.get(CONF_IMPORT_PRICE_ADJUSTMENT, DEFAULTS[CONF_IMPORT_PRICE_ADJUSTMENT])),
        "export_adjustment": float(config.get(CONF_EXPORT_PRICE_ADJUSTMENT, DEFAULTS[CONF_EXPORT_PRICE_ADJUSTMENT])),
    }


def _utc(ts: int) -> datetime:
    return datetime.fromtimestamp(ts, timezone.utc)


def _read_and_reconstruct(hass, profile: dict[str, Any], start: int, end: int) -> list[dict[str, Any]]:
    """Run on Recorder's executor (no SQLAlchemy/HA internals in the calculation)."""
    from homeassistant.components.recorder.history import get_significant_states
    # Lazy import also avoids an import cycle with the main runtime.
    from .runtime import _energy_kwh, _price_per_kwh

    energy_entities = sorted(set(
        profile["charge_entities"] + profile["discharge_entities"] +
        profile["grid_import"] + profile["grid_export"] + profile["pv"]
    ))
    price_entities = [profile["import_entity"], profile["export_entity"]]
    all_entities = sorted(set(energy_entities + price_entities))
    # HA selects the prior state strictly before the query start and changed
    # states strictly inside the range. Query just outside both boundaries:
    # an exact-boundary reading must become the next chunk's baseline, not
    # disappear or get counted twice. The pure calculation only uses [start,end].
    result = get_significant_states(
        hass, _utc(start) - timedelta(microseconds=1), _utc(end) + timedelta(microseconds=1),
        entity_ids=all_entities, include_start_time_state=True,
        significant_changes_only=True, minimal_response=False, no_attributes=False,
    )
    def points(entity, convert):
        return [
            (state.last_updated.timestamp(), convert(state))
            for state in result.get(entity, [])
        ]

    history = {entity: points(entity, _energy_kwh) for entity in energy_entities}
    history["_import_price"] = points(
        profile["import_entity"],
        lambda state: _price_per_kwh(state, profile["import_multiplier"], profile["import_adjustment"]),
    )
    history["_export_price"] = points(
        profile["export_entity"],
        lambda state: _price_per_kwh(state, profile["export_multiplier"], profile["export_adjustment"]),
    )
    return reconstruct(start, end, history, profile)


class BatteryCashflow:
    def __init__(self, runtime) -> None:
        self.runtime = runtime
        self.hass = runtime.hass
        self.profile: dict[str, Any] | None = None
        self._lock = asyncio.Lock()
        self._stopped = False
        self._cache: dict[str, Any] | None = None
        self._cache_day = ""
        self._revision = 0
        self.error: str | None = None

    @property
    def ledger(self):
        return self.runtime.ledger

    async def async_load(self) -> None:
        self.profile = await self.ledger.async_cashflow_profile()

    async def async_stop(self) -> None:
        self._stopped = True
        async with self._lock:
            pass

    @staticmethod
    def target(now: datetime) -> int:
        return int((now.timestamp() - RECORDER_LAG) // QUARTER) * QUARTER

    async def async_configure(self, start_date: str, charge_entities: list[str], discharge_entities: list[str]) -> None:
        """Explicit opt-in; profile activation is atomic and never rewrites history."""
        from .runtime import _energy_kwh
        from homeassistant.helpers.recorder import get_instance

        if self.runtime._backup_in_progress or self._stopped:
            raise ValueError("accounting_unavailable")
        try:
            get_instance(self.hass)
        except (KeyError, AttributeError) as err:
            raise ValueError("recorder_unavailable") from err
        if not charge_entities or not discharge_entities:
            raise ValueError("cashflow_meters_required")
        entities = charge_entities + discharge_entities
        if len(entities) > 40 or len(set(entities)) != len(entities):
            raise ValueError("cashflow_duplicate_or_too_many_meters")
        if any(not re.fullmatch(r"sensor\.[a-z0-9_]+", entity) for entity in entities):
            raise ValueError("cashflow_invalid_entity")
        if any(_energy_kwh(self.hass.states.get(entity)) is None for entity in entities):
            raise ValueError("cashflow_invalid_or_unavailable_energy_meter")

        tz = ZoneInfo(self.hass.config.time_zone)
        try:
            day = datetime.strptime(start_date, "%Y-%m-%d")
            if day.date().isoformat() != start_date or day.date() > datetime.now(tz).date():
                raise ValueError
            start = int(day.replace(tzinfo=tz).timestamp())
            if start % QUARTER:
                raise ValueError
        except (TypeError, ValueError):
            raise ValueError("invalid_date") from None
        signature = _source_signature(self.runtime.config)
        if not signature["grid_import"] or not signature["grid_export"] or not all(
            signature.get(k) for k in ("import_entity", "export_entity")
        ):
            raise ValueError("cashflow_grid_and_tariffs_required")
        other = signature["grid_import"] + signature["grid_export"] + signature["pv"]
        if set(entities) & set(other):
            raise ValueError("cashflow_meters_must_be_separate_from_grid_and_pv")
        if any(not math.isfinite(signature[k]) for k in (
            "import_multiplier", "export_multiplier", "import_adjustment", "export_adjustment"
        )):
            raise ValueError("cashflow_invalid_tariff_transform")
        profile = {
            "version": 1, "start_date": start_date, "start_ts": start,
            "timezone": self.hass.config.time_zone,
            "charge_entities": sorted(charge_entities),
            "discharge_entities": sorted(discharge_entities),
            "import_price": "_import_price", "export_price": "_export_price",
            **signature,
        }
        profile["id"] = hashlib.sha256(json.dumps(profile, sort_keys=True).encode()).hexdigest()
        async with self._lock:
            if self.runtime._backup_in_progress or self._stopped:
                raise ValueError("accounting_unavailable")
            # Refuse silently applying current price/meter definitions across a
            # historical configuration change known to the original ECT ledger.
            recorded = await self.ledger.async_cashflow_source_profiles(
                _utc(start).isoformat(), datetime.now(timezone.utc).isoformat()
            )
            if any(_source_signature(config) != signature for config in recorded):
                raise ValueError("cashflow_historical_source_config_changed")
            if self.profile != profile:
                await self.ledger.async_activate_cashflow_profile(profile)
                self.profile = profile
            self._cache = None
            self._revision += 1
            self.error = None

    async def async_disable(self) -> None:
        async with self._lock:
            if self.runtime._backup_in_progress or self._stopped:
                raise ValueError("accounting_unavailable")
            await self.ledger.async_deactivate_cashflow_profile()
            self.profile = None
            self._cache = None
            self._revision += 1
            self.error = None

    async def async_update(self, now: datetime) -> bool:
        """Catch up from the stored contiguous cursor; run separately from accounting."""
        if (self.profile is None or self._lock.locked() or self._stopped
                or self.runtime._backup_in_progress):
            return False
        async with self._lock:
            profile = self.profile
            if profile is None or self._stopped or self.runtime._backup_in_progress:
                return False
            old_error = self.error
            changed = False
            try:
                signature = _source_signature(self.runtime.config)
                if (any(profile.get(key) != value for key, value in signature.items())
                        or profile["timezone"] != self.hass.config.time_zone):
                    raise ValueError("cashflow_source_config_changed")
                from homeassistant.helpers.recorder import get_instance
                target = self.target(now)
                cursor = await self.ledger.async_cashflow_cursor(profile)
                for _ in range(CHUNKS_PER_UPDATE):
                    if cursor >= target or self.runtime._backup_in_progress or self._stopped:
                        break
                    end = min(target, cursor + CHUNK_SECONDS)
                    rows = await get_instance(self.hass).async_add_executor_job(
                        _read_and_reconstruct, self.hass, profile, cursor, end
                    )
                    if len(rows) != (end - cursor) // QUARTER:
                        raise ValueError("cashflow_incomplete_reconstruction")
                    if self.runtime._backup_in_progress or self._stopped:
                        break
                    await self.ledger.async_append_cashflow(profile, rows)
                    self._cache = None
                    self._revision += 1
                    cursor = end
                    changed = True
                # Enrich at most one older block per tick; current financial data
                # always has priority. Missing/purged history stays explicitly unknown.
                old_cursor = await self.ledger.async_cashflow_flow_cursor(profile)
                if old_cursor is not None and not self.runtime._backup_in_progress and not self._stopped:
                    end = min(cursor, old_cursor + CHUNK_SECONDS)
                    if end > old_cursor:
                        old_rows = await get_instance(self.hass).async_add_executor_job(
                            _read_and_reconstruct, self.hass, profile, old_cursor, end
                        )
                        if len(old_rows) != (end - old_cursor) // QUARTER:
                            raise ValueError("cashflow_incomplete_flow_reconstruction")
                        if not self.runtime._backup_in_progress and not self._stopped:
                            await self.ledger.async_backfill_cashflow_flows(profile, old_rows)
                            self._cache = None
                            self._revision += 1
                            changed = True
                self.error = None
            except Exception as err:  # Recorder failure must never stop primary ECT accounting.
                self.error = str(err) if isinstance(err, ValueError) else "cashflow_recorder_error"
                if self.error != old_error:
                    _LOGGER.warning("Battery cashflow paused: %s", self.error, exc_info=True)
            return changed or old_error != self.error

    async def async_summary(self, now: datetime) -> dict[str, Any] | None:
        profile = self.profile
        if profile is None:
            return None
        today = now.astimezone(ZoneInfo(profile["timezone"])).date().isoformat()
        if self._cache is None or self._cache_day != today:
            revision = self._revision
            snapshot = await self.ledger.async_cashflow_summary(profile, today, today[:7] + "-01")
            if self.profile != profile:
                return None
            if revision == self._revision:
                self._cache = snapshot
                self._cache_day = today
            result = dict(snapshot)
        else:
            result = dict(self._cache)
        result["profile"] = profile
        result["target_until"] = max(profile["start_ts"], self.target(now))
        result["caught_up"] = result["covered_until"] >= result["target_until"]
        result["error"] = self.error
        return result
