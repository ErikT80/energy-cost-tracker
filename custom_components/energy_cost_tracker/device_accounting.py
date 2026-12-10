"""Pure device accounting: shared household mix and separate DC cost basis.

The model is estimated, not a physical tracing of electricity. No existing
financial ledger or inventory is mutated. Monetary values are signed.
"""
from __future__ import annotations

import math
from bisect import bisect_right
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
from typing import Any

from .accounting import EnergyFrame, Prices, BatteryInventory, allocate_and_value
from .cashflow import Series, _sum_deltas, QUARTER, SAMPLE

EPS = 1e-8
INTERNAL_GAP_MAX_SECONDS = 300
SOURCES = ("grid", "solar", "battery")
DEVICE_FIELDS = (
    "energy_kwh", "grid_kwh", "solar_kwh", "battery_kwh", "unknown_kwh",
    "grid_cost", "solar_cost", "battery_cost", "cost",
    "grid_priced_kwh", "solar_priced_kwh", "battery_priced_kwh", "priced_kwh",
)


def _empty_at(series, profile, ts):
    ids = profile.get("soc_entities", [])
    values = [series[key].at(ts) if key in series else None for key in ids]
    return bool(values) and all(v is not None and 0 <= v <= profile["empty_soc"] for v in values)


def _internal_delta(meter, a, b):
    """Recover a bounded DC counter outage inside a quarter from valid endpoints.

    Unlike minute-level monetary attribution, only the total DC energy change
    matters for the quarter stock update. Never bridge a reset, unknown
    boundary, or outage longer than five minutes.
    """
    if meter is None:
        return None
    start, end = meter.at(a), meter.at(b)
    if start is None or end is None or start < 0 or end < 0:
        return None
    left, right = bisect_right(meter.times,a), bisect_right(meter.times,b)
    last = start
    gap_start = None
    for ts,value in zip(meter.times[left:right],meter.values[left:right]):
        if value is None:
            if gap_start is None:
                gap_start = ts
            continue
        if gap_start is not None and ts-gap_start > INTERNAL_GAP_MAX_SECONDS:
            return None
        gap_start = None
        if value < 0 or value < last-EPS:
            return None
        last = value
    if gap_start is not None:
        return None
    return max(0.0,end-start)


def _internal_sum(series, entities, a, b):
    if not entities:
        return None
    values = [_internal_delta(series.get(entity),a,b) for entity in entities]
    return None if any(v is None for v in values) else sum(values)


def _battery_price(series, profile, a, b, ac_in, ac_out, cost, inventory):
    """Advance a pooled DC inventory; value AC output including conversion losses.

    Internal DC energy deltas and AC monetary inputs are different boundaries.
    Allocate the withdrawn weighted DC cost over *all* AC output, including
    exports. AC input with no internal charging is battery overhead, not energy
    delivered to a device. Inconsistent readings invalidate the basis until
    a measured empty boundary. Within a quarter charging is valued before
    discharging; the result is an estimate, including for multi-battery fleets.
    """
    if not profile["charge_entities"]:
        return None
    if not inventory.basis_known and _empty_at(series, profile, a):
        inventory.mark_empty()
    dc_in = _internal_sum(series,profile["dc_charge"],a,b)
    dc_out = _internal_sum(series,profile["dc_discharge"],a,b)
    price = None
    if dc_in is None or dc_out is None or ac_in is None or ac_out is None:
        inventory.basis_known = False
    elif (dc_in > EPS and (ac_in <= EPS or cost is None)) or (ac_out > EPS and dc_out <= EPS):
        inventory.basis_known = False
    else:
        if dc_in > EPS:
            inventory.add(dc_in, cost)
        # A tiny floating-point discrepancy isn't an uncovered withdrawal.
        if dc_out > inventory.energy_kwh and dc_out - inventory.energy_kwh < EPS:
            dc_out = inventory.energy_kwh
        # DC withdrawal without AC output is internal consumption/loss.
        # Remove its cost from stock; do not invalidate or charge it to a device.
        withdrawn, _ = inventory.withdraw(dc_out)
        if ac_out > EPS and dc_out > EPS and withdrawn is not None:
            price = withdrawn / ac_out
    # A verified empty endpoint can re-establish basis for the NEXT quarter.
    # Do not retroactively label this quarter's unknown output as known.
    if _empty_at(series, profile, b) and dc_in is not None and dc_in <= EPS:
        inventory.mark_empty()
    return price


