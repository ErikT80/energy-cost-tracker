"""AC-side battery cashflow reconstruction independent of internal inventory."""
from __future__ import annotations

from bisect import bisect_right
from datetime import datetime, timezone
import math
from typing import Any
from zoneinfo import ZoneInfo

from .accounting import BatteryInventory, EnergyFrame, Prices, allocate_and_value

FIELDS = ("charge_kwh", "discharge_kwh", "charge_cost", "discharge_value")
FLOW_FIELDS = ("charge_from_solar_kwh", "charge_from_grid_kwh",
               "discharge_to_home_kwh", "discharge_to_grid_kwh")
QUARTER = 900
SAMPLE = 60
EPS = 1e-8


class Series:
    """Recorded meter states, including explicit unknown/unavailable markers."""

    def __init__(self, points: list[tuple[float, float | None]]) -> None:
        # Keep the last value when Recorder supplies multiple states at one instant.
        ordered = sorted(dict(points).items())
        self.times = [t for t, _ in ordered]
        self.values = [
            v if v is not None and math.isfinite(v) else None for _, v in ordered
        ]

    def at(self, t: float) -> float | None:
        pos = bisect_right(self.times, t) - 1
        return self.values[pos] if pos >= 0 else None

    def delta(self, start: float, end: float) -> float | None:
        a, b = self.at(start), self.at(end)
        if a is None or b is None or a < 0 or b < 0:
            return None
        values = self.values[bisect_right(self.times, start):bisect_right(self.times, end)]
        last = a
        gap = False
        for value in values:
            if value is None:
                gap = True
                continue
            if value < 0 or value < last - EPS:
                return None  # resets/corrections are not billable energy
            last = value
        # A transient invalid state surrounded by unchanged cumulative readings
        # can safely contribute zero. A moving or boundary-spanning gap is unknown.
        if gap and abs(b - a) > EPS:
            return None
        return max(0.0, b - a)

    def changes(self, start: float, end: float) -> list[float]:
        left = bisect_right(self.times, start)
        right = bisect_right(self.times, end)
        return [
            self.times[i] for i in range(left, right)
            if self.times[i] < end and (i == 0 or self.values[i] != self.values[i-1])
        ]


def _sum_deltas(series: dict[str, Series], entities: list[str], a: float, b: float) -> float | None:
    total = 0.0
    for entity in entities:
        meter = series.get(entity)
        delta = meter.delta(a, b) if meter is not None else None
        if delta is None:
            return None
        total += delta
    return total


def reconstruct(
    start: int, end: int, history: dict[str, list[tuple[float, float | None]]],
    profile: dict[str, Any],
) -> list[dict[str, Any]]:
    """Estimate AC cashflow at minute/tariff boundaries, persist quarter totals.

    Numeric history is already normalized to kWh and currency/kWh. A quarter
    contains known subtotals and explicit missing-sample counts, never invented
    zero readings. The financial valuation is independent of internal inventory,
    includes all measured AC input (including standby), and uses ECT's existing
    deterministic PV/home/grid flow attribution when tariffs differ.
    """
    if start % QUARTER or end % QUARTER or end < start:
        raise ValueError("unaligned_cashflow_range")
    series = {key: Series(points) for key, points in history.items()}
    ip = series.get(profile["import_price"], Series([]))
    ep = series.get(profile["export_price"], Series([]))
    tz = ZoneInfo(profile["timezone"])
    rows = []
    for q in range(start, end, QUARTER):
        stop = q + QUARTER
        cuts = sorted(set(range(q, stop + 1, SAMPLE)) | set(ip.changes(q, stop)) | set(ep.changes(q, stop)))
        row = {
            "start_ts": q, "end_ts": stop,
            "local_day": datetime.fromtimestamp(q, timezone.utc).astimezone(tz).date().isoformat(),
            "samples": 0,
            **{name: 0.0 for name in FIELDS},
            **{"missing_" + name: 0 for name in FIELDS},
            **{name: 0.0 for name in FLOW_FIELDS},
            **{"missing_" + name: 0 for name in FLOW_FIELDS},
        }
        for a, b in zip(cuts, cuts[1:]):
            if b <= a:
                continue
            row["samples"] += 1
            bc = _sum_deltas(series, profile["charge_entities"], a, b)
            bd = _sum_deltas(series, profile["discharge_entities"], a, b)
            price_i, price_e = ip.at(a), ep.at(a)
            cc = 0.0 if bc == 0 else None
            dv = 0.0 if bd == 0 else None
            allocation = None
            if bc is not None and bd is not None and (bc > EPS or bd > EPS):
                gi = _sum_deltas(series, profile["grid_import"], a, b)
                ge = _sum_deltas(series, profile["grid_export"], a, b)
                pv = _sum_deltas(series, profile["pv"], a, b)
                if gi is not None and ge is not None and pv is not None:
                    allocation = allocate_and_value(
                        EnergyFrame(gi, ge, pv, bc, bd),
                        Prices(price_i, price_e), BatteryInventory(),
                    )
            if price_i is not None and price_e is not None and abs(price_i - price_e) < 1e-12:
                # Equal tariffs make flow attribution irrelevant to this value.
                if bc is not None:
                    cc = bc * price_i
                if bd is not None:
                    dv = bd * price_e
            elif allocation is not None:
                cc, dv = allocation.battery_charge_cost, allocation.battery_discharge_value
            # Attribution is independent of tariffs, including equal tariffs.
            # Zero measured flow is known even if the other meters are missing.
            flows = (
                allocation.pv_to_battery if allocation else (0.0 if bc == 0 else None),
                allocation.grid_to_battery if allocation else (0.0 if bc == 0 else None),
                allocation.battery_to_house if allocation else (0.0 if bd == 0 else None),
                allocation.battery_to_grid if allocation else (0.0 if bd == 0 else None),
            )
            for key, value in zip(FIELDS + FLOW_FIELDS, (bc, bd, cc, dv, *flows)):
                if value is None or not math.isfinite(value):
                    row["missing_" + key] += 1
                else:
                    row[key] += value
        rows.append(row)
    return rows
