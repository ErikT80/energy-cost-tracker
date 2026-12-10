"""Static release contracts that catch packaging/frontend regressions cheaply."""
from __future__ import annotations

import json
from pathlib import Path
import re

ROOT = Path(__file__).parents[1]
INTEGRATION = ROOT / "custom_components" / "energy_cost_tracker"


def _key_tree(value):
    if isinstance(value, dict):
        return {key: _key_tree(child) for key, child in value.items()}
    return None


def test_manifest_and_const_versions_match():
    manifest = json.loads((INTEGRATION / "manifest.json").read_text())
    const_text = (INTEGRATION / "const.py").read_text()
    match = re.search(r'^VERSION = "([^"]+)"$', const_text, re.MULTILINE)
    assert match is not None
    assert manifest["version"] == match.group(1)


def test_translation_key_trees_match():
    en = json.loads((INTEGRATION / "translations" / "en.json").read_text())
    nl = json.loads((INTEGRATION / "translations" / "nl.json").read_text())
    assert _key_tree(en) == _key_tree(nl)


def test_frontend_keeps_localized_axis_titles_and_mobile_tap_contract():
    js = (INTEGRATION / "frontend" / "energy-cost-tracker-panel.js").read_text()
    assert 'this.tr("€ per periode", "€ per period")' in js
    assert 'this.tr("kWh per periode","kWh per period")' in js
    # One-tap tooltip / second-tap drill-down depends on the remembered touch bucket.
    assert "_touchTooltipIndex" in js
    assert "_touchTooltipAt" in js
    assert "matchMedia" in js


def test_hacs_minimum_version_is_declared():
    hacs = json.loads((ROOT / "hacs.json").read_text())
    assert hacs["homeassistant"] == "2026.8.0"


def test_ha_import_smoke_adds_repository_root_to_sys_path():
    script = (ROOT / "scripts" / "ha_import_smoke.py").read_text()
    assert "REPO_ROOT = Path(__file__).resolve().parents[1]" in script
    assert "sys.path.insert(0, str(REPO_ROOT))" in script
    assert 'REPO_ROOT / "custom_components/energy_cost_tracker/manifest.json"' in script


def test_frontend_disambiguates_dst_fold_timestamps_in_ha_timezone():
    js = (INTEGRATION / "frontend" / "energy-cost-tracker-panel.js").read_text()
    assert "dateTimeOptions(options = {})" in js
    assert "this._hass?.config?.time_zone" in js
    assert 'timeZoneName: "short"' in js
    assert "crossesOffsetChange" in js
    assert "this.localDateKey(start) === this.localDateKey(end)" in js


def test_frontend_surfaces_accounting_suspension_and_battery_degradation():
    js = (INTEGRATION / "frontend" / "energy-cost-tracker-panel.js").read_text()
    assert "accountingStatusBanner()" in js
    assert "live.accounting_suspended" in js
    assert "live.accounting_degraded" in js
    assert "degraded_battery_sources" in js
    assert "unavailable_energy_sources" in js


def test_battery_investment_start_is_optional_and_scopes_only_payback():
    js = (INTEGRATION / "frontend" / "energy-cost-tracker-panel.js").read_text()
    assert 'id="batteryInvestmentStart"' in js
    assert 'payload.battery_investment_start' in js
    assert 'this.period("battery_investment") : this.period("total")' in js


def test_battery_initialization_is_admin_only_and_preserves_chart_toggles():
    js = (INTEGRATION / "frontend" / "energy-cost-tracker-panel.js").read_text()
    ws = (INTEGRATION / "websocket.py").read_text()
    assert 'energy_cost_tracker/battery/initialize' in js
    assert 'preview_token:' in js
    assert '@websocket_api.require_admin\n@websocket_api.async_response\nasync def websocket_initialize_battery' in ws
    assert 'this._chartSeries = {};' not in js


def test_ac_cashflow_is_opt_in_admin_only_and_keeps_internal_profit():
    js = (INTEGRATION / "frontend" / "energy-cost-tracker-panel.js").read_text()
    ws = (INTEGRATION / "websocket.py").read_text()
    assert "energy_cost_tracker/battery/cashflow/configure" in js
    assert '@websocket_api.require_admin\n@websocket_api.async_response\nasync def websocket_configure_cashflow' in ws
    assert "cf.total?.net_return" in js
    assert "Internal battery accounting" in js


def test_ac_display_charts_and_kpis_use_same_cashflow_without_legacy_fallback():
    js = (INTEGRATION / "frontend" / "energy-cost-tracker-panel.js").read_text()
    assert 'this.displayChart("overview")' in js
    assert 'const chart = this.displayChart(kind);' in js
    assert 'battery_profit:r.net_return' in js
    assert 'battery_profit:null' in js
    assert 'this.cashflowMoney(cf.month,"net_return")' in js
    assert 'this.cashflowMoney(cf.today,"net_return")' in js
    for field in ("charge_from_solar_kwh","charge_from_grid_kwh",
                  "discharge_to_home_kwh","discharge_to_grid_kwh"):
        assert field in js


def test_device_configuration_is_admin_only_and_chart_uses_existing_views():
    js=(INTEGRATION/"frontend"/"energy-cost-tracker-panel.js").read_text()
    ws=(INTEGRATION/"websocket.py").read_text()
    assert '@websocket_api.require_admin\n@websocket_api.async_response\nasync def websocket_add_device' in ws
    assert '@websocket_api.require_admin\n@websocket_api.async_response\nasync def websocket_set_device_enabled' in ws
    assert 'runtime = _authorized_runtime(hass,connection,msg)' in ws
    assert 'this.renderAssetChart("device")' in js
    assert 'energy_cost_tracker/devices/chart' in js
    assert 'device_grid: true' in js
    assert 'device_savings' not in js