def reconstruct_mix(start, end, history, profile, initial_inventory):
    """Build shared minute/tariff slices and an inventory checkpoint per quarter."""
    if start % QUARTER or end % QUARTER or end < start:
        raise ValueError("device_unaligned_range")
    series = {key: Series(points) for key, points in history.items()}
    ip = series.get("_import_price", Series([]))
    ep = series.get("_export_price", Series([]))
    inventory = BatteryInventory(**initial_inventory)
    rows = []
    for q in range(start, end, QUARTER):
        stop = q + QUARTER
        cuts = sorted(set(range(q, stop+1, SAMPLE)) | set(ip.changes(q,stop)) | set(ep.changes(q,stop)))
        slices = []
        ac_in = ac_out = charge_cost = 0.0
        ac_in_known = ac_out_known = cost_known = True
        for a,b in zip(cuts,cuts[1:]):
            gi,ge,pv,bc,bd = (
                _sum_deltas(series, profile[key], a,b)
                for key in ("grid_import","grid_export","pv","charge_entities","discharge_entities")
            )
            pi,pe = ip.at(a),ep.at(a)
            if bc is None:
                ac_in_known = False
            else:
                ac_in += bc
            if bd is None:
                ac_out_known = False
            else:
                ac_out += bd
            allocation = None
            if all(v is not None for v in (gi,ge,pv,bc,bd)):
                allocation = allocate_and_value(
                    EnergyFrame(gi,ge,pv,bc,bd), Prices(pi,pe), BatteryInventory()
                )
            cc = 0.0 if bc == 0 else None
            if bc is not None and pi is not None and pe is not None and abs(pi-pe)<1e-12:
                cc = bc*pi
            elif allocation is not None:
                cc = allocation.battery_charge_cost
            if cc is None:
                cost_known = False
            else:
                charge_cost += cc
            if allocation is None:
                slices.append([a,b,None,None,None,pi,pe,None])
            else:
                slices.append([a,b,allocation.grid_to_house,allocation.pv_direct,
                               allocation.battery_to_house,pi,pe,None])
        bp = _battery_price(series,profile,q,stop,
                            ac_in if ac_in_known else None,
                            ac_out if ac_out_known else None,
                            charge_cost if cost_known else None,inventory)
        for sample in slices:
            sample[-1] = bp
        rows.append({"start_ts":q,"end_ts":stop,"slices":slices,
                     "inventory":{"energy_kwh":inventory.energy_kwh,
                                  "cost_basis":inventory.cost_basis,
                                  "basis_known":inventory.basis_known}})
    return rows


def reconstruct_device(mix_rows, energy_history, timezone_name):
    """Allocate measured device consumption proportionally, without inventing costs.

    A device can exceed inferred household demand due to asynchronous counters.
    Cap the allocated amount at household demand and retain the excess as unknown.
    Devices should be non-overlapping submeters. Adding another device never
    changes a previously calculated allocation.
    """
    meter = Series(energy_history)
    tz = ZoneInfo(timezone_name)
    rows = []
    for mix in mix_rows:
        row = dict.fromkeys(DEVICE_FIELDS,0.0)
        row.update(start_ts=mix["start_ts"],end_ts=mix["end_ts"],
                   local_day=datetime.fromtimestamp(mix["start_ts"],timezone.utc).astimezone(tz).date().isoformat(),
                   samples=0,missing_energy=0)
        for a,b,g,s,bat,pi,pe,pb in mix["slices"]:
            row["samples"] += 1
            energy = meter.delta(a,b)
            if energy is None:
                row["missing_energy"] += 1
                continue
            row["energy_kwh"] += energy
            if energy == 0:
                continue
            if any(v is None for v in (g,s,bat)) or g+s+bat <= EPS:
                row["unknown_kwh"] += energy
                continue
            house = g+s+bat
            share = min(1.0,energy/house)
            for source,amount,price in zip(SOURCES,(g,s,bat),(pi,pe,pb)):
                amount *= share
                row[source+"_kwh"] += amount
                if price is not None and math.isfinite(price):
                    row[source+"_cost"] += amount*price
                    row["cost"] += amount*price
                    row[source+"_priced_kwh"] += amount
                    row["priced_kwh"] += amount
            row["unknown_kwh"] += max(0.0,energy-min(energy,house))
        rows.append(row)
    return rows
