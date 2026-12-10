class EnergyCostTrackerPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;
    this._summary = null;
    this._history = null;
    this._tab = "overview";
    this._loading = false;
    this._filters = { start: "", end: "", quality: "", activity: "" };
    this._chart = null;
    this._chartRequest = 0;
    this._deviceChart = null;
    this._deviceId = null;
    this._deviceDraft = null;
    this._deviceBusy = false;
    this._deviceStatus = "";
    this._chartRange = null;
    this._chartLoading = false;
    this._chartError = null;
    this._chartView = "month";
    this._chartAnchor = new Date();
    this._chartNeedsInitialScroll = false;
    this._chartScrollTarget = null;
    this._touchTooltipIndex = null;
    this._touchTooltipAt = 0;
    this._suppressChartClickUntil = 0;
    this._chartSeries = {
      net_cost: true,
      pv_value: true,
      battery_profit: true,
      import_price: true,
      export_price: true,
      solar_production: true,
      solar_direct: true,
      solar_export: true,
      solar_battery: true,
      solar_value: true,
      solar_export_price: true,
      battery_charge_energy: true,
      battery_discharge_energy: true,
      battery_charge_cost_series: true,
      battery_discharge_value_series: true,
      battery_profit_series: true,
      charge_from_solar_kwh: false,
      charge_from_grid_kwh: false,
      discharge_to_home_kwh: false,
      discharge_to_grid_kwh: false,
      device_grid: true,
      device_solar: true,
      device_battery: true,
      device_unknown: true,
      device_cost: true
    };
    this._chartTheme = "home_assistant";
    this._investmentDraft = { pv: null, battery: null, batteryStart: null };
    this._investmentSaving = false;
    this._investmentStatus = "";
    this._batteryEmptySaving = false;
    this._batteryEmptyStatus = "";
    this._basisDraft = { date: null, energy: "", price: "0" };
    this._cashflowDraft = null;
    this._cashflowSaving = false;
    this._cashflowStatus = "";
    this._basisPreview = null;
    this._basisBusy = false;
    this._basisError = false;
    this._fixedCostDraft = { effective_from: "", daily: null, monthly: null, annual: null, annual_rebate: null };
    this._fixedCostEditing = null;
    this._fixedCostSaving = false;
    this._fixedCostStatus = "";
    this._accessUsers = null;
    this._accessSaving = false;
    this._accessStatus = "";
    this._invoice = null;
    this._invoiceView = "month";
    this._invoiceLoading = false;
    this._invoiceError = "";
  }

  set hass(value) {
    const first = !this._hass;
    const previous = this._hass;
    this._hass = value;
    if (first) {
      this.loadSummary();
      return;
    }
    const cfg = this._summary?.config || {};
    const watched = [cfg.import_price, cfg.export_price].filter(Boolean);
    const priceChanged = watched.some(entityId => previous?.states?.[entityId]?.state !== value?.states?.[entityId]?.state);
    const languageChanged = previous?.locale?.language !== value?.locale?.language;
    if ((priceChanged || languageChanged) && this._summary) {
      if (priceChanged) this.updateLivePricesFromHass();
      this.render();
    }
  }
  set narrow(value) { this._narrow = value; }
  set panel(value) { this._panel = value; }

  isAdmin() { return Boolean(this._hass?.user?.is_admin); }

  language() {
    return String(this._hass?.locale?.language || this._hass?.language || navigator.language || "en").toLowerCase();
  }

  locale() {
    return this.language().startsWith("nl") ? "nl-NL" : "en-GB";
  }

  dateTimeOptions(options = {}) {
    const timeZone = this._hass?.config?.time_zone;
    return timeZone ? { ...options, timeZone } : options;
  }

  localDateKey(value) {
    const parts = new Intl.DateTimeFormat("en-CA", this.dateTimeOptions({
      year: "numeric", month: "2-digit", day: "2-digit"
    })).formatToParts(new Date(value));
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  }

  localTimeZoneName(value) {
    const parts = new Intl.DateTimeFormat(this.locale(), this.dateTimeOptions({
      hour: "2-digit", minute: "2-digit", timeZoneName: "short"
    })).formatToParts(new Date(value));
    return parts.find(part => part.type === "timeZoneName")?.value || "";
  }

  localTime(value, includeZone = false) {
    const options = { hour: "2-digit", minute: "2-digit" };
    if (includeZone) options.timeZoneName = "short";
    return new Date(value).toLocaleTimeString(this.locale(), this.dateTimeOptions(options));
  }

  tr(nl, en) {
    return this.language().startsWith("nl") ? nl : en;
  }

  qualityLabel(value) {
    const labels = {
      exact: ["Exact", "Exact"],
      reconstructed: ["Gereconstrueerd", "Reconstructed"],
      estimated: ["Geschat", "Estimated"],
      missing_price: ["Ontbrekende prijs", "Missing price"],
      unknown_battery_basis: ["Onbekende batterijbasis", "Unknown battery basis"]
    };
    const pair = labels[value];
    return pair ? this.tr(pair[0], pair[1]) : value;
  }

  money(value) {
    if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
    const currency = this._summary?.currency || "EUR";
    try { return new Intl.NumberFormat(this.locale(), { style: "currency", currency }).format(Number(value)); }
    catch (_) { return `${Number(value).toFixed(2)} ${currency}`; }
  }
  num(value, digits = 2) {
    if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
    return new Intl.NumberFormat(this.locale(), { maximumFractionDigits: digits }).format(Number(value));
  }

  percent(value, digits = 1) {
    if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
    return `${new Intl.NumberFormat(this.locale(), { minimumFractionDigits: 0, maximumFractionDigits: digits }).format(Number(value))}%`;
  }

  solarSelfConsumption(period) {
    const production = Number(period?.pv_production_kwh);
    if (!Number.isFinite(production) || production <= 0) return null;
    const direct = Number(period?.pv_direct_kwh || 0);
    const toBattery = Number(period?.pv_to_battery_kwh || 0);
    const ratio = (Math.max(0, direct) + Math.max(0, toBattery)) / production * 100;
    return Math.max(0, Math.min(100, ratio));
  }

  knownPeriodValue(period, exactKey, knownKey) {
    const exact = Number(period?.[exactKey]);
    if (period?.[exactKey] !== null && period?.[exactKey] !== undefined && Number.isFinite(exact)) return exact;
    const known = Number(period?.[knownKey]);
    return period?.[knownKey] !== null && period?.[knownKey] !== undefined && Number.isFinite(known) ? known : null;
  }

  investmentPercent(value, investment) {
    if (value === null || value === undefined) return null;
    const earned = Number(value);
    const cost = Number(investment);
    if (!Number.isFinite(earned) || !Number.isFinite(cost) || cost <= 0) return null;
    return earned / cost * 100;
  }

  kpiStrip(items) {
    const visible = (items || []).filter(item => item && item.value !== undefined);
    if (!visible.length) return "";
    const count = Math.min(4, visible.length);
    return `<div class="section kpiStrip kpiCount${count}">${visible.map(item => `<div class="kpiItem"><span>${item.label}</span><b>${item.value}</b>${item.sub ? `<small>${item.sub}</small>` : ""}</div>`).join("")}</div>`;
  }

  chartCoveragePartial(known, total) {
    const k = Number(known);
    const t = Number(total);
    return Number.isFinite(k) && Number.isFinite(t) && t > 1e-9 && k + 1e-9 < t;
  }

  acEnabled() { return Boolean(this._summary?.battery_cashflow); }

  acChartActive() {
    return this.acEnabled() && this._chart?.ac_cashflow?.profile_id === this._summary?.battery_cashflow?.profile?.id;
  }

  // The original ledger/API remain intact. Never fall back to internal profit
  // for any part of a chart when AC tracking is enabled.
  displayChart(kind) {
    if (kind === "device") return this._deviceChart?.device_id === this._deviceId ? this._deviceChart : null;
    const chart = this._chart;
    if (!chart || kind === "solar" || !this.acEnabled()) return chart;
    const ac = this.acChartActive() ? chart.ac_cashflow : null;
    const t = ac?.total || {};
    const avg = (cost, energy, missingCost, missingEnergy) =>
      t[cost] != null && Number(t[energy]) > 0 && !t[missingCost] && !t[missingEnergy]
        ? t[cost] / t[energy] : null;
    const averages = {
      ...chart.averages,
      battery_charge_cost_per_kwh: avg("charge_cost","charge_kwh","missing_charge_cost","missing_charge_kwh"),
      battery_discharge_value_per_kwh: avg("discharge_value","discharge_kwh","missing_discharge_value","missing_discharge_kwh"),
      battery_charge_kwh: t.charge_kwh,
      battery_discharge_kwh: t.discharge_kwh,
      costed_battery_charge_kwh: t.missing_charge_cost || t.missing_charge_kwh ? null : t.charge_kwh,
      valued_battery_discharge_kwh: t.missing_discharge_value || t.missing_discharge_kwh ? null : t.discharge_kwh
    };
    const convert = r => ({
      start:r.start, end:r.end,
      battery_charge_kwh:r.charge_kwh, battery_discharge_kwh:r.discharge_kwh,
      battery_charge_cost:r.charge_cost, battery_discharge_value:r.discharge_value,
      battery_profit:r.net_return, battery_complete:r.complete,
      ac_flows_complete:r.flows_complete,
      charge_from_solar_kwh:r.charge_from_solar_kwh,
      charge_from_grid_kwh:r.charge_from_grid_kwh,
      discharge_to_home_kwh:r.discharge_to_home_kwh,
      discharge_to_grid_kwh:r.discharge_to_grid_kwh
    });
    const acRows = (ac?.rows || []).map(convert);
    if (kind === "battery") return {...chart, rows:acRows, averages};
    const byStart = new Map(acRows.map(r => [r.start,r]));
    const merged = (chart.rows || []).map(r => ({
      ...r, battery_profit:null, battery_complete:true,
      ...(byStart.get(r.start) || {})
    }));
    const starts = new Set(merged.map(r => r.start));
    for (const r of acRows) if (!starts.has(r.start)) merged.push({...r, financial_complete:false, pv_complete:false});
    merged.sort((a,b) => new Date(a.start) - new Date(b.start));
    return {...chart, rows:merged, averages};
  }

  batteryNetLabel() {
    return this.acEnabled() ? this.tr("Netto rendement", "Net return") : this.tr("Batterijwinst", "Battery profit");
  }

  chartAverageMetrics(kind) {
    if (kind === "device") {
      const t = this.displayChart(kind)?.total || {};
      return `<div class="chartPeriodMetrics"><div><span>${this.tr("Gem. verbruiksprijs","Avg. consumption price")}</span><b>${this.price(t.average_price)}${t.average_price != null && !t.cost_complete ? " *" : ""}</b></div><div><span>${this.tr("Kosten in periode","Cost in period")}</span><b>${this.deviceMoney(t,"cost")}</b></div></div>`;
    }
    const a = this.displayChart(kind)?.averages || {};
    const metrics = [];
    if (kind === "overview") {
      metrics.push({
        label: this.tr("Gem. importprijs", "Avg. import price"),
        value: this.price(a.import_price),
        partial: this.chartCoveragePartial(a.priced_import_kwh, a.grid_import_kwh)
      });
      metrics.push({
        label: this.tr("Gem. exportprijs", "Avg. export price"),
        value: this.price(a.export_price),
        partial: this.chartCoveragePartial(a.priced_export_kwh, a.grid_export_kwh)
      });
    } else if (kind === "solar") {
      metrics.push({
        label: this.tr("Gem. waarde PV", "Avg. solar value"),
        value: this.price(a.pv_value_per_kwh),
        partial: this.chartCoveragePartial(a.valued_pv_kwh, a.pv_production_kwh)
      });
      metrics.push({
        label: this.tr("Gem. verkoopprijs PV", "Avg. solar export price"),
        value: this.price(a.pv_export_price),
        partial: this.chartCoveragePartial(a.priced_pv_export_kwh, a.pv_export_kwh)
      });
    } else {
      metrics.push({
        label: this.tr("Gem. laadkostprijs", "Avg. charge cost"),
        value: this.price(a.battery_charge_cost_per_kwh),
        partial: this.chartCoveragePartial(a.costed_battery_charge_kwh, a.battery_charge_kwh)
      });
      metrics.push({
        label: this.tr("Gem. ontlaadwaarde", "Avg. discharge value"),
        value: this.price(a.battery_discharge_value_per_kwh),
        partial: this.chartCoveragePartial(a.valued_battery_discharge_kwh, a.battery_discharge_kwh)
      });
    }
    const anyPartial = metrics.some(item => item.partial);
    return `<div class="chartPeriodMetrics">${metrics.map(item => `<div><span>${item.label}</span><b>${item.value}${item.partial ? " *" : ""}</b></div>`).join("")}${anyPartial ? `<small>* ${this.tr("alleen energie met bekende prijs", "priced energy only")}</small>` : ""}</div>`;
  }

  periodMoney(period, exactKey, knownKey, incompleteKey) {
    const exact = period?.[exactKey];
    if (exact !== null && exact !== undefined && !Number.isNaN(Number(exact))) {
      return this.money(exact);
    }
    const known = period?.[knownKey];
    if (known === null || known === undefined || Number.isNaN(Number(known))) return "—";
    return `${this.money(known)}${Number(period?.[incompleteKey] || 0) > 0 ? " *" : ""}`;
  }

  periodMoneyScaled(period, exactKey, knownKey, incompleteKey, multiplier = 1) {
    const exact = period?.[exactKey];
    if (exact !== null && exact !== undefined && !Number.isNaN(Number(exact))) {
      return this.money(Number(exact) * multiplier);
    }
    const known = period?.[knownKey];
    if (known === null || known === undefined || Number.isNaN(Number(known))) return "—";
    return `${this.money(Number(known) * multiplier)}${Number(period?.[incompleteKey] || 0) > 0 ? " *" : ""}`;
  }

  invoiceRangeLabel(start, end) {
    if (!start || !end) return "—";
    const a = new Date(start);
    const b = new Date(new Date(end).getTime() - 1);
    const options = { day: "numeric", month: "short", year: "numeric" };
    const timeZone = this._hass?.config?.time_zone;
    if (timeZone) options.timeZone = timeZone;
    return `${a.toLocaleDateString(this.locale(), options)} – ${b.toLocaleDateString(this.locale(), options)}`;
  }

  async loadInvoice(view = this._invoiceView, anchor = null) {
    if (!this._hass || this._invoiceLoading) return;
    this._invoiceView = view;
    this._invoiceLoading = true;
    this._invoiceError = "";
    this.render();
    try {
      const msg = { type: "energy_cost_tracker/invoice", view };
      if (anchor) msg.anchor = anchor;
      this._invoice = await this._hass.callWS(msg);
    } catch (err) {
      this._invoiceError = String(err);
    }
    this._invoiceLoading = false;
    this.render();
  }

  shiftInvoice(direction) {
    if (!this._invoice) return;
    const anchor = direction < 0 ? this._invoice.prev_anchor : this._invoice.next_anchor;
    this.loadInvoice(this._invoiceView, anchor);
  }

  invoiceViewSelector() {
    return `<div class="invoiceViewSelector"><button data-invoice-view="month" class="${this._invoiceView === "month" ? "active" : ""}">${this.tr("Factuurmaand", "Billing month")}</button><button data-invoice-view="year" class="${this._invoiceView === "year" ? "active" : ""}">${this.tr("Factuurjaar", "Billing year")}</button></div>`;
  }

  incompleteText(period, key) {
    const count = Number(period?.[key] || 0);
    return count > 0 ? this.tr(`⚠ ${count} interval${count === 1 ? "" : "len"} zonder volledige prijsdata`, `⚠ ${count} interval${count === 1 ? "" : "s"} without complete price data`) : "";
  }

  async loadChart(start, end, granularity) {
    if (!this._hass || !start || !end) return;
    const request = ++this._chartRequest;
    const device = this._tab === "devices";
    const id = this._deviceId;
    this._chartLoading = true;
    this._chartError = null;
    this.render();
    try {
      if (device && !id) {
        this._deviceChart = null;
      } else {
        const result = await this._hass.callWS(device ? {
          type:"energy_cost_tracker/devices/chart",device_id:id,start,end,granularity
        } : {type:"energy_cost_tracker/chart",start,end,granularity});
        if (request !== this._chartRequest) return;
        if (device) this._deviceChart = result;
        else this._chart = result;
        this._chartRange = {start:result.start,end:result.end};
        this._chartNeedsInitialScroll = false;
      }
    } catch (err) {
      if (request !== this._chartRequest) return;
      this._chartError = String(err);
      if (device) this._deviceChart = null;
      else this._chart = null;
    }
    if (request !== this._chartRequest) return;
    this._chartLoading = false;
    this.render();
  }

  chartViewRange(view = this._chartView, anchor = this._chartAnchor || new Date()) {
    const d = new Date(anchor);
    let start;
    let end;
    let granularity;
    if (view === "month") {
      start = new Date(d.getFullYear(), 0, 1, 0, 0, 0, 0);
      end = new Date(d.getFullYear() + 1, 0, 1, 0, 0, 0, 0);
      granularity = "month";
    } else if (view === "day") {
      start = new Date(d.getFullYear(), d.getMonth(), 1, 0, 0, 0, 0);
      end = new Date(d.getFullYear(), d.getMonth() + 1, 1, 0, 0, 0, 0);
      granularity = "day";
    } else {
      start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
      end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
      granularity = view === "quarter" ? "quarter" : "hour";
    }
    return { start: start.toISOString(), end: end.toISOString(), granularity };
  }

  chartDefaultFocusTarget(view = this._chartView, anchor = this._chartAnchor || new Date()) {
    const range = this.chartViewRange(view, anchor);
    const start = new Date(range.start).getTime();
    const end = new Date(range.end).getTime();
    const now = Date.now();
    const anchorMs = new Date(anchor).getTime();
    const candidate = now >= start && now < end ? now : anchorMs;
    return Math.max(start, Math.min(end - 1, Number.isFinite(candidate) ? candidate : start));
  }

  scheduleChartAutoFocus() {
    this._chartScrollTarget = this.chartDefaultFocusTarget(this._chartView, this._chartAnchor);
  }

  // NOAA-style sunrise/sunset approximation. The result is used only to crop
  // Solar day charts; financial accounting remains based on the full ledger day.
  solarEventUtcHours(date, sunrise) {
    const lat = Number(this._hass?.config?.latitude);
    const lon = Number(this._hass?.config?.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    const year = date.getFullYear(), month = date.getMonth(), day = date.getDate();
    const start = Date.UTC(year, 0, 0);
    const current = Date.UTC(year, month, day);
    const n = Math.floor((current - start) / 86400000);
    const lngHour = lon / 15;
    const t = n + ((sunrise ? 6 : 18) - lngHour) / 24;
    const m = 0.9856 * t - 3.289;
    let l = m + 1.916 * Math.sin(m * Math.PI / 180) + 0.020 * Math.sin(2 * m * Math.PI / 180) + 282.634;
    l = (l + 360) % 360;
    let ra = Math.atan(0.91764 * Math.tan(l * Math.PI / 180)) * 180 / Math.PI;
    ra = (ra + 360) % 360;
    const lQuadrant = Math.floor(l / 90) * 90;
    const raQuadrant = Math.floor(ra / 90) * 90;
    ra = (ra + lQuadrant - raQuadrant) / 15;
    const sinDec = 0.39782 * Math.sin(l * Math.PI / 180);
    const cosDec = Math.cos(Math.asin(sinDec));
    const zenith = 90.833;
    const cosH = (Math.cos(zenith * Math.PI / 180) - sinDec * Math.sin(lat * Math.PI / 180)) /
      (cosDec * Math.cos(lat * Math.PI / 180));
    if (cosH > 1 || cosH < -1) return null;
    let h = Math.acos(cosH) * 180 / Math.PI;
    if (sunrise) h = 360 - h;
    h /= 15;
    const localMean = h + ra - 0.06571 * t - 6.622;
    return ((localMean - lngHour) % 24 + 24) % 24;
  }

  solarDaylightWindow(anchor = this._chartAnchor || new Date()) {
    const date = new Date(anchor);
    const sunriseUtc = this.solarEventUtcHours(date, true);
    const sunsetUtc = this.solarEventUtcHours(date, false);
    if (sunriseUtc === null || sunsetUtc === null) return null;
    const utcMidnight = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
    let rise = new Date(utcMidnight + sunriseUtc * 3600000);
    let set = new Date(utcMidnight + sunsetUtc * 3600000);
    // Keep the events on the selected local calendar day if UTC wrapping put an
    // event on the neighbouring local day.
    const selectedKey = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
    for (const item of [[rise, "rise"], [set, "set"]]) {
      const d = item[0];
      const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      if (key !== selectedKey) {
        const candidates = [new Date(d.getTime() - 86400000), new Date(d.getTime() + 86400000)];
        const match = candidates.find(c => `${c.getFullYear()}-${c.getMonth()}-${c.getDate()}` === selectedKey);
        if (match) {
          if (item[1] === "rise") rise = match; else set = match;
        }
      }
    }
    // Include twilight margin, then round outward to clean whole-hour bounds.
    rise = new Date(rise.getTime() - 30 * 60000);
    set = new Date(set.getTime() + 30 * 60000);
    const start = new Date(rise); start.setMinutes(0, 0, 0);
    const end = new Date(set);
    if (end.getMinutes() || end.getSeconds() || end.getMilliseconds()) end.setHours(end.getHours() + 1);
    end.setMinutes(0, 0, 0);
    const dayStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
    const dayEnd = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
    return { start: Math.max(dayStart, start.getTime()), end: Math.min(dayEnd, end.getTime()) };
  }

  async loadChartView(view = this._chartView, anchor = this._chartAnchor || new Date(), scrollTarget = undefined) {
    this._chartView = view;
    this._chartAnchor = new Date(anchor);
    this._chartScrollTarget = scrollTarget !== undefined && scrollTarget !== null
      ? new Date(scrollTarget).getTime()
      : this.chartDefaultFocusTarget(view, this._chartAnchor);
    const range = this.chartViewRange(view, this._chartAnchor);
    await this.loadChart(range.start, range.end, range.granularity);
  }

  async resetChart() {
    await this.loadChartView(this._chartView || "month", new Date());
  }

  shiftChart(direction) {
    const d = new Date(this._chartAnchor || new Date());
    if (this._chartView === "month") d.setFullYear(d.getFullYear() + direction);
    else if (this._chartView === "day") d.setMonth(d.getMonth() + direction);
    else d.setDate(d.getDate() + direction);
    this.loadChartView(this._chartView, d);
  }

  chartViewTitle() {
    const d = new Date(this._chartAnchor || new Date());
    if (this._chartView === "month") return String(d.getFullYear());
    if (this._chartView === "day") return d.toLocaleDateString(this.locale(), { month: "long", year: "numeric" });
    return d.toLocaleDateString(this.locale(), { weekday: "short", day: "numeric", month: "long", year: "numeric" });
  }

  chartLabel(value, granularity) {
    const d = new Date(value);
    if (granularity === "month") return d.toLocaleDateString(this.locale(), this.dateTimeOptions({ month: "short" }));
    if (granularity === "day") return d.toLocaleDateString(this.locale(), this.dateTimeOptions({ day: "numeric" }));
    return this.localTime(d);
  }

  chartTimeTicks(chartStartMs, chartEndMs, granularity, plotW, timeX, timelineBuckets) {
    // Day-based views use fixed clock boundaries rather than evenly sampled
    // timestamps. This keeps the axis readable (00:00, 03:00, ...) and avoids
    // labels such as 00:51 or 07:42 that have no semantic meaning.
    if (granularity === "hour" || granularity === "quarter") {
      const stepHours = granularity === "quarter" ? 2 : 3;
      const start = new Date(chartStartMs);
      start.setMinutes(0, 0, 0);
      const ticks = [];
      const cursor = new Date(start);
      let guard = 0;
      while (cursor.getTime() < chartEndMs - 1000 && guard < 48) {
        if (cursor.getTime() >= chartStartMs - 1000) {
          ticks.push({
            x: timeX(cursor.getTime()),
            label: this.localTime(cursor)
          });
        }
        cursor.setHours(cursor.getHours() + stepHours);
        guard += 1;
      }
      // Only a true midnight-to-midnight chart gets an explicit 24:00 endpoint.
      const startDate = new Date(chartStartMs), endDate = new Date(chartEndMs);
      const fullLocalDay = startDate.getHours() === 0 && startDate.getMinutes() === 0
        && endDate.getHours() === 0 && endDate.getMinutes() === 0
        && endDate.getTime() > startDate.getTime();
      if (fullLocalDay && ticks.length) ticks.push({ x: timeX(chartEndMs), label: "24:00" });
      return ticks;
    }

    const targetXSpacing = 100;
    const xTickCount = Math.max(2, Math.min(timelineBuckets, Math.floor(plotW / targetXSpacing) + 1));
    return Array.from({ length: xTickCount }, (_, i) => {
      const ratio = (i + 0.5) / xTickCount;
      const ms = chartStartMs + ratio * (chartEndMs - chartStartMs);
      return { x: timeX(ms), label: this.chartLabel(new Date(ms).toISOString(), granularity) };
    }).filter((tick, index, all) => index === 0 || tick.label !== all[index - 1].label);
  }

  chartIntervalLabel(row, granularity) {
    const start = new Date(row.start);
    const end = new Date(row.end);
    const sameDay = this.localDateKey(start) === this.localDateKey(end);
    const startZone = this.localTimeZoneName(start);
    const endZone = this.localTimeZoneName(end);
    const crossesOffsetChange = Boolean(startZone && endZone && startZone !== endZone);
    const time = d => this.localTime(d, crossesOffsetChange);
    const date = d => d.toLocaleDateString(this.locale(), this.dateTimeOptions({
      day: "2-digit", month: "2-digit", year: "numeric"
    }));

    if (granularity === "hour" || granularity === "quarter") {
      if (sameDay) return `${date(start)} · ${time(start)}–${time(end)}`;
      return `${date(start)} ${time(start)} – ${date(end)} ${time(end)}`;
    }
    if (granularity === "day") {
      return date(start);
    }
    return `${start.toLocaleDateString(this.locale(), this.dateTimeOptions({ month: "long", year: "numeric" }))}`;
  }

  priceAxisAmount(value) {
    if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
    const currency = this._summary?.currency || "EUR";
    try {
      return new Intl.NumberFormat(this.locale(), { style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: 3 }).format(Number(value));
    } catch (_) {
      return `${Number(value).toFixed(3)} ${currency}`;
    }
  }

  priceAmount(value) {
    if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
    const currency = this._summary?.currency || "EUR";
    try {
      return new Intl.NumberFormat(this.locale(), { style: "currency", currency, minimumFractionDigits: 3, maximumFractionDigits: 5 }).format(Number(value));
    } catch (_) {
      return `${Number(value).toFixed(4)} ${currency}`;
    }
  }

  price(value) {
    const amount = this.priceAmount(value);
    return amount === "—" ? amount : `${amount}/kWh`;
  }

  configuredPrice(entityId, multiplier = 1, adjustment = 0) {
    const state = entityId ? this._hass?.states?.[entityId] : null;
    const raw = Number(state?.state);
    if (!state || !Number.isFinite(raw)) return null;
    let value = raw;
    const unit = String(state.attributes?.unit_of_measurement || "").trim().toLowerCase().replaceAll(" ", "");
    if (unit.includes("/mwh")) value /= 1000;
    else if (["ct/kwh", "c/kwh", "cent/kwh", "p/kwh", "pence/kwh"].some(token => unit.includes(token))) value /= 100;
    return value * Number(multiplier ?? 1) + Number(adjustment ?? 0);
  }

  updateLivePricesFromHass() {
    const cfg = this._summary?.config || {};
    if (!this._summary) return;
    this._summary.live = this._summary.live || {};
    const importPrice = this.configuredPrice(cfg.import_price, cfg.import_price_multiplier, cfg.import_price_adjustment);
    const exportPrice = this.configuredPrice(cfg.export_price, cfg.export_price_multiplier, cfg.export_price_adjustment);
    if (importPrice !== null) this._summary.live.import_price = importPrice;
    if (exportPrice !== null) this._summary.live.export_price = exportPrice;
  }

  chartViewSelector() {
    const labels = {
      month: this.tr("Jaar", "Year"),
      day: this.tr("Maand", "Month"),
      hour: this.tr("Dag", "Day"),
      quarter: this.tr("Dag 15 min", "Day 15 min")
    };
    return `<div class="chartViewSelector">${Object.entries(labels).map(([key,label]) => `<button data-chart-view="${key}" class="${this._chartView === key ? "active" : ""}">${label}</button>`).join("")}</div>`;
  }

  chartControls() {
    const range = this.chartViewRange(this._chartView, this._chartAnchor);
    const disableNext = new Date(range.end).getTime() > Date.now();
    return `<div class="chartControls"><button id="chartPrev" title="${this.tr("Vorige periode", "Previous period")}">‹</button><button id="chartNow">${this.tr("Nu", "Now")}</button><button id="chartNext" title="${this.tr("Volgende periode", "Next period")}" ${disableNext ? "disabled" : ""}>›</button></div>`;
  }

  hasPv() { return Boolean(this._summary?.config?.has_pv); }
  hasPvHistory() { return Boolean(this._summary?.config?.has_pv_history); }
  showPv() { return this.hasPv() || this.hasPvHistory(); }
  hasPvPower() { return Boolean(this._summary?.config?.has_pv_power); }
  hasBattery() { return Boolean(this._summary?.config?.has_battery); }
  hasBatteryHistory() { return Boolean(this._summary?.config?.has_battery_history); }
  showBattery() { return this.hasBattery() || this.hasBatteryHistory() || this.acEnabled(); }
  hasBatteryPower() { return Boolean(this._summary?.config?.has_battery_power); }
  hasBatterySoc() { return Boolean(this._summary?.config?.has_battery_soc); }


  accountingStatusBanner() {
    const live = this._summary?.live || {};
    const unavailable = Array.isArray(live.unavailable_energy_sources) ? live.unavailable_energy_sources : [];
    const degraded = Array.isArray(live.degraded_battery_sources) ? live.degraded_battery_sources : [];
    if (live.accounting_suspended) {
      const sources = unavailable.length ? unavailable.join(", ") : this.tr("onbekende bron", "unknown source");
      return `<div class="accountingAlert error"><b>${this.tr("Accounting gepauzeerd", "Accounting paused")}</b><span>${this.tr("Een vereiste cumulatieve energiesensor is niet beschikbaar. Er worden geen nieuwe ledgerintervallen geboekt totdat de bron herstelt.", "A required cumulative energy sensor is unavailable. No new ledger intervals are booked until the source recovers.")}</span><code>${sources}</code></div>`;
    }
    if (live.accounting_degraded || degraded.length) {
      const sources = degraded.length ? degraded.join(", ") : unavailable.join(", ");
      return `<div class="accountingAlert warning"><b>${this.tr("Batterij-accounting onvolledig", "Battery accounting incomplete")}</b><span>${this.tr("Netafname, teruglevering en netkosten blijven doorlopen. Batterij- en afhankelijke PV-waardes worden voor deze periode als onvolledig gemarkeerd.", "Grid import, export and grid costs continue. Battery and dependent solar valuations are marked incomplete for this period.")}</span>${sources ? `<code>${sources}</code>` : ""}</div>`;
    }
    return "";
  }

  chartSeriesSelector() {
    const items = [
      ["net_cost", this.tr("Nettokosten", "Net cost"), "cost", true],
      ["pv_value", this.tr("PV-waarde", "Solar value"), "pv", this.showPv()],
      ["battery_profit", this.batteryNetLabel(), "battery", this.showBattery()],
      ["import_price", this.tr("Importtarief", "Import tariff"), "importPrice", true],
      ["export_price", this.tr("Exporttarief", "Export tariff"), "exportPrice", true]
    ].filter(([, , , available]) => available);
    return `<div class="chartSeriesSelector">${items.map(([key,label,cls]) => `<button data-chart-series="${key}" class="seriesToggle ${cls} ${this._chartSeries[key] ? "active" : "off"}"><i></i>${label}</button>`).join("")}</div>`;
  }

  chartThemeOptions() {
    return [
      ["home_assistant", this.tr("Home Assistant", "Home Assistant")],
      ["energy", this.tr("Hoog contrast", "High contrast")],
      ["ocean", this.tr("Oceaan", "Ocean")],
      ["sunset", this.tr("Zonsondergang", "Sunset")],
      ["forest", this.tr("Bos", "Forest")],
      ["mono", this.tr("Monochroom", "Monochrome")]
    ];
  }

  chartThemePalettes() {
    return {
      home_assistant: {
        cost: "var(--error-color,#db4437)", pv: "var(--warning-color,#f9a825)", battery: "var(--success-color,#43a047)",
        import: "var(--primary-color,#03a9f4)", export: "var(--accent-color,#7e57c2)",
        solarProduction: "#fbc02d", solarDirect: "#66bb6a", solarExport: "#fb8c00", solarBattery: "#42a5f5", solarValue: "#ab47bc",
        batteryCharge: "#42a5f5", batteryDischarge: "#66bb6a", batteryChargeCost: "#ef5350", batteryDischargeValue: "#26a69a", batteryProfit: "#ab47bc"
      },
      energy: {
        cost: "#ff1744", pv: "#ffea00", battery: "#00e676", import: "#00b0ff", export: "#d500f9",
        solarProduction: "#ffea00", solarDirect: "#76ff03", solarExport: "#ff9100", solarBattery: "#2979ff", solarValue: "#d500f9",
        batteryCharge: "#2979ff", batteryDischarge: "#00e676", batteryChargeCost: "#ff1744", batteryDischargeValue: "#00e5ff", batteryProfit: "#d500f9"
      },
      ocean: {
        cost: "#ff6b6b", pv: "#67e8f9", battery: "#2dd4bf", import: "#2563eb", export: "#7c3aed",
        solarProduction: "#22d3ee", solarDirect: "#2dd4bf", solarExport: "#2563eb", solarBattery: "#7c3aed", solarValue: "#06b6d4",
        batteryCharge: "#2563eb", batteryDischarge: "#2dd4bf", batteryChargeCost: "#ff6b6b", batteryDischargeValue: "#22d3ee", batteryProfit: "#7c3aed"
      },
      sunset: {
        cost: "#e11d48", pv: "#fbbf24", battery: "#f472b6", import: "#f97316", export: "#8b5cf6",
        solarProduction: "#fbbf24", solarDirect: "#fb7185", solarExport: "#f97316", solarBattery: "#8b5cf6", solarValue: "#db2777",
        batteryCharge: "#8b5cf6", batteryDischarge: "#f472b6", batteryChargeCost: "#e11d48", batteryDischargeValue: "#f97316", batteryProfit: "#c026d3"
      },
      forest: {
        cost: "#b45309", pv: "#bef264", battery: "#16a34a", import: "#64748b", export: "#0f766e",
        solarProduction: "#bef264", solarDirect: "#22c55e", solarExport: "#d97706", solarBattery: "#0f766e", solarValue: "#65a30d",
        batteryCharge: "#64748b", batteryDischarge: "#16a34a", batteryChargeCost: "#b45309", batteryDischargeValue: "#14b8a6", batteryProfit: "#166534"
      },
      mono: {
        cost: "#f5f5f5", pv: "#cfcfcf", battery: "#8f8f8f", import: "#ffffff", export: "#737373",
        solarProduction: "#f5f5f5", solarDirect: "#cfcfcf", solarExport: "#8f8f8f", solarBattery: "#666666", solarValue: "#b5b5b5",
        batteryCharge: "#e5e5e5", batteryDischarge: "#a3a3a3", batteryChargeCost: "#737373", batteryDischargeValue: "#d4d4d4", batteryProfit: "#525252"
      }
    };
  }

  chartThemePalette(key = this._chartTheme) {
    const palettes = this.chartThemePalettes();
    return palettes[key] || palettes.home_assistant;
  }

  chartThemeStyle() {
    const p = this.chartThemePalette();
    return Object.entries(p).map(([key,value]) => `--ect-${key.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`)}:${value}`).join(";");
  }

  fixedCostProfiles() {
    const rows = this._summary?.config?.fixed_cost_profiles;
    return Array.isArray(rows) ? [...rows].sort((a,b) => String(a.effective_from).localeCompare(String(b.effective_from))) : [];
  }

  fixedCostSeed() {
    const cfg = this._summary?.config || {};
    const rows = this.fixedCostProfiles();
    const source = rows.length ? rows[rows.length - 1] : (cfg.fixed_cost_base || {});
    return {
      effective_from: rows.length ? "" : String(cfg.tracking_start_date || ""),
      daily: Number(source.daily || 0),
      monthly: Number(source.monthly || 0),
      annual: Number(source.annual || 0),
      annual_rebate: Number(source.annual_rebate || 0)
    };
  }

  ensureFixedCostDraft() {
    if (this._fixedCostDraft.daily !== null) return;
    this._fixedCostDraft = this.fixedCostSeed();
  }

  renderFixedCostSettings() {
    this.ensureFixedCostDraft();
    const cfg = this._summary?.config || {};
    const rows = this.fixedCostProfiles();
    const base = cfg.fixed_cost_base || {};
    const currency = this._summary?.currency || "EUR";
    const d = this._fixedCostDraft;
    const fmt = value => Number.isFinite(Number(value)) ? Number(value) : 0;
    const rowHtml = rows.map(row => `<tr>
      <td>${new Date(`${row.effective_from}T12:00:00`).toLocaleDateString(this.locale())}</td>
      <td>${this.money(row.daily)}</td><td>${this.money(row.monthly)}</td><td>${this.money(row.annual)}</td><td>${this.money(row.annual_rebate)}</td>
      <td class="fixedCostActions"><button data-fixed-edit="${row.effective_from}">${this.tr("Bewerken","Edit")}</button><button data-fixed-delete="${row.effective_from}">${this.tr("Verwijderen","Delete")}</button></td>
    </tr>`).join("");
    return `<div class="settingsGroup fixedCostSettings"><div class="settingsTitle">${this.tr("Vaste kosten per ingangsdatum", "Fixed costs by effective date")}</div>
      <div class="settingsStatus">${this.tr("Een regel vervangt vanaf 00:00 op de gekozen datum alle vaste kosten. Je kunt toekomstige wijzigingen vooraf invoeren; regels in het verleden corrigeren alleen de vaste en netto kosten in de bestaande historie.", "A row replaces all fixed costs from 00:00 on the selected date. Future changes can be entered in advance; past-dated rows only correct fixed and net costs in existing history.")}</div>
      <div class="fixedCostBase"><span>${this.tr("Basis vóór de eerste gedateerde regel", "Base before the first dated row")}</span><b>${this.tr("dag", "day")}: ${this.money(base.daily || 0)} · ${this.tr("maand", "month")}: ${this.money(base.monthly || 0)} · ${this.tr("jaar", "year")}: ${this.money(base.annual || 0)} · ${this.tr("korting", "rebate")}: ${this.money(base.annual_rebate || 0)}</b></div>
      ${rows.length ? `<div class="tableWrap fixedCostTable"><table><thead><tr><th>${this.tr("Vanaf","From")}</th><th>${this.tr("Per dag","Per day")}</th><th>${this.tr("Per maand","Per month")}</th><th>${this.tr("Per jaar","Per year")}</th><th>${this.tr("Jaarlijkse korting","Annual rebate")}</th><th></th></tr></thead><tbody>${rowHtml}</tbody></table></div>` : ""}
      <div class="fixedCostFields">
        <label><span>${this.tr("Ingangsdatum", "Effective date")}</span><input id="fixedEffectiveFrom" type="date" value="${d.effective_from || ""}"></label>
        <label><span>${this.tr("Vaste kosten/dag", "Fixed costs/day")} (${currency})</span><input data-fixed-field="daily" type="number" step="any" inputmode="decimal" value="${fmt(d.daily)}"></label>
        <label><span>${this.tr("Vaste kosten/maand", "Fixed costs/month")} (${currency})</span><input data-fixed-field="monthly" type="number" step="0.01" inputmode="decimal" value="${fmt(d.monthly)}"></label>
        <label><span>${this.tr("Vaste kosten/jaar", "Fixed costs/year")} (${currency})</span><input data-fixed-field="annual" type="number" step="0.01" inputmode="decimal" value="${fmt(d.annual)}"></label>
        <label><span>${this.tr("Jaarlijkse korting", "Annual rebate")} (${currency})</span><input data-fixed-field="annual_rebate" type="number" min="0" step="0.01" inputmode="decimal" value="${fmt(d.annual_rebate)}"></label>
      </div>
      <div class="settingsActions"><button id="saveFixedCost" class="primaryAction" ${this._fixedCostSaving ? "disabled" : ""}>${this._fixedCostSaving ? this.tr("Opslaan…","Saving…") : (this._fixedCostEditing ? this.tr("Wijziging opslaan","Save change") : this.tr("Tariefregel opslaan","Save rate row"))}</button>${this._fixedCostEditing ? `<button id="cancelFixedCost">${this.tr("Annuleren","Cancel")}</button>` : ""}${this._fixedCostStatus ? `<span class="settingsStatus">${this._fixedCostStatus}</span>` : ""}</div>
    </div>`;
  }

  editFixedCost(dateKey) {
    const row = this.fixedCostProfiles().find(item => String(item.effective_from) === String(dateKey));
    if (!row) return;
    this._fixedCostEditing = String(dateKey);
    this._fixedCostDraft = {
      effective_from: String(row.effective_from), daily: Number(row.daily || 0), monthly: Number(row.monthly || 0),
      annual: Number(row.annual || 0), annual_rebate: Number(row.annual_rebate || 0)
    };
    this._fixedCostStatus = "";
    this.render();
  }

  cancelFixedCostEdit() {
    this._fixedCostEditing = null;
    this._fixedCostDraft = this.fixedCostSeed();
    this._fixedCostStatus = "";
    this.render();
  }

  async persistFixedCostProfiles(profiles) {
    return await this._hass.callWS({ type: "energy_cost_tracker/fixed_costs/update", profiles });
  }

  async saveFixedCost() {
    if (!this._hass || this._fixedCostSaving) return;
    const dateValue = String(this._fixedCostDraft.effective_from || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateValue)) {
      this._fixedCostStatus = this.tr("Kies eerst een geldige ingangsdatum.", "Choose a valid effective date first.");
      this.render();
      return;
    }
    const row = {
      effective_from: dateValue,
      daily: Number(this._fixedCostDraft.daily || 0), monthly: Number(this._fixedCostDraft.monthly || 0),
      annual: Number(this._fixedCostDraft.annual || 0), annual_rebate: Math.max(0, Number(this._fixedCostDraft.annual_rebate || 0))
    };
    let profiles = this.fixedCostProfiles().filter(item => String(item.effective_from) !== String(this._fixedCostEditing || dateValue));
    profiles = profiles.filter(item => String(item.effective_from) !== dateValue);
    profiles.push(row);
    profiles.sort((a,b) => String(a.effective_from).localeCompare(String(b.effective_from)));
    this._fixedCostSaving = true;
    this._fixedCostStatus = "";
    this.render();
    try {
      const result = await this.persistFixedCostProfiles(profiles);
      this._summary = await this._hass.callWS({ type: "energy_cost_tracker/summary" });
      this.updateLivePricesFromHass();
      this._fixedCostEditing = null;
      this._fixedCostDraft = this.fixedCostSeed();
      const changed = Number(result?.changed_intervals || 0);
      this._fixedCostStatus = changed > 0
        ? this.tr(`Opgeslagen · ${changed} historische intervallen bijgewerkt`, `Saved · ${changed} historical intervals updated`)
        : this.tr("Opgeslagen", "Saved");
    } catch (err) {
      this._fixedCostStatus = `${this.tr("Opslaan mislukt","Save failed")}: ${String(err)}`;
    }
    this._fixedCostSaving = false;
    this.render();
  }

  async deleteFixedCost(dateKey) {
    if (!this._hass || this._fixedCostSaving) return;
    if (!window.confirm(this.tr(`Tariefregel vanaf ${dateKey} verwijderen?`, `Delete fixed-cost row from ${dateKey}?`))) return;
    const profiles = this.fixedCostProfiles().filter(item => String(item.effective_from) !== String(dateKey));
    this._fixedCostSaving = true;
    this._fixedCostStatus = "";
    this.render();
    try {
      const result = await this.persistFixedCostProfiles(profiles);
      this._summary = await this._hass.callWS({ type: "energy_cost_tracker/summary" });
      this.updateLivePricesFromHass();
      this._fixedCostEditing = null;
      this._fixedCostDraft = this.fixedCostSeed();
      const changed = Number(result?.changed_intervals || 0);
      this._fixedCostStatus = changed > 0
        ? this.tr(`Verwijderd · ${changed} historische intervallen bijgewerkt`, `Deleted · ${changed} historical intervals updated`)
        : this.tr("Verwijderd", "Deleted");
    } catch (err) {
      this._fixedCostStatus = `${this.tr("Verwijderen mislukt","Delete failed")}: ${String(err)}`;
    }
    this._fixedCostSaving = false;
    this.render();
  }

  async loadPanelAccess() {
    if (!this._hass || !this.isAdmin()) return;
    try {
      const result = await this._hass.callWS({ type: "energy_cost_tracker/access/users" });
      this._accessUsers = Array.isArray(result?.users) ? result.users : [];
      this._accessStatus = "";
    } catch (err) {
      this._accessUsers = [];
      this._accessStatus = `${this.tr("Gebruikers laden mislukt", "Failed to load users")}: ${String(err)}`;
    }
    this.render();
  }

  renderPanelAccessSettings() {
    if (!this.isAdmin()) return "";
    if (this._accessUsers === null) {
      return `<div class="settingsGroup accessSettings"><div class="settingsTitle">${this.tr("Toegang", "Access")}</div><div class="settingsStatus">${this.tr("Gebruikers laden…", "Loading users…")}</div></div>`;
    }
    const rows = this._accessUsers.map(user => {
      const adminLabel = user.is_admin ? `<span class="accessBadge">${user.is_owner ? this.tr("Eigenaar", "Owner") : this.tr("Admin", "Admin")}</span>` : "";
      const inactive = !user.is_active ? `<span class="accessBadge muted">${this.tr("Inactief", "Inactive")}</span>` : "";
      return `<label class="accessUser ${!user.is_active ? "inactive" : ""}"><span class="accessUserMain"><input type="checkbox" data-access-user="${user.id}" ${user.allowed ? "checked" : ""} ${user.is_admin || !user.is_active ? "disabled" : ""}><span>${user.name}</span></span><span class="accessBadges">${adminLabel}${inactive}</span></label>`;
    }).join("");
    return `<div class="settingsGroup accessSettings"><div class="settingsTitle">${this.tr("Toegang tot side panel", "Side panel access")}</div>
      <div class="settingsStatus">${this.tr("Admins hebben altijd toegang. Gewone gebruikers zien Energy Cost Tracker standaard niet; vink alleen de gebruikers aan die het side panel mogen zien.", "Admins always have access. Regular users do not see Energy Cost Tracker by default; enable only the users who may see the side panel.")}</div>
      <div class="accessUsers">${rows || `<span class="settingsStatus">${this.tr("Geen gebruikers gevonden", "No users found")}</span>`}</div>
      <div class="settingsActions"><button id="savePanelAccess" class="primaryAction" ${this._accessSaving ? "disabled" : ""}>${this._accessSaving ? this.tr("Opslaan…", "Saving…") : this.tr("Toegang opslaan", "Save access")}</button>${this._accessStatus ? `<span class="settingsStatus">${this._accessStatus}</span>` : ""}</div>
    </div>`;
  }

  async savePanelAccess() {
    if (!this._hass || !this.isAdmin() || this._accessSaving) return;
    const allowedUserIds = [...this.shadowRoot.querySelectorAll("[data-access-user]")]
      .filter(el => !el.disabled && el.checked)
      .map(el => el.dataset.accessUser);
    this._accessSaving = true;
    this._accessStatus = "";
    this.render();
    try {
      const result = await this._hass.callWS({
        type: "energy_cost_tracker/access/update",
        allowed_user_ids: allowedUserIds
      });
      this._accessUsers = Array.isArray(result?.users) ? result.users : this._accessUsers;
      this._accessStatus = this.tr("Opgeslagen", "Saved");
    } catch (err) {
      this._accessStatus = `${this.tr("Opslaan mislukt", "Save failed")}: ${String(err)}`;
    }
    this._accessSaving = false;
    this.render();
  }

  renderSettings() {
    const themes = this.chartThemeOptions();
    const cfg = this._summary?.config || {};
    if (this._investmentDraft.pv === null) this._investmentDraft.pv = Number(cfg.pv_investment || 0);
    if (this._investmentDraft.battery === null) this._investmentDraft.battery = Number(cfg.battery_investment || 0);
    if (this._investmentDraft.batteryStart === null) this._investmentDraft.batteryStart = cfg.battery_investment_start || "";
    const currency = this._summary?.currency || "EUR";
    const investmentFields = [
      ...(this.showPv() ? [{ key: "pv", label: this.tr("Investering zonnepanelen", "Solar investment"), value: this._investmentDraft.pv }] : []),
      ...(this.showBattery() ? [{ key: "battery", label: this.tr("Investering batterij", "Battery investment"), value: this._investmentDraft.battery }] : [])
    ];
    return `<div class="section settingsSection"><h2>${this.tr("Instellingen", "Settings")}</h2>
      ${this.renderPanelAccessSettings()}
      <div class="settingsGroup themeSettings"><div class="settingsTitle">${this.tr("Grafiekthema", "Chart theme")}</div>
        <div class="themeGrid">${themes.map(([key,label]) => {
          const palette = this.chartThemePalette(key);
          const swatches = [palette.cost, palette.pv, palette.battery, palette.import, palette.export];
          return `<button class="themeOption ${this._chartTheme === key ? "active" : ""}" data-chart-theme="${key}"><span class="themeSwatches">${swatches.map(color => `<i style="background:${color}"></i>`).join("")}</span><span>${label}</span></button>`;
        }).join("")}</div>
      </div>
      ${this.renderFixedCostSettings()}
      ${investmentFields.length ? `<div class="settingsGroup investmentSettings"><div class="settingsTitle">${this.tr("Investeringen", "Investments")}</div>
        <div class="investmentFields">${investmentFields.map(item => `<label><span>${item.label} (${currency})</span><input type="number" min="0" step="0.01" inputmode="decimal" data-investment="${item.key}" value="${Number.isFinite(Number(item.value)) && Number(item.value) > 0 ? Number(item.value) : ""}" placeholder="0.00"></label>`).join("")}</div>
        ${this.showBattery() ? `<div class="investmentFields"><label><span>${this.tr("Startdatum batterij-terugverdienberekening", "Battery investment start date")}</span><input id="batteryInvestmentStart" type="date" value="${/^\d{4}-\d{2}-\d{2}$/.test(this._investmentDraft.batteryStart || "") ? this._investmentDraft.batteryStart : ""}"><span class="hint">${this.tr("Leeg = volledige historie. Wijzigt alleen de terugverdienberekening.", "Empty = full history. Only affects investment progress.")}</span></label></div>` : ""}
        <div class="settingsActions"><button id="saveInvestments" class="primaryAction" ${this._investmentSaving ? "disabled" : ""}>${this._investmentSaving ? this.tr("Opslaan…", "Saving…") : this.tr("Opslaan", "Save")}</button>${this._investmentStatus ? `<span class="settingsStatus">${this._investmentStatus}</span>` : ""}</div>
      </div>` : ""}
      ${this.renderBatteryBasisSettings()}
      ${this.renderBatteryInitialization()}
      ${this.renderCashflowSettings()}
      ${this.renderDeviceSettings()}
    </div>`;
  }

  deviceItems() { return this._summary?.devices?.items || []; }

  escDevice(value) {
    return String(value ?? "").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
  }

  renderDeviceSettings() {
    if (!this.isAdmin()) return "";
    const profile = this._summary?.devices?.profile;
    const defaultDate = profile?.start_date || this._summary?.battery_cashflow?.profile?.start_date || this._summary?.config?.tracking_start_date || "";
    if (!this._deviceDraft) this._deviceDraft = {
      name:"",energy_entity:"",power_entity:"",start_date:defaultDate,
      mix_start_date:defaultDate,opening_energy:"",opening_price:"",create_sensors:true
    };
    const d = this._deviceDraft, esc = v=>this.escDevice(v);
    const states = this._hass?.states || {};
    const options = units => Object.entries(states).filter(([id,s])=>id.startsWith("sensor.") && units.includes(s.attributes?.unit_of_measurement))
      .map(([id,s])=>`<option value="${esc(id)}">${esc(s.attributes?.friendly_name || id)}</option>`).join("");
    const list = this.deviceItems().map(item=>`<tr><td>${esc(item.name)}</td><td>${esc(item.energy_entity)}</td><td>${esc(item.start_date)}</td><td>${item.enabled ? this.tr("Actief","Active") : this.tr("Gepauzeerd","Paused")}</td><td><button data-toggle-device="${esc(item.id)}" data-enabled="${!item.enabled}" ${this._deviceBusy?"disabled":""}>${item.enabled?this.tr("Pauzeren","Pause"):this.tr("Hervatten","Resume")}</button></td></tr>`).join("");
    return `<div class="settingsGroup"><div class="settingsTitle">${this.tr("Apparaten","Tracked devices")}</div>
      <div class="hint">${this.tr("Kies niet-overlappende cumulatieve elektrische kWh-meters. Historie wordt lokaal vanuit Recorder gereconstrueerd. De apparaatkosten zijn een toerekening, geen extra factuurkosten.","Choose non-overlapping cumulative electrical energy meters. History is reconstructed locally from Recorder. Device costs are an allocation, not additional invoice costs.")}</div>
      ${list?`<div class="tableWrap"><table><thead><tr><th>${this.tr("Naam","Name")}</th><th>${this.tr("Energiemeter","Energy meter")}</th><th>${this.tr("Vanaf","From")}</th><th>Status</th><th></th></tr></thead><tbody>${list}</tbody></table></div>`:""}
      <div class="investmentFields">
        <label><span>${this.tr("Apparaatnaam","Device name")}</span><input data-device-field="name" value="${esc(d.name)}" placeholder="Heat pump" maxlength="100"></label>
        <label><span>${this.tr("Cumulatieve energie (kWh)","Cumulative energy (kWh)")}</span><input list="ectDeviceEnergy" data-device-field="energy_entity" value="${esc(d.energy_entity)}" placeholder="sensor.…"><datalist id="ectDeviceEnergy">${options(["Wh","kWh","MWh","GWh","J","kJ","MJ","GJ"])}</datalist></label>
        <label><span>${this.tr("Vermogen (optioneel)","Power (optional)")}</span><input list="ectDevicePower" data-device-field="power_entity" value="${esc(d.power_entity)}" placeholder="sensor.…"><datalist id="ectDevicePower">${options(["W","kW"])}</datalist></label>
        <label><span>${this.tr("Startdatum apparaat (00:00)","Device start date (00:00)")}</span><input type="date" data-device-field="start_date" value="${esc(d.start_date)}"></label>
      </div>
      ${profile ? `<div class="hint">${this.tr("Gemeenschappelijke historie vanaf","Shared history from")} ${esc(profile.start_date)}. ${this.tr("Nieuwe apparaten kunnen vanaf deze datum starten.","New devices can start from this date.")}</div>` : `<div class="investmentFields">
        <label><span>${this.tr("Gemeenschappelijke startdatum","Shared history start date")}</span><input type="date" data-device-field="mix_start_date" value="${esc(d.mix_start_date)}"></label>
        ${this.hasBattery()? `<label><span>${this.tr("Beginvoorraad intern (kWh, optioneel)","Opening internal stock (kWh, optional)")}</span><input type="number" step="any" min="0" data-device-field="opening_energy" value="${esc(d.opening_energy)}"></label>
        <label><span>${this.tr("Kostprijs beginvoorraad per kWh (optioneel)","Opening stock cost per kWh (optional)")}</span><input type="number" step="any" data-device-field="opening_price" value="${esc(d.opening_price)}"></label>`:""}
        </div><div class="hint">${this.tr("Deze startdatum en eventuele beginvoorraad gelden voor alle apparaten en worden daarna vastgelegd. Bij een batterij: gebruik alleen echte interne DC-energiemeters in de oorspronkelijke ECT-configuratie, plus AC-meters in AC cashflow. Laat beide voorraadvelden leeg als de beginvoorraad onbekend is; de basis kan herstellen bij gemeten lege batterijen.","This start date and optional opening stock apply to all devices and are then fixed. With a battery, use actual internal DC energy meters in the original ECT setup plus AC meters in AC cashflow. Leave both stock fields empty if unknown; basis can recover when batteries are observed empty.")}</div>`}
      <label class="deviceCheck"><input type="checkbox" data-device-field="create_sensors" ${d.create_sensors?"checked":""}>${this.tr("Home Assistant-sensoren aanmaken","Create Home Assistant sensors")}</label>
      <div class="settingsActions"><button id="addTrackedDevice" class="primaryAction" ${this._deviceBusy?"disabled":""}>${this.tr("Apparaat toevoegen","Add device")}</button><span class="settingsStatus">${esc(this._deviceStatus)}</span></div>
    </div>`;
  }

  async saveTrackedDevice() {
    if (!this.isAdmin() || this._deviceBusy) return;
    const d = this._deviceDraft || {};
    if (!d.name?.trim() || !d.energy_entity?.trim() || !d.start_date) {
      this._deviceStatus = this.tr("Naam, energiemeter en startdatum zijn verplicht.","Name, energy meter and start date are required.");
      this.render();return;
    }
    const first = !this._summary?.devices?.profile;
    const msg = {type:"energy_cost_tracker/devices/add",name:d.name.trim(),energy_entity:d.energy_entity.trim(),
      power_entity:d.power_entity.trim(),start_date:d.start_date,create_sensors:d.create_sensors};
    if (first) {
      msg.mix_start_date=d.mix_start_date || d.start_date;
      if (d.opening_energy !== "") msg.opening_energy=Number(d.opening_energy);
      if (d.opening_price !== "") msg.opening_price=Number(d.opening_price);
      if (!window.confirm(this.tr("Gemeenschappelijke startdatum en eventuele beginvoorraad vastleggen?","Confirm shared start date and optional opening stock?"))) return;
    }
    this._deviceBusy=true;this._deviceStatus="";this.render();
    try {
      const result=await this._hass.callWS(msg);
      this._deviceId=result.device_id;
      this._deviceDraft=null;
      this._deviceStatus=this.tr("Opgeslagen; historie wordt opgebouwd.","Saved; historical data will catch up.");
      await this.loadSummary();
    } catch(err) {this._deviceStatus=String(err?.message || err);}
    this._deviceBusy=false;this.render();
  }

  async toggleTrackedDevice(id,enabled) {
    if (!this.isAdmin() || this._deviceBusy) return;
    this._deviceBusy=true;this.render();
    try {
      await this._hass.callWS({type:"energy_cost_tracker/devices/set_enabled",device_id:id,enabled});
      await this.loadSummary();
      this._deviceStatus="";
    } catch(err) {this._deviceStatus=String(err?.message || err);}
    this._deviceBusy=false;this.render();
  }

  renderBatteryBasisSettings() {
    if (!this.hasBattery()) return "";
    const inv = this._summary?.battery_inventory || {};
    if (this.hasBatterySoc()) {
      return `<div class="settingsGroup batteryBasisSettings"><div class="settingsTitle">${this.tr("Batterij cost basis", "Battery cost basis")}</div><div class="settingsStatus">${this.tr("Automatische leegdetectie via de geconfigureerde SOC-hulpsensor(en). SOC wordt niet gebruikt voor de financiële berekeningen.", "Automatic empty detection uses the configured SOC helper sensor(s). SOC is not used for financial calculations.")}</div></div>`;
    }
    if (inv.basis_known) {
      return `<div class="settingsGroup batteryBasisSettings"><div class="settingsTitle">${this.tr("Batterij cost basis", "Battery cost basis")}</div><div class="settingsStatus">${this.tr("Cost basis is bekend. Een SOC-sensor is hiervoor niet meer nodig zolang de tracking doorloopt.", "The cost basis is known. An SOC sensor is no longer needed for this as long as tracking continues.")}</div></div>`;
    }
    return `<div class="settingsGroup batteryBasisSettings"><div class="settingsTitle">${this.tr("Batterij cost basis", "Battery cost basis")}</div>
      <div class="settingsStatus">${this.tr("De beginvoorraad van de batterij is nog onbekend. Gebruik deze actie alleen wanneer alle gekoppelde batterijen daadwerkelijk leeg zijn.", "The battery's initial inventory is still unknown. Use this action only when all connected batteries are physically empty.")}</div>
      <div class="settingsActions"><button id="markBatteryEmpty" class="warningAction" ${this._batteryEmptySaving ? "disabled" : ""}>${this._batteryEmptySaving ? this.tr("Bezig…", "Working…") : this.tr("Batterij is nu leeg", "Battery is empty now")}</button>${this._batteryEmptyStatus ? `<span class="settingsStatus">${this._batteryEmptyStatus}</span>` : ""}</div>
    </div>`;
  }

  renderCashflowSettings() {
    if (!this.isAdmin() || (!this.hasBattery() && !this._summary?.battery_cashflow)) return "";
    const p = this._summary?.battery_cashflow?.profile;
    const cfg = this._summary?.config || {};
    if (!this._cashflowDraft) this._cashflowDraft = {
      date: p?.start_date || cfg.battery_investment_start || "",
      charge: (p?.charge_entities || []).join(", "),
      discharge: (p?.discharge_entities || []).join(", ")
    };
    const d = this._cashflowDraft;
    const esc = value => String(value || "").replace(/[&<>"']/g, c => ({
      "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"
    })[c]);
    return `<div class="settingsGroup batteryBasisSettings">
      <div class="settingsTitle">${this.tr("Batterij AC-rendement", "Battery AC cashflow")}</div>
      <div class="settingsStatus">${this.tr("Gebruik externe cumulatieve AC-energiemeters, niet de interne batterijtellers. Alle AC-laadenergie (ook standby) telt mee. De oorspronkelijke interne boekhouding blijft apart bestaan.", "Use external cumulative AC energy meters, not internal battery counters. All AC input (including standby) is counted. The original internal accounting remains separate.")}</div>
      <div class="investmentFields">
        <label><span>${this.tr("Startdatum (00:00)", "Start date (00:00)")}</span><input type="date" data-cashflow-field="date" value="${esc(d.date)}"></label>
        <label><span>${this.tr("AC import / laden (kWh)", "AC import / charge (kWh)")}</span><input type="text" data-cashflow-field="charge" value="${esc(d.charge)}" placeholder="sensor.battery_1_energy_import, sensor.battery_2_energy_import"></label>
        <label><span>${this.tr("AC export / ontladen (kWh)", "AC export / discharge (kWh)")}</span><input type="text" data-cashflow-field="discharge" value="${esc(d.discharge)}" placeholder="sensor.battery_1_energy_export, sensor.battery_2_energy_export"></label>
      </div>
      <div class="settingsStatus">${this.tr("Scheid meerdere entity-ID's met komma's. Recorder moet historische AC-, net-, PV- en tariefgegevens bevatten. De berekening wordt in begrensde delen opgebouwd; ontbrekende historie blijft gemarkeerd. De AC-startdatum wordt ook voor de AC-terugverdienteller gebruikt.", "Separate entity IDs with commas. Recorder must contain historical AC, grid, PV and tariff data. The calculation catches up in bounded chunks; missing history is flagged. The AC start date also controls AC investment progress.")}</div>
      <div class="settingsActions"><button id="saveCashflow" class="primaryAction" ${this._cashflowSaving ? "disabled" : ""}>${this._cashflowSaving ? this.tr("Opslaan…", "Saving…") : this.tr("AC-rendement activeren", "Enable AC cashflow")}</button>
      ${p ? `<button id="disableCashflow" class="warningAction" ${this._cashflowSaving ? "disabled" : ""}>${this.tr("Deactiveren", "Disable")}</button>` : ""}
      ${this._cashflowStatus ? `<span class="settingsStatus">${esc(this._cashflowStatus)}</span>` : ""}</div>
    </div>`;
  }

  async saveCashflow(disable = false) {
    if (!this._hass || !this.isAdmin() || this._cashflowSaving) return;
    const d = this._cashflowDraft || {};
    const ids = value => String(value || "").split(/[,\s]+/).filter(Boolean);
    const message = disable
      ? this.tr("AC-rendement deactiveren? De berekende historie blijft bewaard.", "Disable AC cashflow? The calculated history is retained.")
      : this.tr("Bevestig de AC-energiemeters en startdatum. De Recorder-historie wordt gereconstrueerd in een afzonderlijke tabel.", "Confirm the AC energy meters and start date. Recorder history is reconstructed in a separate table.");
    if (!window.confirm(message)) return;
    this._cashflowSaving = true;
    this._cashflowStatus = "";
    this.render();
    try {
      await this._hass.callWS({
        type: "energy_cost_tracker/battery/cashflow/configure",
        start_date: d.date || "", charge_entities: ids(d.charge),
        discharge_entities: ids(d.discharge), enabled: !disable
      });
      this._summary = await this._hass.callWS({type:"energy_cost_tracker/summary"});
      this._cashflowStatus = disable ? this.tr("Gedeactiveerd", "Disabled") : this.tr("Opgeslagen. Historie wordt opgebouwd.", "Saved. History will catch up.");
    } catch (err) {
      this._cashflowStatus = `${this.tr("Opslaan mislukt", "Save failed")}: ${String(err?.message || err?.code || err)}`;
    }
    this._cashflowSaving = false;
    this.render();
  }

  cashflowMoney(data, field) {
    const value = data?.[field];
    if (value === null || value === undefined) return "—";
    const missing = field === "net_return"
      ? Number(data.missing_charge_cost || 0) + Number(data.missing_discharge_value || 0)
      : Number(data["missing_" + field] || 0);
    return this.money(value) + (missing ? " *" : "");
  }

  acFlowTooltip(r) {
    const values = [
      ["charge_from_solar_kwh",this.tr("Laden uit zon","Charge from solar")],
      ["charge_from_grid_kwh",this.tr("Laden uit net","Charge from grid")],
      ["discharge_to_home_kwh",this.tr("Ontladen naar huis","Discharge to home")],
      ["discharge_to_grid_kwh",this.tr("Ontladen naar net","Discharge to grid")]
    ];
    return values.map(([key,label]) => `<br>${label}: ${r[key] == null ? "—" : this.num(r[key],3)+" kWh"}`).join("") +
      (r.ac_flows_complete ? "" : `<br>⚠ ${this.tr("Uitsplitsing onvolledig", "Flow attribution incomplete")}`);
  }

  acEnergy(data, field) {
    const value = data?.[field];
    return value == null ? "—" : `${this.num(value,3)} kWh${Number(data["missing_"+field] || 0) ? " *" : ""}`;
  }

  renderBatteryCashflow() {
    const cf = this._summary?.battery_cashflow;
    if (!cf) return "";
    const t = cf.total || {};
    const money = (row, field) => this.cashflowMoney(row, field);
    const energy = (row, field) => this.acEnergy(row,field);
    const status = cf.error
      ? `${this.tr("AC-berekening gepauzeerd", "AC calculation paused")}: ${String(cf.error).replace(/[^a-zA-Z0-9_]/g, "")}`
      : cf.caught_up ? this.tr("Bijgewerkt t/m", "Processed through") : this.tr("Historie wordt opgebouwd t/m", "Catching up through");
    const rows = (cf.days || []).map(row => `<tr><td>${String(row.local_day).replace(/[^0-9-]/g,"")}</td><td data-label="${this.tr("AC laden","AC in")}">${energy(row,"charge_kwh")}</td><td data-label="${this.tr("AC ontladen","AC out")}">${energy(row,"discharge_kwh")}</td><td data-label="${this.tr("Kosten","Cost")}">${money(row,"charge_cost")}</td><td data-label="${this.tr("Waarde","Value")}">${money(row,"discharge_value")}</td><td data-label="${this.tr("Netto","Net")}">${money(row,"net_return")}</td></tr>`).join("");
    return `<details class="section acDaily"><summary>${this.tr("AC-dagoverzicht en totalen", "AC daily breakdown and totals")}</summary>
      <div class="assetDetailLine"><span>${this.tr("Vanaf", "From")} ${String(cf.profile?.start_date || "").replace(/[^0-9-]/g,"")}</span><span>${status} ${this.dateTime(new Date(Number(cf.covered_until) * 1000).toISOString())}</span><button id="refreshCashflow">${this.tr("Vernieuwen", "Refresh")}</button></div>
      ${this.kpiStrip([
        {label:this.tr("AC inkoopkosten incl. standby", "AC input cost incl. standby"), value:money(t,"charge_cost"), sub:energy(t,"charge_kwh")},
        {label:this.tr("AC ontlaadwaarde", "AC output value"), value:money(t,"discharge_value"), sub:energy(t,"discharge_kwh")},
        {label:this.tr("Netto rendement", "Net cash return"), value:money(t,"net_return")},
        {label:this.tr("Netto vandaag", "Net today"), value:money(cf.today,"net_return")}
      ])}
      <div class="hint">${this.tr("Netto = ontlaadwaarde minus AC-inputkosten. Dit omvat vermeden afname, terugleverwaarde en standby, zonder interne voorraadwaardering. * = onvolledig bekend subtotaal; de huidige dag loopt tot de laatst verwerkte kwartiergrens.", "Net = output value minus AC input cost. Includes avoided purchases, export value and standby, without internal inventory valuation. * = incomplete known subtotal; the current day runs through the last processed quarter.")}</div>
      ${!cf.caught_up ? `<div class="settingsStatus">${this.tr("Terugverdienberekening is voorlopig totdat de historie is ingehaald.", "Investment progress is provisional until history catches up.")}</div>` : ""}
      ${rows ? `<div class="tableWrap acDailyTable"><table><thead><tr><th>${this.tr("Datum","Date")}</th><th>${this.tr("AC laden","AC in")}</th><th>${this.tr("AC ontladen","AC out")}</th><th>${this.tr("Kosten","Cost")}</th><th>${this.tr("Waarde","Value")}</th><th>${this.tr("Netto","Net")}</th></tr></thead><tbody>${rows}</tbody></table></div>` : ""}
      <div class="hint">${this.tr("Dagoverzicht: meest recente 31 dagen; totaal omvat de volledige gekozen periode.", "Daily view: most recent 31 days; totals include the entire selected period.")}</div>
    </details>`;
  }

  renderBatteryInitialization() {
    if (!this.hasBattery() || !this.isAdmin()) return "";
    const cfg = this._summary?.config || {};
    const d = this._basisDraft;
    if (d.date === null) d.date = cfg.battery_investment_start || "";
    const p = this._basisPreview;
    const validDate = /^\d{4}-\d{2}-\d{2}$/.test(d.date || "") ? d.date : "";
    const numeric = v => v !== "" && Number.isFinite(Number(v)) ? Number(v) : "";
    const canPreview = d.energy !== "" && d.price !== "" && Number.isFinite(Number(d.energy)) &&
      Number(d.energy) >= 0 && Number.isFinite(Number(d.price));
    return `<div class="settingsGroup batteryBasisSettings"><div class="settingsTitle">${this.tr("Batterijboekhouding initialiseren", "Initialize battery accounting")}</div>
      <div class="settingsStatus">${this.tr("Kies een historische startdatum (00:00 in Home Assistant) of laat de datum leeg voor de huidige voorraad. Geef de totale bruikbare beginvoorraad op, niet de nominale capaciteit. Gratis beginvoorraad: prijs 0. Alle latere laadkosten blijven meetellen.", "Choose a historical start date (00:00 in Home Assistant) or leave it empty for current stock. Enter total usable opening stock, not nominal capacity. Free opening stock: price 0. All later charge costs still count.")}</div>
      <div class="investmentFields">
        <label><span>${this.tr("Startdatum (leeg = nu)", "Start date (empty = now)")}</span><input type="date" data-basis-field="date" value="${validDate}"></label>
        <label><span>${this.tr("Bruikbare beginvoorraad (kWh)", "Usable opening stock (kWh)")}</span><input type="number" min="0" step="0.001" data-basis-field="energy" value="${numeric(d.energy)}"></label>
        <label><span>${this.tr("Oorspronkelijke prijs per kWh", "Original price per kWh")}</span><input type="number" step="0.00001" data-basis-field="price" value="${numeric(d.price)}"></label>
      </div>
      <div class="settingsStatus">${this.tr("Herberekening vult alleen onbekende winst in waar de energiestromen en kosten aantoonbaar beschikbaar zijn. Meetgaten blijven onvolledig. Een bekende actuele voorraad wordt niet overschreven.", "Replay fills unknown profit only where measured flows and costs are available. Metering gaps remain incomplete. A known current inventory is not overwritten.")}</div>
      ${this._basisError ? `<div class="settingsStatus">${this.tr("Actie niet mogelijk of metingen zijn gewijzigd sinds de preview. Controleer datum, voorraad en energiesensoren en maak een nieuwe preview. Initialisatie vanaf nu vereist een onbekende actuele basis.", "Action unavailable or measurements changed since preview. Check date, stock and energy sensors, then preview again. Current initialization requires an unknown current basis.")}</div>` : ""}
      ${p ? `<div class="settingsStatus">${p.applied ? this.tr("Toegepast", "Applied") : this.tr("Preview", "Preview")} · ${this.tr("Herstelde intervallen", "Repairable intervals")}: ${Number(p.repaired_intervals || 0)} · ${this.tr("Onvolledig", "Unresolved")}: ${Number(p.unresolved_intervals || 0)} · ${this.tr("Actuele voorraad initialiseren", "Initialize current stock")}: ${p.live_inventory_initialized ? this.tr("Ja", "Yes") : this.tr("Nee", "No")}${p.remaining_energy_kwh != null ? ` · ${this.tr("Berekende eindvoorraad", "Calculated ending stock")}: ${this.num(p.remaining_energy_kwh,3)} kWh / ${this.money(p.remaining_cost_basis)}` : ""}${p.first_blocker ? ` · ${this.tr("Eerste blokkade", "First blocker")}: ${String(p.first_blocker.reason || "").replace(/[^a-z_]/g, "")}` : ""}</div>` : ""}
      <div class="settingsActions"><button id="previewBatteryBasis" class="primaryAction" ${!canPreview || this._basisBusy ? "disabled" : ""}>${this.tr("Preview", "Preview")}</button><button id="applyBatteryBasis" class="warningAction" ${!p || p.applied || this._basisBusy || (!p.repaired_intervals && !p.live_inventory_initialized) ? "disabled" : ""}>${this.tr("Initialisatie toepassen", "Apply initialization")}</button></div>
    </div>`;
  }

  async initializeBatteryBasis(apply) {
    if (!this._hass || !this.isAdmin() || this._basisBusy) return;
    if (apply && (!this._basisPreview || this._basisPreview.applied || !window.confirm(this.tr(
      "Bevestig de opgegeven beginvoorraad en prijs en controleer de berekende eindvoorraad in de preview. Alleen ontbrekende batterijwinst wordt herberekend; meetgegevens blijven behouden.",
      "Confirm the opening stock and price and verify the calculated ending stock in the preview. Only unknown battery profit is reconstructed; measurements are preserved."
    )))) return;
    const d = this._basisDraft;
    if (d.energy === "" || d.price === "") return;
    this._basisBusy = true;
    this._basisError = false;
    this.render();
    try {
      this._basisPreview = await this._hass.callWS({
        type: "energy_cost_tracker/battery/initialize",
        start_date: d.date || "", energy_kwh: Number(d.energy),
        price_per_kwh: Number(d.price), apply,
        preview_token: this._basisPreview?.preview_token || ""
      });
      if (apply) {
        this._summary = await this._hass.callWS({type: "energy_cost_tracker/summary"});
        this.updateLivePricesFromHass();
        this._history = null;
        await this.loadSummary();
      }
    } catch (err) {
      this._basisPreview = null;
      this._basisError = true;
    }
    this._basisBusy = false;
    this.render();
  }

  async markBatteryEmpty() {
    if (!this._hass || this._batteryEmptySaving) return;
    const confirmed = window.confirm(this.tr(
      "Bevestig alleen als alle gekoppelde batterijen nu daadwerkelijk leeg zijn. Hiermee wordt de onbekende beginvoorraad afgesloten.",
      "Confirm only if all connected batteries are physically empty now. This resolves the unknown initial inventory."
    ));
    if (!confirmed) return;
    this._batteryEmptySaving = true;
    this._batteryEmptyStatus = "";
    this.render();
    try {
      await this._hass.callWS({ type: "energy_cost_tracker/battery/mark_empty" });
      this._summary = await this._hass.callWS({ type: "energy_cost_tracker/summary" });
      this.updateLivePricesFromHass();
      this._batteryEmptyStatus = this.tr("Cost basis is nu bekend", "Cost basis is now known");
    } catch (err) {
      this._batteryEmptyStatus = `${this.tr("Actie mislukt", "Action failed")}: ${String(err)}`;
    }
    this._batteryEmptySaving = false;
    this.render();
  }

  async saveInvestmentSettings() {
    if (!this._hass || this._investmentSaving) return;
    const payload = { type: "energy_cost_tracker/settings/update" };
    if (this.showPv()) payload.pv_investment = Math.max(0, Number(this._investmentDraft.pv || 0));
    if (this.showBattery()) {
      payload.battery_investment = Math.max(0, Number(this._investmentDraft.battery || 0));
      payload.battery_investment_start = this._investmentDraft.batteryStart || "";
    }
    this._investmentSaving = true;
    this._investmentStatus = "";
    this.render();
    try {
      await this._hass.callWS(payload);
      this._summary = await this._hass.callWS({ type: "energy_cost_tracker/summary" });
      this.updateLivePricesFromHass();
      this._investmentDraft.pv = Number(this._summary?.config?.pv_investment || 0);
      this._investmentDraft.battery = Number(this._summary?.config?.battery_investment || 0);
      this._investmentDraft.batteryStart = this._summary?.config?.battery_investment_start || "";
      this._investmentStatus = this.tr("Opgeslagen", "Saved");
    } catch (err) {
      this._investmentStatus = `${this.tr("Opslaan mislukt", "Save failed")}: ${String(err)}`;
    }
    this._investmentSaving = false;
    this.render();
  }

  renderInvestmentProgress(kind) {
    const cfg = this._summary?.config || {};
    const isSolar = kind === "solar";
    const total = !isSolar && cfg.battery_investment_start ? this.period("battery_investment") : this.period("total");
    const investment = Number(isSolar ? cfg.pv_investment : cfg.battery_investment);
    if (!Number.isFinite(investment) || investment <= 0) return "";
    const exactKey = isSolar ? "pv_value" : "battery_profit";
    const knownKey = isSolar ? "known_pv_value" : "known_battery_profit";
    const incompleteKey = isSolar ? "incomplete_pv_intervals" : "incomplete_battery_intervals";
    const cf = !isSolar ? this._summary?.battery_cashflow : null;
    const earned = cf ? cf.total?.net_return : this.knownPeriodValue(total, exactKey, knownKey);
    const ratio = this.investmentPercent(earned, investment);
    const incomplete = cf ? (!cf.caught_up || !cf.total?.complete || Boolean(cf.error)) : Number(total?.[incompleteKey] || 0) > 0;
    const investmentStart = cf?.profile?.start_date || cfg.battery_investment_start;
    const barWidth = ratio === null ? 0 : Math.max(0, Math.min(100, ratio));
    return `<div class="section investmentProgress">
      <div class="investmentCompact"><div><span>${isSolar ? this.tr("Investering zonnepanelen", "Solar investment") : this.tr("Investering batterij", "Battery investment")}</span><b>${earned === null ? "—" : `${this.money(earned)}${incomplete ? " *" : ""}`} / ${this.money(investment)}</b></div><strong>${ratio === null ? "—" : `${this.percent(ratio, cf ? 2 : 1)}${incomplete ? " *" : ""}`}</strong></div>
      ${!isSolar && investmentStart ? `<div class="hint">${this.tr("Vanaf", "From")} ${String(investmentStart).replace(/[^0-9-]/g,"")}${cf ? " · " + this.tr("AC-nettorendement", "AC net cash return") : ""}</div>` : ""}
      <div class="investmentBar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${ratio === null ? 0 : Math.round(barWidth)}"><i style="width:${barWidth.toFixed(2)}%"></i></div>
    </div>`;
  }

  assetChartSeries(kind) {
    if (kind === "device") return {
      bars:[
        {toggle:"device_grid",key:"grid_kwh",label:this.tr("Net","Grid"),cls:"deviceGrid"},
        {toggle:"device_solar",key:"solar_kwh",label:this.tr("Zon","Solar"),cls:"deviceSolar"},
        {toggle:"device_battery",key:"battery_kwh",label:this.tr("Batterij","Battery"),cls:"deviceBattery"},
        {toggle:"device_unknown",key:"unknown_kwh",label:this.tr("Onbekend","Unknown"),cls:"deviceUnknown"}
      ],
      lines:[{toggle:"device_cost",key:"cost",label:this.tr("Verbruikskosten","Consumption cost"),cls:"deviceCost"}]
    };
    if (kind === "solar") {
      return {
        bars: [
          { toggle: "solar_production", key: "pv_production_kwh", label: this.tr("PV-productie", "Solar production"), cls: "solarProduction" },
          { toggle: "solar_direct", key: "pv_direct_kwh", label: this.tr("Direct verbruik", "Direct use"), cls: "solarDirect" },
          { toggle: "solar_export", key: "pv_export_kwh", label: this.tr("Teruglevering", "Grid export"), cls: "solarExport" },
          ...(this.showBattery() ? [{ toggle: "solar_battery", key: "pv_to_battery_kwh", label: this.tr("Naar batterij", "To battery"), cls: "solarBattery" }] : [])
        ],
        lines: [
          { toggle: "solar_value", key: "pv_value", label: this.tr("PV-waarde", "Solar value"), cls: "solarValue" }
        ]
      };
    }
    return {
      bars: [
        { toggle: "battery_charge_energy", key: "battery_charge_kwh", label: this.tr("Laden", "Charge"), cls: "batteryCharge" },
        { toggle: "battery_discharge_energy", key: "battery_discharge_kwh", label: this.tr("Ontladen", "Discharge"), cls: "batteryDischarge" },
        ...(this.acEnabled() ? [
          { toggle: "charge_from_solar_kwh", key: "charge_from_solar_kwh", label: this.tr("Laden uit zon", "Charge from solar"), cls: "acSolar" },
          { toggle: "charge_from_grid_kwh", key: "charge_from_grid_kwh", label: this.tr("Laden uit net", "Charge from grid"), cls: "acGridIn" },
          { toggle: "discharge_to_home_kwh", key: "discharge_to_home_kwh", label: this.tr("Ontladen naar huis", "Discharge to home"), cls: "acHome" },
          { toggle: "discharge_to_grid_kwh", key: "discharge_to_grid_kwh", label: this.tr("Ontladen naar net", "Discharge to grid"), cls: "acGridOut" }
        ] : [])
      ],
      lines: [
        { toggle: "battery_charge_cost_series", key: "battery_charge_cost", label: this.tr("Laadkosten", "Charge cost"), cls: "batteryChargeCost" },
        { toggle: "battery_discharge_value_series", key: "battery_discharge_value", label: this.tr("Ontlaadwaarde", "Discharge value"), cls: "batteryDischargeValue" },
        { toggle: "battery_profit_series", key: "battery_profit", label: this.batteryNetLabel(), cls: "batteryProfitValue" }
      ]
    };
  }

  assetChartSeriesSelector(kind) {
    const cfg = this.assetChartSeries(kind);
    // These are aggregated €-per-period lines, so their toggles are valid in every view.
    const items = [...cfg.bars.map(x => ({...x, line:false})), ...cfg.lines.map(x => ({...x, line:true}))];
    return `<div class="chartSeriesSelector">${items.map(item => `<button data-chart-series="${item.toggle}" class="seriesToggle ${item.cls} ${item.line ? "lineToggle" : ""} ${this._chartSeries[item.toggle] ? "active" : "off"}"><i></i>${item.label}</button>`).join("")}</div>`;
  }

  renderFinanceChart() {
    const chart = this.displayChart("overview");
    const rows = chart?.rows || [];
    const partial = rows.reduce((n, r) => n + Number(
      !r.financial_complete
      || (this.showPv() && !r.pv_complete)
      || (this.showBattery() && !r.battery_complete)
    ), 0);
    const header = `<div class="chartHead"><div><h2>${this.tr("Financieel verloop", "Financial overview")}</h2><div class="sub">${this.chartViewTitle()}${partial ? ` · ⚠ ${partial} ${this.tr("onvolledige punten", "incomplete points")}` : ""}</div></div>${this.chartControls()}</div>
      <div class="chartToolbar">${this.chartViewSelector()}${this.chartAverageMetrics("overview")}</div>
      ${this.chartSeriesSelector()}`;
    if (!chart || this._chartLoading) {
      return `<div class="section chartSection">${header}<div class="chartEmpty">${this._chartError || this.tr("Grafiek laden…", "Loading chart…")}</div></div>`;
    }
    if (!rows.length) {
      return `<div class="section chartSection">${header}<div class="chartEmpty">${this.tr("Geen ledgerdata in deze periode.", "No ledger data in this period.")}</div></div>`;
    }

    const hostWidth = Math.floor(this.getBoundingClientRect().width || window.innerWidth || 1000);
    const availableWidth = Math.max(320, Math.min(1460, hostWidth - (hostWidth <= 600 ? 36 : 64)));
    const minSlot = { month: 56, day: 30, hour: 36, quarter: 22 }[chart.granularity] || 32;
    const height = hostWidth <= 600 ? 350 : 390;
    const left = hostWidth <= 600 ? 58 : 72;
    const right = hostWidth <= 600 ? 62 : 76;
    const top = 32;
    const bottom = hostWidth <= 600 ? 54 : 62;
    const chartStartMs = new Date(chart.start).getTime();
    const chartEndMs = new Date(chart.end).getTime();
    const bucketUnitMs = { month: 30.4375 * 86400000, day: 86400000, hour: 3600000, quarter: 900000 }[chart.granularity] || 3600000;
    const timelineBuckets = Math.max(1, Math.round((chartEndMs - chartStartMs) / bucketUnitMs));
    const width = Math.max(availableWidth, left + right + timelineBuckets * minSlot);
    const plotW = width - left - right;
    const plotH = height - top - bottom;
    const financeKeys = [
      ["net_cost", true],
      ["pv_value", this.showPv()],
      ["battery_profit", this.showBattery()]
    ].filter(([key, available]) => available && this._chartSeries[key]).map(([key]) => key);
    // Tariff lines use the same aggregation level as the financial bars but are
    // independent of the user's import/export volume. The backend time-weights
    // the persisted tariff across each displayed bucket: Year -> month,
    // Month -> day, Day -> hour, Day 15 min -> quarter-hour tariff.
    // The period KPI above the chart remains the separate realized/action-weighted
    // price (cost or revenue divided by the actually priced energy).
    const priceRows = rows;
    const priceSeries = [
      ["import_price", "import_tariff_price"],
      ["export_price", "export_tariff_price"]
    ].filter(([toggle]) => this._chartSeries[toggle]);
    const priceKeys = priceSeries.map(([, key]) => key);
    const finite = value => value === null || value === undefined || value === "" ? null : (Number.isFinite(Number(value)) ? Number(value) : null);

    // Financial series overlap around zero instead of stacking. Every bar keeps
    // the same width and its real value/height; larger values are rendered first
    // so smaller values remain visible in front.
    const financeValues = rows.flatMap(r => financeKeys
      .map(key => finite(r[key]))
      .filter(value => value !== null));

    const niceAxis = (minValue, maxValue, targetTicks = 5, includeZero = false) => {
      let min = Number.isFinite(minValue) ? minValue : 0;
      let max = Number.isFinite(maxValue) ? maxValue : 1;
      if (includeZero) {
        min = Math.min(0, min);
        max = Math.max(0, max);
      }
      if (max <= min) {
        const delta = Math.max(Math.abs(max) * 0.1, 0.01);
        min -= delta;
        max += delta;
      }
      const rawStep = (max - min) / Math.max(2, targetTicks - 1);
      const magnitude = 10 ** Math.floor(Math.log10(Math.max(rawStep, 1e-9)));
      const normalized = rawStep / magnitude;
      const niceFactor = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10;
      const step = niceFactor * magnitude;
      let niceMin = Math.floor(min / step) * step;
      let niceMax = Math.ceil(max / step) * step;
      if (includeZero && min >= 0) niceMin = 0;
      if (includeZero && max <= 0) niceMax = 0;
      if (niceMax <= niceMin) niceMax = niceMin + step;
      const ticks = [];
      for (let value = niceMin, guard = 0; value <= niceMax + step * 0.25 && guard < 12; value += step, guard += 1) {
        ticks.push(Math.abs(value) < step * 1e-9 ? 0 : value);
      }
      return { min: niceMin, max: niceMax, ticks };
    };

    let financeMin = Math.min(0, ...(financeValues.length ? financeValues : [0]));
    let financeMax = Math.max(0, ...(financeValues.length ? financeValues : [0]));
    let financeAxis = niceAxis(financeMin, financeMax, 6, true);

    const priceValues = [];
    for (const r of priceRows) {
      for (const key of priceKeys) {
        const value = finite(r[key]);
        if (value !== null) priceValues.push(value);
      }
    }

    const ticksForFixedDomain = (min, max, targetTicks = 5) => {
      if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return [0];
      const rawStep = (max - min) / Math.max(2, targetTicks - 1);
      const magnitude = 10 ** Math.floor(Math.log10(Math.max(rawStep, 1e-9)));
      const normalized = rawStep / magnitude;
      const niceFactor = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10;
      const step = niceFactor * magnitude;
      const ticks = [];
      const first = Math.ceil((min - step * 1e-9) / step) * step;
      for (let value = first, guard = 0; value <= max + step * 1e-9 && guard < 14; value += step, guard += 1) {
        ticks.push(Math.abs(value) < step * 1e-9 ? 0 : value);
      }
      if (min <= 0 && max >= 0 && !ticks.some(value => Math.abs(value) < step * 1e-9)) ticks.push(0);
      ticks.sort((a, b) => a - b);
      return ticks;
    };

    const alignedAxis = (dataMin, dataMax, zeroRatio, targetTicks = 5) => {
      const safeRatio = Math.min(1 - 1e-6, Math.max(1e-6, zeroRatio));
      const negativeNeed = Math.max(0, -dataMin);
      const positiveNeed = Math.max(0, dataMax);
      const spanNeeded = Math.max(
        negativeNeed / safeRatio,
        positiveNeed / (1 - safeRatio),
        0.001
      ) * 1.08;
      const min = -safeRatio * spanNeeded;
      const max = (1 - safeRatio) * spanNeeded;
      return { min, max, ticks: ticksForFixedDomain(min, max, targetTicks) };
    };

    let priceAxis = null;
    if (priceValues.length) {
      let pMin = Math.min(...priceValues);
      let pMax = Math.max(...priceValues);
      const priceSpan = Math.max(pMax - pMin, Math.max(Math.abs(pMax), Math.abs(pMin), 0.05) * 0.04, 0.005);
      pMin -= priceSpan * 0.08;
      pMax += priceSpan * 0.08;

      // Both Y axes share exactly the same zero baseline. Normally the financial
      // axis is leading. If its zero is at an edge while tariff data crosses
      // zero, give the financial axis some empty room so negative tariffs are
      // still visible without moving the shared zero line.
      let zeroRatio = (0 - financeAxis.min) / (financeAxis.max - financeAxis.min); // fraction from bottom
      const financeZeroAtBottom = zeroRatio <= 1e-9;
      const financeZeroAtTop = zeroRatio >= 1 - 1e-9;
      if ((financeZeroAtBottom && pMin < 0) || (financeZeroAtTop && pMax > 0)) {
        const priceReference = niceAxis(pMin, pMax, 5, true);
        let candidateRatio = (0 - priceReference.min) / (priceReference.max - priceReference.min);
        // If the two axes contain values on opposite sides of zero only, neither
        // edge can be the shared baseline. Put zero in the middle so both remain visible.
        if (candidateRatio <= 1e-9 || candidateRatio >= 1 - 1e-9) candidateRatio = 0.5;
        zeroRatio = candidateRatio;
        financeAxis = alignedAxis(financeMin, financeMax, zeroRatio, 6);
      }

      zeroRatio = (0 - financeAxis.min) / (financeAxis.max - financeAxis.min);
      if (zeroRatio <= 1e-9 && pMin >= 0) {
        priceAxis = { min: 0, max: niceAxis(0, pMax, 5, true).max, ticks: niceAxis(0, pMax, 5, true).ticks };
      } else if (zeroRatio >= 1 - 1e-9 && pMax <= 0) {
        const axis = niceAxis(pMin, 0, 5, true);
        priceAxis = { min: axis.min, max: 0, ticks: axis.ticks };
      } else {
        priceAxis = alignedAxis(pMin, pMax, zeroRatio, 5);
      }
    }

    const fy = v => top + (financeAxis.max - Number(v)) / (financeAxis.max - financeAxis.min) * plotH;
    const py = v => top + (priceAxis.max - Number(v)) / (priceAxis.max - priceAxis.min) * plotH;
    const slotW = plotW / timelineBuckets;
    const timeX = ms => left + Math.max(0, Math.min(1, (ms - chartStartMs) / Math.max(1, chartEndMs - chartStartMs))) * plotW;
    const rowX = r => timeX((new Date(r.start).getTime() + new Date(r.end).getTime()) / 2);
    const groupW = Math.max(5, Math.min(slotW * 0.72, 46));
    const zeroY = fy(0);
    const barClass = { net_cost: "costBar", pv_value: "pvBar", battery_profit: "batteryBar" };

    const bars = rows.map((r, i) => {
      const visibleBars = financeKeys
        .map((key, seriesIndex) => ({ key, seriesIndex, value: finite(r[key]) }))
        .filter(item => item.value !== null && item.value !== 0)
        .sort((a, b) => {
          const magnitude = Math.abs(b.value) - Math.abs(a.value);
          return magnitude !== 0 ? magnitude : a.seriesIndex - b.seriesIndex;
        });

      const barW = Math.max(4, groupW);
      return visibleBars.map((item) => {
        // Largest absolute value is rendered first (behind), but every series
        // uses the same width so the visible top/bottom still reflects the real
        // value without implying a different bar weight.
        const yValue = fy(item.value);
        const y = Math.min(zeroY, yValue);
        const h = Math.max(1, Math.abs(zeroY - yValue));
        return `<rect class="chartBar ${barClass[item.key]}" x="${(rowX(r) - barW / 2).toFixed(2)}" y="${y.toFixed(2)}" width="${barW.toFixed(2)}" height="${h.toFixed(2)}" rx="2"></rect>`;
      }).join("");
    }).join("");

    const pricePath = key => {
      if (!priceAxis) return "";
      let d = "", open = false;
      priceRows.forEach(r => {
        const value = finite(r[key]);
        if (value === null) { open = false; return; }
        const center = (new Date(r.start).getTime() + new Date(r.end).getTime()) / 2;
        d += `${open ? "L" : "M"}${timeX(center).toFixed(2)},${py(value).toFixed(2)} `;
        open = true;
      });
      return d.trim();
    };

    const xTicks = this.chartTimeTicks(chartStartMs, chartEndMs, chart.granularity, plotW, timeX, timelineBuckets);

    return `<div class="section chartSection">
      ${header}
      <div class="chartBox">
        <svg id="financeChart" data-chart-context="overview" data-view-width="${width}" data-chart-start="${chartStartMs}" data-chart-end="${chartEndMs}" data-chart-left="${left}" data-chart-right="${right}" width="${width}" height="${height}" aria-label="${this.tr("Financieel verloop", "Financial overview")}" style="width:${width}px;height:${height}px;max-width:none">
          <text class="chartAxisTitle" x="${left}" y="16">${this.tr("€ per periode", "€ per period")}</text>
          ${priceAxis ? `<text class="chartAxisTitle chartAxisTitleRight" x="${width-right}" y="16" text-anchor="end">€/kWh</text>` : ""}
          ${financeAxis.ticks.map(v => `<line class="chartGrid" x1="${left}" x2="${width-right}" y1="${fy(v)}" y2="${fy(v)}"></line><text class="chartYLabel" x="${left-10}" y="${fy(v)+4}" text-anchor="end">${this.money(v)}</text>`).join("")}
          ${priceAxis ? priceAxis.ticks.map(v => `<text class="chartPriceYLabel" x="${width-right+10}" y="${py(v)+4}" text-anchor="start">${this.priceAxisAmount(v)}</text>`).join("") : ""}
          <line class="chartZero" x1="${left}" x2="${width-right}" y1="${zeroY}" y2="${zeroY}"></line>
          ${xTicks.map(tick => `<text class="chartXLabel" x="${tick.x}" y="${height-22}" text-anchor="middle">${tick.label}</text>`).join("")}
          ${bars}
          ${this._chartSeries.import_price && priceAxis ? `<path class="priceLine importPriceLine" d="${pricePath("import_tariff_price")}"></path>` : ""}
          ${this._chartSeries.export_price && priceAxis ? `<path class="priceLine exportPriceLine" d="${pricePath("export_tariff_price")}"></path>` : ""}
          <line id="chartCursor" class="chartCursor" x1="0" x2="0" y1="${top}" y2="${height-bottom}" visibility="hidden"></line>
        </svg>
        <div id="chartTooltip" class="chartTooltip" hidden></div>
      </div>
    </div>`;
  }

  renderAssetChart(kind) {
    const chart = this.displayChart(kind);
    const allRows = chart?.rows || [];
    const cfg = this.assetChartSeries(kind);
    const barsCfg = cfg.bars.filter(item => this._chartSeries[item.toggle]);
    const linesCfg = cfg.lines.filter(item => this._chartSeries[item.toggle]);
    const isSolar = kind === "solar";
    let displayStartMs = chart ? new Date(chart.start).getTime() : 0;
    let displayEndMs = chart ? new Date(chart.end).getTime() : 0;
    if (chart && isSolar && ["hour", "quarter"].includes(chart.granularity)) {
      const daylight = this.solarDaylightWindow(this._chartAnchor);
      if (daylight && daylight.end > daylight.start) {
        displayStartMs = Math.max(displayStartMs, daylight.start);
        displayEndMs = Math.min(displayEndMs, daylight.end);
      }
    }
    const rows = allRows.filter(row => {
      const start = new Date(row.start).getTime(), end = new Date(row.end).getTime();
      return end > displayStartMs && start < displayEndMs;
    });
    const partial = rows.reduce((n, r) => n + Number(kind === "device" ? !r.cost_complete : isSolar ? !r.pv_complete : !r.battery_complete), 0);
    const title = kind === "device" ? this.tr("Apparaatverbruik","Device consumption") : isSolar ? this.tr("Zonne-energie verloop", "Solar energy overview") : this.acEnabled() ? this.tr("Batterijverloop (AC)", "Battery overview (AC)") : this.tr("Batterijverloop", "Battery overview");
    const header = `<div class="chartHead"><div><h2>${title}</h2><div class="sub">${this.chartViewTitle()}${partial ? ` · ⚠ ${partial} ${this.tr("onvolledige punten", "incomplete points")}` : ""}</div></div>${this.chartControls()}</div>
      <div class="chartToolbar">${this.chartViewSelector()}${this.chartAverageMetrics(kind)}</div>
      ${this.assetChartSeriesSelector(kind)}`;
    if (!chart || this._chartLoading) return `<div class="section chartSection">${header}<div class="chartEmpty">${this._chartError || this.tr("Grafiek laden…", "Loading chart…")}</div></div>`;
    if (!rows.length) return `<div class="section chartSection">${header}<div class="chartEmpty">${this.tr("Geen ledgerdata in deze periode.", "No ledger data in this period.")}</div></div>`;

    const hostWidth = Math.floor(this.getBoundingClientRect().width || window.innerWidth || 1000);
    const availableWidth = Math.max(320, Math.min(1460, hostWidth - (hostWidth <= 600 ? 36 : 64)));
    const minSlot = { month: 56, day: 30, hour: 36, quarter: 22 }[chart.granularity] || 32;
    const height = hostWidth <= 600 ? 350 : 390;
    const left = hostWidth <= 600 ? 58 : 72;
    const right = hostWidth <= 600 ? 66 : 80;
    const top = 32;
    const bottom = hostWidth <= 600 ? 54 : 62;
    const chartStartMs = displayStartMs;
    const chartEndMs = displayEndMs;
    const bucketUnitMs = { month: 30.4375 * 86400000, day: 86400000, hour: 3600000, quarter: 900000 }[chart.granularity] || 3600000;
    const timelineBuckets = Math.max(1, Math.round((chartEndMs - chartStartMs) / bucketUnitMs));
    const width = Math.max(availableWidth, left + right + timelineBuckets * minSlot);
    const plotW = width - left - right;
    const plotH = height - top - bottom;
    const finite = value => value === null || value === undefined || value === "" ? null : (Number.isFinite(Number(value)) ? Number(value) : null);

    const niceAxis = (minValue, maxValue, targetTicks = 5, includeZero = false) => {
      let min = Number.isFinite(minValue) ? minValue : 0;
      let max = Number.isFinite(maxValue) ? maxValue : 1;
      if (includeZero) { min = Math.min(0,min); max = Math.max(0,max); }
      if (max <= min) { const delta = Math.max(Math.abs(max)*0.1,0.01); min -= delta; max += delta; }
      const rawStep = (max-min)/Math.max(2,targetTicks-1);
      const magnitude = 10 ** Math.floor(Math.log10(Math.max(rawStep,1e-9)));
      const normalized = rawStep/magnitude;
      const factor = normalized<=1?1:normalized<=2?2:normalized<=2.5?2.5:normalized<=5?5:10;
      const step = factor*magnitude;
      let niceMin = Math.floor(min/step)*step;
      let niceMax = Math.ceil(max/step)*step;
      if (includeZero && min>=0) niceMin=0;
      if (includeZero && max<=0) niceMax=0;
      if (niceMax<=niceMin) niceMax=niceMin+step;
      const ticks=[];
      for(let v=niceMin,g=0;v<=niceMax+step*.25&&g<12;v+=step,g++) ticks.push(Math.abs(v)<step*1e-9?0:v);
      return {min:niceMin,max:niceMax,ticks};
    };
    const ticksForFixedDomain = (min,max,targetTicks=5) => {
      if (!Number.isFinite(min)||!Number.isFinite(max)||max<=min) return [0];
      const raw=(max-min)/Math.max(2,targetTicks-1), mag=10**Math.floor(Math.log10(Math.max(raw,1e-9))), norm=raw/mag;
      const factor=norm<=1?1:norm<=2?2:norm<=2.5?2.5:norm<=5?5:10, step=factor*mag, ticks=[];
      const first=Math.ceil((min-step*1e-9)/step)*step;
      for(let v=first,g=0;v<=max+step*1e-9&&g<14;v+=step,g++) ticks.push(Math.abs(v)<step*1e-9?0:v);
      if(min<=0&&max>=0&&!ticks.some(v=>Math.abs(v)<step*1e-9)) ticks.push(0);
      return ticks.sort((a,b)=>a-b);
    };
    const alignedAxis=(dataMin,dataMax,zeroRatio,targetTicks=5)=>{
      const ratio=Math.min(1-1e-6,Math.max(1e-6,zeroRatio));
      const span=Math.max(Math.max(0,-dataMin)/ratio,Math.max(0,dataMax)/(1-ratio),0.001)*1.08;
      const min=-ratio*span,max=(1-ratio)*span;
      return {min,max,ticks:ticksForFixedDomain(min,max,targetTicks)};
    };

    const primaryValues = kind === "device" ? rows.map(r=>barsCfg.reduce((sum,item)=>sum+(finite(r[item.key]) || 0),0)) : rows.flatMap(r => barsCfg.map(item => finite(r[item.key])).filter(v => v !== null));
    let primaryMin = Math.min(0,...(primaryValues.length?primaryValues:[0]));
    let primaryMax = Math.max(0,...(primaryValues.length?primaryValues:[0]));
    let primaryAxis = niceAxis(primaryMin,primaryMax,6,true);
    const secondaryValues = rows.flatMap(r => linesCfg.map(item => finite(r[item.key])).filter(v => v !== null));
    let secondaryAxis = null;
    if (secondaryValues.length) {
      let sMin=Math.min(...secondaryValues), sMax=Math.max(...secondaryValues);
      const span=Math.max(sMax-sMin,Math.max(Math.abs(sMin),Math.abs(sMax),0.05)*0.04,0.005);
      sMin-=span*.08; sMax+=span*.08;
      let zeroRatio=(0-primaryAxis.min)/(primaryAxis.max-primaryAxis.min);
      if ((zeroRatio<=1e-9&&sMin<0)||(zeroRatio>=1-1e-9&&sMax>0)) {
        const ref=niceAxis(sMin,sMax,5,true);
        let candidate=(0-ref.min)/(ref.max-ref.min);
        if(candidate<=1e-9||candidate>=1-1e-9) candidate=.5;
        primaryAxis=alignedAxis(primaryMin,primaryMax,candidate,6);
        zeroRatio=candidate;
      }
      if(zeroRatio<=1e-9&&sMin>=0) secondaryAxis=niceAxis(0,sMax,5,true);
      else if(zeroRatio>=1-1e-9&&sMax<=0) secondaryAxis=niceAxis(sMin,0,5,true);
      else secondaryAxis=alignedAxis(sMin,sMax,zeroRatio,5);
    }

    const fy=v=>top+(primaryAxis.max-Number(v))/(primaryAxis.max-primaryAxis.min)*plotH;
    const sy=v=>top+(secondaryAxis.max-Number(v))/(secondaryAxis.max-secondaryAxis.min)*plotH;
    const slotW=plotW/timelineBuckets, timeX=ms=>left+Math.max(0,Math.min(1,(ms-chartStartMs)/Math.max(1,chartEndMs-chartStartMs)))*plotW, rowX=r=>timeX((new Date(r.start).getTime()+new Date(r.end).getTime())/2), groupW=Math.max(5,Math.min(slotW*.72,46)), zeroY=fy(0);
    const grouped = !isSolar && this.acEnabled() && barsCfg.some(item => item.cls.startsWith("ac"));
    const bars=rows.map((r,i)=>{
      if (kind === "device") {
        let cumulative=0;
        return barsCfg.map(item=>{
          const value=finite(r[item.key]);if(value===null||value<=0)return "";
          const y0=fy(cumulative);cumulative+=value;const y=fy(cumulative);
          return `<rect class="chartBar ${item.cls}Bar" x="${(rowX(r)-groupW/2).toFixed(2)}" y="${y.toFixed(2)}" width="${groupW.toFixed(2)}" height="${Math.max(0,y0-y).toFixed(2)}"></rect>`;
        }).join("");
      }
      const items=barsCfg.map((item,index)=>({...item,index,value:finite(r[item.key])})).filter(x=>x.value!==null&&x.value!==0).sort((a,b)=>Math.abs(b.value)-Math.abs(a.value)||a.index-b.index);
      return items.map(item=>{
        const yv=fy(item.value),y=Math.min(zeroY,yv),h=Math.max(1,Math.abs(zeroY-yv));
        const w=grouped ? groupW/Math.max(1,barsCfg.length) : groupW;
        const x=rowX(r)-groupW/2+(grouped ? item.index*w : 0);
        return `<rect class="chartBar ${item.cls}Bar" x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${w.toFixed(2)}" height="${h.toFixed(2)}" rx="2"></rect>`
      }).join("");
    }).join("");
    const linePath=item=>{if(!secondaryAxis)return"";let d="",open=false;rows.forEach(r=>{const v=finite(r[item.key]);if(v===null){open=false;return;}d+=`${open?"L":"M"}${rowX(r).toFixed(2)},${sy(v).toFixed(2)} `;open=true;});return d.trim();};
    const xTicks=this.chartTimeTicks(chartStartMs,chartEndMs,chart.granularity,plotW,timeX,timelineBuckets);
    const primaryTitle=this.tr("kWh per periode","kWh per period"), secondaryTitle=this.tr("€ per periode","€ per period");

    return `<div class="section chartSection">${header}<div class="chartBox"><svg id="financeChart" data-chart-context="${kind}" data-view-width="${width}" data-chart-start="${chartStartMs}" data-chart-end="${chartEndMs}" data-chart-left="${left}" data-chart-right="${right}" width="${width}" height="${height}" aria-label="${title}" style="width:${width}px;height:${height}px;max-width:none">
      <text class="chartAxisTitle" x="${left}" y="16">${primaryTitle}</text>${secondaryAxis?`<text class="chartAxisTitle" x="${width-right}" y="16" text-anchor="end">${secondaryTitle}</text>`:""}
      ${primaryAxis.ticks.map(v=>`<line class="chartGrid" x1="${left}" x2="${width-right}" y1="${fy(v)}" y2="${fy(v)}"></line><text class="chartYLabel" x="${left-10}" y="${fy(v)+4}" text-anchor="end">${this.num(v,3)}</text>`).join("")}
      ${secondaryAxis?secondaryAxis.ticks.map(v=>`<text class="chartPriceYLabel" x="${width-right+10}" y="${sy(v)+4}" text-anchor="start">${this.money(v)}</text>`).join(""):""}
      <line class="chartZero" x1="${left}" x2="${width-right}" y1="${zeroY}" y2="${zeroY}"></line>
      ${xTicks.map(tick=>`<text class="chartXLabel" x="${tick.x}" y="${height-22}" text-anchor="middle">${tick.label}</text>`).join("")}${bars}
      ${linesCfg.map(item=>`<path class="priceLine ${item.cls}Line" d="${linePath(item)}"></path>`).join("")}
      <line id="chartCursor" class="chartCursor" x1="0" x2="0" y1="${top}" y2="${height-bottom}" visibility="hidden"></line></svg><div id="chartTooltip" class="chartTooltip" hidden></div></div></div>`;
  }

  bindChartInteractions() {
    this.shadowRoot.querySelectorAll("[data-chart-view]").forEach(el => el.addEventListener("click", () => this.loadChartView(el.dataset.chartView, this._chartAnchor)));
    this.shadowRoot.querySelectorAll("[data-chart-series]").forEach(el => el.addEventListener("click", () => {
      const key = el.dataset.chartSeries;
      this._chartSeries[key] = !this._chartSeries[key];
      try { localStorage.setItem("energy_cost_tracker_chart_series", JSON.stringify(this._chartSeries)); } catch (_) {}
      this.render();
    }));
    this.shadowRoot.querySelectorAll("[data-chart-theme]").forEach(el => el.addEventListener("click", () => {
      this._chartTheme = el.dataset.chartTheme;
      try { localStorage.setItem("energy_cost_tracker_chart_theme", this._chartTheme); } catch (_) {}
      this.render();
    }));
    this.shadowRoot.querySelector("#chartPrev")?.addEventListener("click", () => this.shiftChart(-1));
    this.shadowRoot.querySelector("#chartNext")?.addEventListener("click", () => this.shiftChart(1));
    this.shadowRoot.querySelector("#chartNow")?.addEventListener("click", () => this.resetChart());

    const svg = this.shadowRoot.querySelector("#financeChart");
    const chartBox = this.shadowRoot.querySelector(".chartBox");
    const display = this.displayChart(svg?.dataset.chartContext || "overview");
    if (!svg || !display?.rows?.length) return;

    const tooltip = this.shadowRoot.querySelector("#chartTooltip");
    const cursor = this.shadowRoot.querySelector("#chartCursor");
    const hostWidth = Math.floor(this.getBoundingClientRect().width || window.innerWidth || 1000);
    const left = Number(svg.dataset.chartLeft || (hostWidth <= 600 ? 58 : 72));
    const right = Number(svg.dataset.chartRight || (hostWidth <= 600 ? 62 : 76));
    const viewW = Number(svg.dataset.viewWidth || 1000);
    const plotW = viewW - left - right;
    const chartStartMs = Number(svg.dataset.chartStart || new Date(display.start).getTime());
    const chartEndMs = Number(svg.dataset.chartEnd || new Date(display.end).getTime());
    const rows = display.rows.filter(row => new Date(row.end).getTime() > chartStartMs && new Date(row.start).getTime() < chartEndMs);
    const bucketUnitMs = { month: 30.4375 * 86400000, day: 86400000, hour: 3600000, quarter: 900000 }[display.granularity] || 3600000;
    const timelineBuckets = Math.max(1, Math.round((chartEndMs - chartStartMs) / bucketUnitMs));
    const slotW = plotW / timelineBuckets;
    const timeX = ms => left + Math.max(0, Math.min(1, (ms - chartStartMs) / Math.max(1, chartEndMs - chartStartMs))) * plotW;
    const rowX = row => timeX((new Date(row.start).getTime() + new Date(row.end).getTime()) / 2);

    if (chartBox && this._chartScrollTarget !== null) {
      const target = this._chartScrollTarget;
      this._chartScrollTarget = null;
      requestAnimationFrame(() => {
        const clampedTarget = Math.max(chartStartMs, Math.min(chartEndMs, target));
        const targetX = timeX(clampedTarget);
        const wanted = targetX - chartBox.clientWidth / 2;
        chartBox.scrollLeft = Math.max(0, Math.min(chartBox.scrollWidth - chartBox.clientWidth, wanted));
      });
    } else if (chartBox && this._chartNeedsInitialScroll) {
      this._chartNeedsInitialScroll = false;
      requestAnimationFrame(() => {
        const targetX = timeX(Math.min(Date.now(), chartEndMs));
        chartBox.scrollLeft = Math.max(0, Math.min(chartBox.scrollWidth - chartBox.clientWidth, targetX - chartBox.clientWidth / 2));
      });
    }

    const indexForEvent = ev => {
      const rect = svg.getBoundingClientRect();
      const vx = (ev.clientX - rect.left) / Math.max(1, rect.width) * viewW;
      const ratio = Math.max(0, Math.min(1, (vx - left) / Math.max(1, plotW)));
      const target = chartStartMs + ratio * (chartEndMs - chartStartMs);
      const containing = rows.findIndex(row => target >= new Date(row.start).getTime() && target < new Date(row.end).getTime());
      if (containing >= 0) return containing;
      let best = null, distance = Infinity;
      rows.forEach((row, index) => {
        const center = (new Date(row.start).getTime() + new Date(row.end).getTime()) / 2;
        const d = Math.abs(center - target);
        if (d < distance) { best = index; distance = d; }
      });
      return distance <= bucketUnitMs ? best : null;
    };
    const showTooltip = (ev, forcedIndex = null) => {
      if (!tooltip) return;
      const i = forcedIndex === null ? indexForEvent(ev) : forcedIndex;
      if (i === null || i === undefined || !rows[i]) { hideTooltip(); return; }
      const r = rows[i];
      const rect = svg.getBoundingClientRect();
      const context = svg.dataset.chartContext || "overview";
      const detailRows = context === "overview" || context === "device" || (context === "battery" && this.acEnabled())
        ? []
        : (Array.isArray(this._chart?.line_rows) ? this._chart.line_rows : []);
      let detail = null;
      if (detailRows.length) {
        const pointerX = ev?.clientX ?? (rect.left + rowX(r) / viewW * rect.width);
        const ratio = Math.max(0, Math.min(1, (pointerX - rect.left) / Math.max(1, rect.width)));
        const targetMs = new Date(this._chart.start).getTime() + ratio * (new Date(this._chart.end).getTime() - new Date(this._chart.start).getTime());
        detail = detailRows.reduce((best, candidate) => {
          const center = (new Date(candidate.start).getTime() + new Date(candidate.end).getTime()) / 2;
          if (!best) return candidate;
          const bestCenter = (new Date(best.start).getTime() + new Date(best.end).getTime()) / 2;
          return Math.abs(center - targetMs) < Math.abs(bestCenter - targetMs) ? candidate : best;
        }, null);
      }
      const px = rowX(r);
      if (cursor) { cursor.setAttribute("x1", px); cursor.setAttribute("x2", px); cursor.setAttribute("visibility", "visible"); }
      if (context === "device") {
        tooltip.innerHTML = `<b>${this.chartIntervalLabel(r,display.granularity)}</b><br>${this.tr("Verbruik","Consumption")}: ${this.deviceEnergy(r,"energy_kwh")}<br>${this.tr("Kosten","Cost")}: ${this.deviceMoney(r,"cost")}<br>${this.tr("Gem. prijs","Avg. price")}: ${this.price(r.average_price)}${r.average_price!=null&&!r.cost_complete?" *":""}<br>${this.tr("Net","Grid")}: ${this.deviceEnergy(r,"grid_kwh")}<br>${this.tr("Zon","Solar")}: ${this.deviceEnergy(r,"solar_kwh")}<br>${this.tr("Batterij","Battery")}: ${this.deviceEnergy(r,"battery_kwh")}<br>${this.tr("Onbekend","Unknown")}: ${this.deviceEnergy(r,"unknown_kwh")}${!r.cost_complete?`<br>⚠ ${this.tr("Onvolledige kosten","Incomplete costs")}`:""}`;
      } else if (context === "solar") {
        const partial = !r.pv_complete;
        tooltip.innerHTML = `<b>${this.chartIntervalLabel(r, this._chart?.granularity)}</b><br>${this.tr("PV-productie", "Solar production")}: ${this.num(r.pv_production_kwh,3)} kWh<br>${this.tr("Direct verbruik", "Direct use")}: ${this.num(r.pv_direct_kwh,3)} kWh<br>${this.tr("Teruglevering", "Grid export")}: ${this.num(r.pv_export_kwh,3)} kWh${this.showBattery() ? `<br>${this.tr("Naar batterij", "To battery")}: ${this.num(r.pv_to_battery_kwh,3)} kWh` : ""}<br>${this.tr("Zelfconsumptie", "Self-consumption")}: ${this.percent(this.solarSelfConsumption(r))}<br>${this.tr("PV-waarde", "Solar value")}: ${this.money(r.pv_value)}${partial ? `<br><span>⚠ ${this.tr("Bekend subtotaal / onvolledig", "Known subtotal / incomplete")}</span>` : ""}`;
      } else if (context === "battery") {
        const partial = !r.battery_complete;
        const acDetails = this.acEnabled() ? this.acFlowTooltip(r) : "";
        tooltip.innerHTML = `<b>${this.chartIntervalLabel(r, this._chart?.granularity)}</b><br>${this.tr("Laden", "Charge")}: ${this.num(r.battery_charge_kwh,3)} kWh<br>${this.tr("Ontladen", "Discharge")}: ${this.num(r.battery_discharge_kwh,3)} kWh<br>${this.tr("Laadkosten", "Charge cost")}: ${this.money(r.battery_charge_cost)}<br>${this.tr("Ontlaadwaarde", "Discharge value")}: ${this.money(r.battery_discharge_value)}<br>${this.batteryNetLabel()}: ${this.money(r.battery_profit)}${acDetails}${partial ? `<br><span>⚠ ${this.tr("Bekend subtotaal / onvolledig", "Known subtotal / incomplete")}</span>` : ""}`;
      } else {
        const partial = !r.financial_complete || (this.showPv() && !r.pv_complete) || (this.showBattery() && !r.battery_complete);
        const pvLine = this.showPv() ? `<br>${this.tr("PV-waarde", "Solar value")}: ${this.money(r.pv_value)}` : "";
        const batteryLine = this.showBattery() ? `<br>${this.batteryNetLabel()}: ${this.money(r.battery_profit)}` : "";
        tooltip.innerHTML = `<b>${this.chartIntervalLabel(r, this._chart?.granularity)}</b><br>${this.tr("Nettokosten", "Net cost")}: ${this.money(r.net_cost)}${pvLine}${batteryLine}<br>${this.tr("Importtarief", "Import tariff")}: ${this.price(r.import_tariff_price)}<br>${this.tr("Exporttarief", "Export tariff")}: ${this.price(r.export_tariff_price)}${partial ? `<br><span>⚠ ${this.tr("Bekend subtotaal / onvolledig", "Known subtotal / incomplete")}</span>` : ""}`;
      }
      tooltip.hidden = false;
      const pointerX = ev?.clientX ?? (rect.left + px / viewW * rect.width);
      let tx = pointerX - rect.left + 12;
      if (tx > rect.width - 215) tx = Math.max(4, tx - 230);
      tooltip.style.left = `${tx}px`;
      tooltip.style.top = "12px";
    };

    const hideTooltip = () => {
      if (tooltip) tooltip.hidden = true;
      if (cursor) cursor.setAttribute("visibility", "hidden");
    };

    const drillDown = row => {
      const nextView = { month: "day", day: "hour", hour: "quarter" }[this._chartView];
      if (!nextView || !row) return;
      const start = new Date(row.start).getTime();
      const end = new Date(row.end).getTime();
      const now = Date.now();
      const target = now >= start && now < end ? now : (start + end) / 2;
      this._touchTooltipIndex = null;
      hideTooltip();
      this.loadChartView(nextView, new Date(target), new Date(target));
    };

    const coarsePointer = (() => {
      try { return Boolean(window.matchMedia?.("(pointer: coarse)")?.matches); }
      catch (_) { return false; }
    })();
    const isTouchLikeEvent = ev => ev?.pointerType === "touch"
      || ev?.pointerType === "pen"
      || coarsePointer
      || hostWidth <= 600;
    const handleTap = (ev, index) => {
      if (index === null || index === undefined || !rows[index]) return;
      const now = Date.now();
      const secondTap = this._touchTooltipIndex === index && now - this._touchTooltipAt < 1800;
      if (secondTap) {
        drillDown(rows[index]);
        return;
      }
      this._touchTooltipIndex = index;
      this._touchTooltipAt = now;
      showTooltip(ev, index);
    };

    let touchStart = null;
    svg.addEventListener("pointermove", ev => {
      if (isTouchLikeEvent(ev)) return;
      showTooltip(ev);
    });
    svg.addEventListener("pointerleave", ev => {
      if (!isTouchLikeEvent(ev)) hideTooltip();
    });
    svg.addEventListener("pointerdown", ev => {
      if (!isTouchLikeEvent(ev)) return;
      const index = indexForEvent(ev);
      if (index === null) return;
      touchStart = { x: ev.clientX, y: ev.clientY, index };
    });
    svg.addEventListener("pointerup", ev => {
      if (!isTouchLikeEvent(ev) || !touchStart) return;
      const dx = ev.clientX - touchStart.x;
      const dy = ev.clientY - touchStart.y;
      const distance = Math.hypot(dx, dy);
      const index = touchStart.index;
      touchStart = null;
      this._suppressChartClickUntil = Date.now() + 500;

      // A swipe is scrolling, not a tooltip/drill action.
      if (distance > 10) {
        this._touchTooltipIndex = null;
        hideTooltip();
        return;
      }

      handleTap(ev, index);
    });
    svg.addEventListener("pointercancel", ev => {
      if (touchStart && isTouchLikeEvent(ev)) {
        // Native scrolling can cancel the pointer sequence. Suppress any
        // synthetic click that the WebView might still emit afterwards.
        this._suppressChartClickUntil = Date.now() + 500;
        this._touchTooltipIndex = null;
        hideTooltip();
      }
      touchStart = null;
    });
    svg.addEventListener("click", ev => {
      if (Date.now() < this._suppressChartClickUntil) return;
      const index = indexForEvent(ev);
      if (index === null) return;
      // Some Android WebViews report taps as mouse/unspecified pointer events.
      // Preserve the mobile one-tap tooltip / second-tap drill-down behavior
      // based on coarse/narrow input rather than pointerType alone.
      if (isTouchLikeEvent(ev)) {
        handleTap(ev, index);
        return;
      }
      drillDown(rows[index]);
    });
  }

  async loadSummary() {
    if (!this._hass || this._loading) return;
    this._loading = true;
    const hadChart = Boolean(this._chartRange);
    try {
      this._summary = await this._hass.callWS({ type: "energy_cost_tracker/summary" });
      if (!this.deviceItems().some(d=>d.id===this._deviceId)) this._deviceId=this.deviceItems()[0]?.id || null;
      this.updateLivePricesFromHass();
      if ((this._tab === "solar" && !this.showPv()) || (this._tab === "battery" && !this.showBattery())) {
        this._tab = "overview";
      }
      if (!this.showPv() && this._filters.activity === "pv") this._filters.activity = "";
      if (!this.showBattery() && ["battery_charge", "battery_discharge"].includes(this._filters.activity)) this._filters.activity = "";
      if (!this.showBattery() && this._filters.quality === "unknown_battery_basis") this._filters.quality = "";
      if (!hadChart) {
        try {
          const stored = JSON.parse(localStorage.getItem("energy_cost_tracker_chart_series") || "null");
          if (stored && typeof stored === "object") this._chartSeries = { ...this._chartSeries, ...stored };
          const storedTheme = localStorage.getItem("energy_cost_tracker_chart_theme");
          if (this.chartThemeOptions().some(([key]) => key === storedTheme)) this._chartTheme = storedTheme;
        } catch (_) {}
      }
    } catch (err) { this._error = String(err); }
    this._loading = false;
    this.render();
    if (!this._summary) return;
    if (!hadChart) await this.resetChart();
    else {
      const range = this.chartViewRange(this._chartView, this._chartAnchor);
      await this.loadChart(range.start, range.end, range.granularity);
    }
    if (this._invoice) await this.loadInvoice(this._invoiceView, this._invoice.anchor);
  }

  async loadHistory() {
    if (!this._hass) return;
    const start = this.shadowRoot.querySelector("#start")?.value || "";
    const endDate = this.shadowRoot.querySelector("#end")?.value || "";
    const quality = this.shadowRoot.querySelector("#quality")?.value || "";
    const activity = this.shadowRoot.querySelector("#activity")?.value || "";
    this._filters = { start, end: endDate, quality, activity };
    let end;
    if (endDate) {
      const d = new Date(`${endDate}T23:59:59`);
      end = d.toISOString();
    }
    const startIso = start ? new Date(`${start}T00:00:00`).toISOString() : undefined;
    this._history = await this._hass.callWS({
      type: "energy_cost_tracker/ledger",
      start: startIso,
      end,
      quality: quality || undefined,
      activity: activity || undefined,
      limit: 500,
      offset: 0
    });
    this.render();
  }

  card(title, value, sub = "") {
    return `<div class="card"><div class="label">${title}</div><div class="value">${value}</div>${sub ? `<div class="sub">${sub}</div>` : ""}</div>`;
  }

  period(name) { return this._summary?.periods?.[name] || {}; }

  availableTabs() {
    return [
      ["overview", this.tr("Overzicht", "Overview"), true],
      ["costs", this.tr("Kosten", "Costs"), true],
      ["solar", this.tr("Zonnepanelen", "Solar"), this.showPv()],
      ["battery", this.tr("Batterij", "Battery"), this.showBattery()],
      ["devices", this.tr("Apparaten", "Devices"), true],
      ["history", this.tr("Historie", "History"), true],
      ["settings", this.tr("Instellingen", "Settings"), this.isAdmin()]
    ].filter(([, , available]) => available);
  }

  renderOverview() {
    const t = this.period("today"), bm = this.period("billing_month");
    const cf = this._summary?.battery_cashflow;
    const kpis = [
      {
        label: this.tr("Kosten vandaag", "Cost today"),
        value: this.periodMoney(t, "net_cost", "known_net_cost", "incomplete_cost_intervals"),
        sub: `${this.num(t.grid_import_kwh)} kWh ${this.tr("afname", "import")} · ${this.num(t.grid_export_kwh)} kWh ${this.tr("terug", "export")}`
      },
      {
        label: this.tr("Huidige factuurmaand", "Current billing month"),
        value: this.periodMoney(bm, "net_cost", "known_net_cost", "incomplete_cost_intervals"),
        sub: `${this.date(bm.period_start)} – ${this.date(bm.period_end)}`
      },
      this.showPv() ? {
        label: this.tr("PV-waarde vandaag", "Solar value today"),
        value: this.periodMoney(t, "pv_value", "known_pv_value", "incomplete_pv_intervals"),
        sub: `${this.num(t.pv_production_kwh)} kWh ${this.tr("productie", "production")}`
      } : null,
      this.showBattery() ? {
        label: cf ? this.tr("Batterijrendement vandaag (AC)", "Battery net return today (AC)") : this.tr("Batterijwinst vandaag", "Battery profit today"),
        value: cf ? this.cashflowMoney(cf.today,"net_return") : this.periodMoney(t, "battery_profit", "known_battery_profit", "incomplete_battery_intervals"),
        sub: cf ? `${this.acEnergy(cf.today,"charge_kwh")} ${this.tr("geladen", "charged")} · ${this.acEnergy(cf.today,"discharge_kwh")} ${this.tr("ontladen", "discharged")}` : `${this.num(t.battery_charge_kwh)} kWh ${this.tr("geladen", "charged")} · ${this.num(t.battery_discharge_kwh)} kWh ${this.tr("ontladen", "discharged")}`
      } : null
    ];
    return `
      ${this.renderFinanceChart()}
      ${this.kpiStrip(kpis)}
      <div class="section liveStrip"><span>${this.tr("Net", "Grid")} <b>${this.num(this._summary?.live?.grid_power, 0)} W</b></span>${this.hasPvPower() ? `<span>PV <b>${this.num(this._summary?.live?.pv_power, 0)} W</b></span>` : ""}${this.hasBatteryPower() ? `<span>${this.tr("Batterij", "Battery")} <b>${this.num(this._summary?.live?.battery_power, 0)} W</b></span>` : ""}</div>`;
  }

  renderLegacyCostsOverview() {
    const rows = ["hour","today","week","month","year","billing_month","billing_year","total"];
    const labels = {
      hour:this.tr("Dit uur", "This hour"),
      today:this.tr("Vandaag", "Today"),
      week:this.tr("Deze week", "This week"),
      month:this.tr("Deze maand", "This month"),
      year:this.tr("Dit jaar", "This year"),
      billing_month:this.tr("Factuurmaand", "Billing month"),
      billing_year:this.tr("Factuurjaar", "Billing year"),
      total:this.tr("Alles", "All time")
    };
    return `<details class="section periodOverview"><summary>${this.tr("Periodeoverzicht", "Period overview")}</summary><div class="tableWrap"><table><thead><tr><th>${this.tr("Periode", "Period")}</th><th>${this.tr("Afname", "Import")}</th><th>${this.tr("Terugleveropbrengst", "Export revenue")}</th><th>${this.tr("Vast", "Fixed")}</th><th>${this.tr("Netto", "Net")}</th><th>${this.tr("Kwaliteit", "Quality")}</th></tr></thead><tbody>${rows.map(k => { const p=this.period(k); const missing=Number(p.incomplete_cost_intervals || 0); return `<tr><td>${labels[k]}</td><td>${this.periodMoney(p,"import_cost","known_import_cost","incomplete_import_intervals")}</td><td>${this.periodMoney(p,"export_revenue","known_export_revenue","incomplete_export_intervals")}</td><td>${this.money(p.fixed_cost)}</td><td><b>${this.periodMoney(p,"net_cost","known_net_cost","incomplete_cost_intervals")}</b></td><td>${missing ? `${missing} ${this.tr("zonder prijs", "without price")}` : `${p.non_exact_intervals || 0} ${this.tr("niet exact", "not exact")}`}</td></tr>`; }).join("")}</tbody></table></div></details>`;
  }

  renderInvoiceMain() {
    if (this._invoiceLoading && !this._invoice) return `<div class="section invoiceSection"><div class="invoiceLoading">${this.tr("Factuurgegevens laden…", "Loading invoice data…")}</div></div>`;
    if (this._invoiceError) return `<div class="section invoiceSection"><div class="invoiceLoading">${this._invoiceError}</div></div>`;
    const invoice = this._invoice;
    if (!invoice) return `<div class="section invoiceSection"><div class="invoiceLoading">${this.tr("Factuurgegevens laden…", "Loading invoice data…")}</div></div>`;
    const p = invoice.period || {};
    const fixed = p.fixed_breakdown || {};
    const incomplete = Number(p.incomplete_cost_intervals || 0);
    const nonExact = Number(p.non_exact_intervals || 0);
    const noData = Number(p.intervals || 0) === 0;
    const currentBadge = invoice.is_current ? `<span class="invoiceBadge">${this.tr("Lopend", "Current")}</span>` : "";
    const quality = incomplete
      ? `<div class="invoiceWarning">⚠ ${incomplete} ${this.tr(incomplete === 1 ? "interval mist prijsinformatie; bedragen met * zijn bekende subtotalen." : "intervallen missen prijsinformatie; bedragen met * zijn bekende subtotalen.", incomplete === 1 ? "interval is missing price information; amounts marked * are known subtotals." : "intervals are missing price information; amounts marked * are known subtotals.")}</div>`
      : (nonExact ? `<div class="invoiceMeta">${nonExact} ${this.tr("niet-exacte intervallen", "non-exact intervals")}</div>` : "");
    return `<div class="section invoiceSection">
      <div class="invoiceHead"><div><h2>${this._invoiceView === "month" ? this.tr("Factuurmaand", "Billing month") : this.tr("Factuurjaar", "Billing year")}</h2><div class="sub">${this.invoiceRangeLabel(invoice.period_start, invoice.period_end)} ${currentBadge}</div></div><div class="invoiceControls"><button id="invoicePrev" title="${this.tr("Vorige periode", "Previous period")}">‹</button><button id="invoiceNow">${this.tr("Nu", "Now")}</button><button id="invoiceNext" title="${this.tr("Volgende periode", "Next period")}" ${invoice.is_current ? "disabled" : ""}>›</button></div></div>
      ${this.invoiceViewSelector()}
      ${noData ? `<div class="invoiceNoData">${this.tr("Geen Energy Cost Tracker-data beschikbaar voor deze factuurperiode.", "No Energy Cost Tracker data is available for this billing period.")}</div>` : `<div class="invoiceBreakdown">
        <div class="invoiceGroupTitle">${this.tr("Energie", "Energy")}</div>
        <div class="invoiceLine"><div><b>${this.tr("Netafname", "Grid import")}</b><span>${this.num(p.grid_import_kwh, 2)} kWh</span></div><strong>${this.periodMoney(p,"import_cost","known_import_cost","incomplete_import_intervals")}</strong></div>
        <div class="invoiceLine"><div><b>${this.tr("Teruglevering", "Grid export")}</b><span>${this.num(p.grid_export_kwh, 2)} kWh</span></div><strong>${this.periodMoneyScaled(p,"export_revenue","known_export_revenue","incomplete_export_intervals",-1)}</strong></div>
        <div class="invoiceGroupTitle">${this.tr("Vaste kosten en aftrekposten", "Fixed costs and deductions")}</div>
        <div class="invoiceLine"><span>${this.tr("Vaste kosten per dag", "Daily fixed costs")}</span><strong>${this.money(fixed.daily || 0)}</strong></div>
        <div class="invoiceLine"><span>${this.tr("Vaste kosten per maand", "Monthly fixed costs")}</span><strong>${this.money(fixed.monthly || 0)}</strong></div>
        <div class="invoiceLine"><span>${this.tr("Vaste kosten per jaar", "Annual fixed costs")}</span><strong>${this.money(fixed.annual || 0)}</strong></div>
        <div class="invoiceLine"><span>${this.tr("Jaarlijkse aftrek", "Annual deduction")}</span><strong>${this.money(-Number(fixed.annual_rebate || 0))}</strong></div>
        <div class="invoiceLine invoiceSubtotal"><span>${this.tr("Totaal vaste kosten", "Total fixed costs")}</span><strong>${this.money(p.fixed_cost)}</strong></div>
        <div class="invoiceLine invoiceTotal"><span>${this.tr("Totaal factuurperiode", "Total billing period")}</span><strong>${this.periodMoney(p,"net_cost","known_net_cost","incomplete_cost_intervals")}</strong></div>
      </div>${quality}` }
    </div>`;
  }

  renderInvoiceYearMonths() {
    if (this._invoiceView !== "year" || !this._invoice?.months?.length) return "";
    const rows = this._invoice.months;
    return `<div class="section invoiceMonths"><h2>${this.tr("Factuurmaanden", "Billing months")}</h2><div class="tableWrap"><table><thead><tr><th>${this.tr("Periode", "Period")}</th><th>${this.tr("Netafname", "Import")}</th><th>${this.tr("Teruglevering", "Export")}</th><th>${this.tr("Vast / aftrek", "Fixed / deductions")}</th><th>${this.tr("Totaal", "Total")}</th></tr></thead><tbody>${rows.map(r => { const empty = Number(r.intervals || 0) === 0; return `<tr class="invoiceMonthRow ${empty ? "empty" : ""}" data-invoice-month="${String(r.period_start).slice(0,10)}"><td><b>${this.invoiceRangeLabel(r.period_start,r.period_end)}</b></td>${empty ? `<td>—</td><td>—</td><td>—</td><td>—</td>` : `<td>${this.periodMoney(r,"import_cost","known_import_cost","incomplete_import_intervals")}<small>${this.num(r.grid_import_kwh,2)} kWh</small></td><td>${this.periodMoneyScaled(r,"export_revenue","known_export_revenue","incomplete_export_intervals",-1)}<small>${this.num(r.grid_export_kwh,2)} kWh</small></td><td>${this.money(r.fixed_cost)}</td><td><b>${this.periodMoney(r,"net_cost","known_net_cost","incomplete_cost_intervals")}</b></td>`}</tr>`; }).join("")}</tbody></table></div></div>`;
  }

  renderCosts() {
    return `${this.renderInvoiceMain()}${this.renderInvoiceYearMonths()}${this.renderLegacyCostsOverview()}`;
  }

  renderSolar() {
    const t=this.period("today"), m=this.period("month");
    const historicalNotice = !this.hasPv() && this.hasPvHistory()
      ? `<div class="assetHistoryNotice">${this.tr("Momenteel zijn geen zonnepanelen geconfigureerd. De onderstaande gegevens komen uit de bewaarde historie.", "No solar system is currently configured. The data below comes from retained history.")}</div>`
      : "";
    const liveSub = this.hasPvPower() ? `${this.tr("Nu", "Now")} ${this.num(this._summary?.live?.pv_power,0)} W` : "";
    const kpis = [
      { label:this.tr("Productie vandaag","Production today"), value:`${this.num(t.pv_production_kwh)} kWh`, sub:liveSub },
      { label:this.tr("Zelfconsumptie","Self-consumption"), value:this.percent(this.solarSelfConsumption(t)) },
      { label:this.tr("PV-waarde vandaag","Solar value today"), value:this.periodMoney(t,"pv_value","known_pv_value","incomplete_pv_intervals") },
      { label:this.tr("PV-waarde maand","Solar value this month"), value:this.periodMoney(m,"pv_value","known_pv_value","incomplete_pv_intervals") }
    ];
    return `${historicalNotice}${this.renderAssetChart("solar")}${this.kpiStrip(kpis)}${this.renderInvestmentProgress("solar")}`;
  }

  deviceEnergy(row,field) {
    return row?.[field] == null ? "—" : `${this.num(row[field],3)} kWh${!(field==="energy_kwh"?row.energy_complete:row.sources_complete)?" *":""}`;
  }

  deviceMoney(row,field) {
    if (row?.[field] == null) return "—";
    const source=field.replace("_cost","");
    const complete=field==="cost" ? row.cost_complete :
      row.sources_complete && Number(row[source+"_priced_kwh"])>=Number(row[source+"_kwh"])-1e-8;
    return this.money(row[field])+(complete?"":" *");
  }

  renderDevices() {
    const devices=this.deviceItems();
    const d=devices.find(item=>item.id===this._deviceId);
    if (!d) return `<div class="section"><h2>${this.tr("Apparaten","Devices")}</h2><p>${this.tr("Nog geen apparaten geconfigureerd.","No devices configured yet.")}</p>${this.isAdmin()?`<button id="deviceSettings">${this.tr("Apparaat toevoegen","Add device")}</button>`:""}</div>`;
    const today=d.periods?.today || {},month=d.periods?.month || {};
    const range=this.displayChart("device")?.total || {};
    const status=d.enabled? d.caught_up?this.tr("Bijgewerkt t/m","Processed through"):this.tr("Historie wordt opgebouwd t/m","Catching up through"):this.tr("Gepauzeerd t/m","Paused through");
    const error=this._summary?.devices?.error;
    const sourceRows=[
      ["grid",this.tr("Net","Grid"),"deviceGrid"],["solar",this.tr("Zon","Solar"),"deviceSolar"],
      ["battery",this.tr("Batterij","Battery"),"deviceBattery"],["unknown",this.tr("Onbekend","Unknown"),"deviceUnknown"]
    ];
    const table=sourceRows.map(([key,label,cls])=>`<tr><td><i class="deviceSwatch ${cls}"></i>${label}</td><td>${this.deviceEnergy(range,key+"_kwh")}</td><td>${key==="unknown"?"—":this.price(range[key+"_average_price"])+(range[key+"_average_price"]!=null&&(!range.sources_complete || Number(range[key+"_priced_kwh"])<Number(range[key+"_kwh"])-1e-8)?" *":"")}</td><td>${key==="unknown"?"—":this.deviceMoney(range,key+"_cost")}</td></tr>`).join("");
    const rank=[...devices].sort((a,b)=>{
      const x=a.periods?.month,y=b.periods?.month;
      const full=z=>Boolean(z.periods?.month?.cost_complete&&z.caught_up);
      return Number(full(b))-Number(full(a)) || (y?.cost ?? -Infinity)-(x?.cost ?? -Infinity);
    }).map(item=>`<tr><td><button data-select-device="${this.escDevice(item.id)}">${this.escDevice(item.name)}</button></td><td>${this.deviceEnergy(item.periods?.month,"energy_kwh")}</td><td>${this.deviceMoney(item.periods?.month,"cost")}${!item.caught_up?" · "+this.tr("achterstand","pending"):""}</td></tr>`).join("");
    return `<div class="section devicePicker"><label>${this.tr("Apparaat","Device")} <select id="deviceSelect">${devices.map(item=>`<option value="${this.escDevice(item.id)}" ${item.id===d.id?"selected":""}>${this.escDevice(item.name)}${item.enabled?"":" · "+this.tr("gepauzeerd","paused")}</option>`).join("")}</select></label>${this.isAdmin()?`<button id="deviceSettings">${this.tr("Beheren","Manage")}</button>`:""}${d.power_w!=null?`<span>${this.tr("Nu","Now")} <b>${this.num(d.power_w,0)} W</b></span>`:""}</div>
      ${this.renderAssetChart("device")}
      <div class="section acCoverage"><span>${this.escDevice(d.start_date)} · ${status} ${this.dateTime(new Date(d.cursor*1000).toISOString())}</span>${error?`<span>⚠ ${this.escDevice(error)}</span>`:""}<span>${this.tr("Geschatte proportionele toerekening. * = onvolledig bekend subtotaal; gemiddeld tarief geldt alleen voor gewaardeerde energie.","Estimated proportional allocation. * = incomplete known subtotal; average price is for priced energy only.")}</span></div>
      ${this.kpiStrip([
        {label:this.tr("Verbruik in periode","Period consumption"),value:this.deviceEnergy(range,"energy_kwh")},
        {label:this.tr("Kosten in periode","Period cost"),value:this.deviceMoney(range,"cost")},
        {label:this.tr("Gem. verbruiksprijs","Avg. consumption price"),value:this.price(range.average_price)+(range.average_price!=null&&!range.cost_complete?" *":"")},
        {label:this.tr("Gewaardeerde energie","Priced energy"),value:range.energy_kwh>0?this.percent((range.priced_kwh || 0)/range.energy_kwh*100):"—"}
      ])}
      ${this.kpiStrip([
        {label:this.tr("Kosten vandaag","Cost today"),value:this.deviceMoney(today,"cost")},
        {label:this.tr("Kosten deze maand","Cost this month"),value:this.deviceMoney(month,"cost")}
      ])}
      <div class="section"><h2>${this.tr("Energiebronnen in periode","Energy sources in period")}</h2><div class="tableWrap"><table><thead><tr><th>${this.tr("Bron","Source")}</th><th>kWh</th><th>${this.tr("Gem. prijs","Avg. price")}</th><th>${this.tr("Kosten","Cost")}</th></tr></thead><tbody>${table}</tbody></table></div></div>
      <details class="section"><summary>${this.tr("Apparaatkosten deze maand","Device costs this month")}</summary><div class="tableWrap"><table><thead><tr><th>${this.tr("Apparaat","Device")}</th><th>${this.tr("Verbruik","Consumption")}</th><th>${this.tr("Kosten","Cost")}</th></tr></thead><tbody>${rank}</tbody></table></div></details>`;
  }

  renderBattery() {
    const t=this.period("today"), m=this.period("month"), inv=this._summary?.battery_inventory || {};
    const historicalNotice = !this.hasBattery() && this.hasBatteryHistory()
      ? `<div class="assetHistoryNotice">${this.tr("Momenteel is geen batterij geconfigureerd. De onderstaande gegevens komen uit de bewaarde historie.", "No battery is currently configured. The data below comes from retained history.")}</div>`
      : "";
    const liveSub = this.hasBatteryPower() ? `${this.tr("Nu", "Now")} ${this.num(this._summary?.live?.battery_power,0)} W` : "";
    const kpis = [
      { label:this.tr("Geladen vandaag","Charged today"), value:`${this.num(t.battery_charge_kwh)} kWh`, sub:liveSub },
      { label:this.tr("Ontladen vandaag","Discharged today"), value:`${this.num(t.battery_discharge_kwh)} kWh` },
      { label:this.tr("Winst vandaag","Profit today"), value:this.periodMoney(t,"battery_profit","known_battery_profit","incomplete_battery_intervals") },
      { label:this.tr("Winst maand","Profit this month"), value:this.periodMoney(m,"battery_profit","known_battery_profit","incomplete_battery_intervals") }
    ];
    const inventory = this.hasBattery() ? `<div class="section assetDetailLine"><span>${this.tr("Batterijvoorraad", "Battery inventory")}</span><b>${this.num(inv.energy_kwh)} kWh</b><span>${this.tr("cost basis", "cost basis")} ${this.money(inv.cost_basis)}</span>${inv.average_price == null ? "" : `<span>${this.tr("gem. opgeslagen", "avg. stored")} ${this.price(inv.average_price)}</span>`}<span>${inv.basis_known ? this.tr("basis bekend", "basis known") : this.tr("basis onvolledig", "basis incomplete")}</span></div>` : "";
    const cf = this._summary?.battery_cashflow;
    if (!cf) return `${historicalNotice}${this.renderAssetChart("battery")}${this.kpiStrip(kpis)}${inventory}${this.renderInvestmentProgress("battery")}`;
    const ac = cf.today || {};
    const through = this.dateTime(new Date(Number(cf.covered_until)*1000).toISOString());
    const coverage = `<div class="section acCoverage"><span>${this.tr("AC vanaf", "AC from")} ${String(cf.profile.start_date).replace(/[^0-9-]/g,"")} · ${this.tr("Verwerkt t/m", "Processed through")} ${through}</span>
      ${cf.error ? `<span>⚠ ${this.tr("AC-berekening gepauzeerd", "AC calculation paused")}: ${String(cf.error).replace(/[^a-zA-Z0-9_]/g,"")}</span>` : ""}
      ${!cf.caught_up ? `<span>⚠ ${this.tr("Historie wordt opgebouwd", "Catching up history")}</span>` : ""}
      ${Number(cf.flow_backfill_pending || 0) ? `<span>${this.num(cf.flow_backfill_pending,0)} ${this.tr("kwartieren wachten op uitsplitsing", "quarters awaiting flow attribution")}</span>` : ""}
      ${!cf.total?.flows_complete ? `<span>${this.tr("Uitsplitsing kan onvolledig zijn; AC-kosten en opbrengsten blijven behouden.", "Flow attribution may be incomplete; AC costs and output values are retained.")}</span>` : ""}
    </div>`;
    const internal = `<details class="section"><summary>${this.tr("Interne batterijboekhouding", "Internal battery accounting")}</summary><div class="hint">${this.tr("Interne energietellers en gewogen kostenbasis; niet gebruikt voor AC-rendement.", "Internal energy counters and weighted cost basis; not used for AC net return.")}</div>${inventory}${this.kpiStrip(kpis)}</details>`;
    return `${historicalNotice}${this.renderAssetChart("battery")}${coverage}
      ${this.kpiStrip([
        {label:this.tr("Geladen vandaag (AC)","Charged today (AC)"),value:this.acEnergy(ac,"charge_kwh"),sub:liveSub},
        {label:this.tr("Ontladen vandaag (AC)","Discharged today (AC)"),value:this.acEnergy(ac,"discharge_kwh")},
        {label:this.tr("Netto vandaag","Net return today"),value:this.cashflowMoney(ac,"net_return")},
        {label:this.tr("Netto deze maand","Net return this month"),value:this.cashflowMoney(cf.month,"net_return")}
      ])}
      ${this.kpiStrip([
        {label:this.tr("Laadkosten vandaag incl. standby","Charge cost today incl. standby"),value:this.cashflowMoney(ac,"charge_cost")},
        {label:this.tr("Ontlaadwaarde vandaag","Discharge value today"),value:this.cashflowMoney(ac,"discharge_value")}
      ])}
      ${this.renderInvestmentProgress("battery")}${this.renderBatteryCashflow()}${internal}`;

  }

  renderHistory() {
    const rows=this._history?.rows || [];
    const f=this._filters || {};
    const selected=(value,current)=>value===current?" selected":"";
    const activityOptions = [
      `<option value="">${this.tr("Alle activiteiten", "All activities")}</option>`,
      `<option value="grid_import"${selected("grid_import",f.activity)}>${this.tr("Netafname", "Grid import")}</option>`,
      `<option value="grid_export"${selected("grid_export",f.activity)}>${this.tr("Teruglevering", "Grid export")}</option>`,
      this.showPv() ? `<option value="pv"${selected("pv",f.activity)}>${this.tr("PV-productie", "Solar production")}</option>` : "",
      this.showBattery() ? `<option value="battery_charge"${selected("battery_charge",f.activity)}>${this.tr("Batterij laden", "Battery charging")}</option>` : "",
      this.showBattery() ? `<option value="battery_discharge"${selected("battery_discharge",f.activity)}>${this.tr("Batterij ontladen", "Battery discharging")}</option>` : "",
      `<option value="issues"${selected("issues",f.activity)}>${this.tr("Alleen afwijkingen", "Issues only")}</option>`
    ].join("");
    const tariffHeaders = `<th>${this.tr("Importprijs", "Import price")}</th><th>${this.tr("Exportprijs", "Export price")}</th>`;
    const optionalHeaders = `${this.showPv() ? "<th>PV kWh</th>" : ""}${this.showBattery() ? `<th>${this.tr("Batt. +", "Batt. +")}</th><th>${this.tr("Batt. -", "Batt. -")}</th>` : ""}`;
    const optionalFinancialHeaders = `${this.showPv() ? `<th>${this.tr("PV-waarde", "Solar value")}</th>` : ""}${this.showBattery() ? `<th>${this.tr("Interne batt. winst", "Internal batt. profit")}</th>` : ""}`;
    const body = rows.map(r=>`<tr><td>${this.dateTime(r.end_ts)}</td><td>${this.num(r.grid_import_kwh,3)}</td><td>${this.num(r.grid_export_kwh,3)}</td><td>${this.price(r.import_price)}</td><td>${this.price(r.export_price)}</td>${this.showPv() ? `<td>${this.num(r.pv_production_kwh,3)}</td>` : ""}${this.showBattery() ? `<td>${this.num(r.battery_charge_kwh,3)}</td><td>${this.num(r.battery_discharge_kwh,3)}</td>` : ""}<td>${this.money(r.net_cost)}</td>${this.showPv() ? `<td>${this.money(r.pv_value)}</td>` : ""}${this.showBattery() ? `<td>${this.money(r.battery_profit)}</td>` : ""}<td><span class="quality ${r.quality}">${this.qualityLabel(r.quality)}</span></td></tr>`).join("");
    const qualityOptions = ["exact","reconstructed","estimated","missing_price", ...(this.showBattery() ? ["unknown_battery_basis"] : [])]
      .map(value => `<option value="${value}"${selected(value,f.quality)}>${this.qualityLabel(value)}</option>`).join("");
    return `<div class="section"><h2>${this.tr("Historie zoeken", "Search history")}</h2><div class="filters"><label>${this.tr("Vanaf", "From")}<input id="start" type="date" value="${f.start || ""}"></label><label>${this.tr("Tot en met", "Through")}<input id="end" type="date" value="${f.end || ""}"></label><label>${this.tr("Activiteit", "Activity")}<select id="activity">${activityOptions}</select></label><label>${this.tr("Kwaliteit", "Quality")}<select id="quality"><option value="">${this.tr("Alle", "All")}</option>${qualityOptions}</select></label><button id="search">${this.tr("Zoeken", "Search")}</button></div>${this._history?`<div class="sub">${this._history.total} ${this.tr("intervallen gevonden", "intervals found")}</div>`:""}<div class="tableWrap"><table><thead><tr><th>${this.tr("Tijd", "Time")}</th><th>${this.tr("Afname kWh", "Import kWh")}</th><th>${this.tr("Terug kWh", "Export kWh")}</th>${tariffHeaders}${optionalHeaders}<th>${this.tr("Kosten", "Cost")}</th>${optionalFinancialHeaders}<th>${this.tr("Kwaliteit", "Quality")}</th></tr></thead><tbody>${body}</tbody></table></div></div>`;
  }

  date(value) { if(!value) return "—"; return new Date(value).toLocaleDateString(this.locale(), this.dateTimeOptions()); }
  dateTime(value) { if(!value) return "—"; return new Date(value).toLocaleString(this.locale(), this.dateTimeOptions({ timeZoneName: "short" })); }

  render() {
    if (!this.shadowRoot) return;
    if (!this.availableTabs().some(([key]) => key === this._tab)) this._tab = "overview";
    const content = !this._summary ? `<div class="loading">${this._error || this.tr("Laden…", "Loading…")}</div>` : ({overview:()=>this.renderOverview(),costs:()=>this.renderCosts(),solar:()=>this.renderSolar(),battery:()=>this.renderBattery(),devices:()=>this.renderDevices(),history:()=>this.renderHistory(),settings:()=>this.renderSettings()}[this._tab]());
    this.shadowRoot.innerHTML = `<style>
      :host{display:block;box-sizing:border-box;background:var(--primary-background-color);color:var(--primary-text-color);min-height:100vh;font-family:var(--paper-font-body1_-_font-family,system-ui)}*{box-sizing:border-box}.page{max-width:1500px;margin:auto;padding:20px}.head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:16px}.head h1{font-size:26px;margin:0}.refresh{border:0;background:var(--primary-color);color:var(--text-primary-color,#fff);padding:10px 14px;border-radius:10px;cursor:pointer}.tabs{display:flex;gap:6px;overflow:auto;margin-bottom:18px}.tab{border:0;border-radius:999px;padding:9px 14px;background:var(--card-background-color);color:var(--primary-text-color);cursor:pointer;white-space:nowrap}.tab.active{background:var(--primary-color);color:#fff}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px}.card,.section{background:var(--card-background-color);border-radius:14px;padding:16px;box-shadow:var(--ha-card-box-shadow,0 2px 6px rgba(0,0,0,.12))}.label{font-size:13px;color:var(--secondary-text-color)}.value{font-size:28px;font-weight:700;margin:6px 0}.sub,.hint{font-size:12px;color:var(--secondary-text-color)}.section{margin-top:14px}.section h2{margin:0 0 14px}.live{display:flex;flex-wrap:wrap;gap:18px}.tableWrap{overflow:auto}table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:10px;border-bottom:1px solid var(--divider-color);white-space:nowrap}th{color:var(--secondary-text-color);font-weight:600}.filters{display:flex;gap:10px;flex-wrap:wrap;align-items:end;margin-bottom:12px}.filters label{display:grid;gap:4px;font-size:12px;color:var(--secondary-text-color)}input,select,button{font:inherit;padding:9px;border-radius:8px;border:1px solid var(--divider-color);background:var(--card-background-color);color:var(--primary-text-color)}.filters button{background:var(--primary-color);color:#fff;border:0}.quality{padding:3px 7px;border-radius:8px;background:var(--secondary-background-color)}.quality.exact{font-weight:600}.loading{padding:40px;text-align:center}.overviewGrid{margin-top:14px}.kpiStrip{display:grid;gap:0;padding:0;overflow:hidden}.kpiStrip.kpiCount1{grid-template-columns:1fr}.kpiStrip.kpiCount2{grid-template-columns:repeat(2,minmax(0,1fr))}.kpiStrip.kpiCount3{grid-template-columns:repeat(3,minmax(0,1fr))}.kpiStrip.kpiCount4{grid-template-columns:repeat(4,minmax(0,1fr))}.kpiItem{display:grid;align-content:center;gap:4px;min-height:92px;padding:14px 16px;border-left:1px solid var(--divider-color)}.kpiItem:first-child{border-left:0}.kpiItem span{font-size:12px;color:var(--secondary-text-color)}.kpiItem b{font-size:21px;line-height:1.15}.kpiItem small{font-size:11px;color:var(--secondary-text-color);line-height:1.25}.liveStrip{display:flex;gap:22px;align-items:center;flex-wrap:wrap;padding:11px 16px;font-size:12px;color:var(--secondary-text-color)}.liveStrip b{margin-left:5px;color:var(--primary-text-color)}.assetDetailLine{display:flex;gap:16px;align-items:center;flex-wrap:wrap;padding:11px 16px;font-size:12px;color:var(--secondary-text-color)}.assetDetailLine b{font-size:14px;color:var(--primary-text-color)}.assetHistoryNotice{margin:0 0 12px;padding:10px 12px;border-radius:10px;background:var(--secondary-background-color);color:var(--secondary-text-color);font-size:12px}.accountingAlert{display:grid;gap:5px;margin:0 0 14px;padding:11px 13px;border-radius:10px;font-size:12px}.accountingAlert.warning{background:color-mix(in srgb,var(--warning-color,#f9a825) 14%,transparent)}.accountingAlert.error{background:color-mix(in srgb,var(--error-color,#db4437) 14%,transparent)}.accountingAlert b{font-size:13px}.accountingAlert code{overflow-wrap:anywhere;white-space:normal}.chartSection{padding:16px 16px 12px}.chartHead{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap}.chartHead h2{margin:0 0 3px}.chartControls{display:flex;gap:6px;flex-wrap:wrap}.chartControls button{min-width:38px;border:0;background:var(--secondary-background-color);cursor:pointer}.chartControls button:disabled{opacity:.35;cursor:default}.chartControls #chartNow{padding-inline:12px}.chartToolbar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-top:12px}.chartViewSelector{display:flex;padding:3px;background:var(--secondary-background-color);border-radius:10px;overflow:auto}.chartViewSelector button{border:0;background:transparent;padding:7px 11px;white-space:nowrap;cursor:pointer}.chartViewSelector button.active{background:var(--primary-color);color:#fff}.chartPeriodMetrics{display:grid;grid-template-columns:repeat(2,minmax(130px,1fr));gap:6px;min-width:min(100%,330px)}.chartPeriodMetrics>div{display:grid;gap:2px;padding:6px 9px;border-radius:9px;background:var(--secondary-background-color)}.chartPeriodMetrics span,.chartPeriodMetrics small{font-size:11px;color:var(--secondary-text-color)}.chartPeriodMetrics b{font-size:13px;color:var(--primary-text-color)}.chartPeriodMetrics>small{grid-column:1/-1;text-align:right;padding-right:2px}.priceNow{display:flex;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--secondary-text-color)}.priceNow span{padding:6px 9px;border-radius:9px;background:var(--secondary-background-color)}.priceNow b{color:var(--primary-text-color)}.chartToolbarRight{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.assetNow{display:flex;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--secondary-text-color)}.assetNow span{padding:6px 9px;border-radius:9px;background:var(--secondary-background-color)}.assetNow b{color:var(--primary-text-color)}.chartSeriesSelector{display:flex;gap:7px;overflow:auto;padding:10px 0 3px;scrollbar-width:thin}.seriesToggle{display:flex;align-items:center;gap:6px;border:1px solid var(--divider-color);background:var(--card-background-color);padding:6px 9px;white-space:nowrap;cursor:pointer;font-size:12px}.seriesToggle.off{opacity:.42}.seriesToggle i{display:inline-block;width:12px;height:12px;border-radius:3px}.seriesToggle.cost i{background:var(--ect-cost)}.seriesToggle.pv i{background:var(--ect-pv)}.seriesToggle.battery i{background:var(--ect-battery)}.seriesToggle.importPrice i{height:3px;border-radius:3px;background:var(--ect-import)}.seriesToggle.exportPrice i{height:3px;border-radius:3px;background:var(--ect-export)}.seriesToggle.solarProduction i{background:var(--ect-solar-production)}.seriesToggle.solarDirect i{background:var(--ect-solar-direct)}.seriesToggle.solarExport i{background:var(--ect-solar-export)}.seriesToggle.solarBattery i{background:var(--ect-solar-battery)}.seriesToggle.solarValue i{background:var(--ect-solar-value)}.seriesToggle.solarExportPrice i{background:var(--ect-export)}.seriesToggle.batteryCharge i{background:var(--ect-battery-charge)}.seriesToggle.batteryDischarge i{background:var(--ect-battery-discharge)}.seriesToggle.batteryChargeCost i{background:var(--ect-battery-charge-cost)}.seriesToggle.batteryDischargeValue i{background:var(--ect-battery-discharge-value)}.seriesToggle.batteryProfitValue i{background:var(--ect-battery-profit)}.seriesToggle.lineToggle i{height:3px;border-radius:3px}.chartBox{position:relative;width:100%;height:390px;margin-top:4px;overflow-x:auto;overflow-y:hidden;-webkit-overflow-scrolling:touch;overscroll-behavior-x:contain;touch-action:pan-x pan-y;scrollbar-width:thin}.chartBox svg{display:block;touch-action:pan-x pan-y;cursor:crosshair;flex:none;user-select:none;-webkit-user-select:none}.chartGrid{stroke:var(--divider-color);stroke-width:1;vector-effect:non-scaling-stroke}.chartZero{stroke:var(--secondary-text-color);stroke-width:1.2;opacity:.7;vector-effect:non-scaling-stroke}.chartBar{vector-effect:non-scaling-stroke;opacity:.74;stroke:rgba(255,255,255,.20);stroke-width:1}.costBar{fill:var(--ect-cost)}.pvBar{fill:var(--ect-pv)}.batteryBar{fill:var(--ect-battery)}.priceLine{fill:none;stroke-width:2.2;vector-effect:non-scaling-stroke;stroke-linejoin:round;stroke-linecap:round}.importPriceLine{stroke:var(--ect-import)}.exportPriceLine{stroke:var(--ect-export);stroke-dasharray:6 4}.solarProductionBar{fill:var(--ect-solar-production)}.solarDirectBar{fill:var(--ect-solar-direct)}.solarExportBar{fill:var(--ect-solar-export)}.solarBatteryBar{fill:var(--ect-solar-battery)}.batteryChargeBar{fill:var(--ect-battery-charge)}.batteryDischargeBar{fill:var(--ect-battery-discharge)}.solarValueLine{stroke:var(--ect-solar-value)}.solarExportPriceLine{stroke:var(--ect-export);stroke-dasharray:6 4}.batteryChargeCostLine{stroke:var(--ect-battery-charge-cost)}.batteryDischargeValueLine{stroke:var(--ect-battery-discharge-value)}.batteryProfitValueLine{stroke:var(--ect-battery-profit);stroke-dasharray:6 4}.chartYLabel,.chartXLabel,.chartPriceYLabel{fill:var(--secondary-text-color);font-size:12px}.chartAxisTitle{fill:var(--secondary-text-color);font-size:11px;font-weight:600}.chartCursor{stroke:var(--primary-text-color);stroke-width:1;opacity:.35;vector-effect:non-scaling-stroke}.chartTooltip{position:absolute;z-index:2;min-width:190px;padding:9px 10px;border-radius:9px;background:var(--card-background-color);box-shadow:0 3px 14px rgba(0,0,0,.35);font-size:12px;pointer-events:none;line-height:1.5;border:1px solid var(--divider-color)}.chartTooltip span{color:var(--warning-color,#f9a825)}.chartEmpty{height:220px;display:grid;place-items:center;color:var(--secondary-text-color)}.chartHint{margin:4px 0 0}.invoiceSection{max-width:920px}.invoiceHead{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}.invoiceHead h2{margin:0 0 4px}.invoiceBadge{display:inline-block;margin-left:7px;padding:2px 7px;border-radius:999px;background:var(--primary-color);color:#fff;font-size:11px;vertical-align:1px}.invoiceControls{display:flex;gap:6px}.invoiceControls button{min-width:40px;border:0;background:var(--secondary-background-color);cursor:pointer}.invoiceControls button:disabled{opacity:.35;cursor:default}.invoiceViewSelector{display:inline-flex;margin-top:14px;padding:3px;border-radius:10px;background:var(--secondary-background-color)}.invoiceViewSelector button{border:0;background:transparent;cursor:pointer}.invoiceViewSelector button.active{background:var(--primary-color);color:#fff}.invoiceBreakdown{margin-top:16px;border-top:1px solid var(--divider-color)}.invoiceGroupTitle{padding:18px 0 7px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--secondary-text-color)}.invoiceLine{display:flex;align-items:center;justify-content:space-between;gap:18px;padding:10px 0;border-bottom:1px solid var(--divider-color)}.invoiceLine>div{display:grid;gap:3px}.invoiceLine span,.invoiceLine>div span{font-size:12px;color:var(--secondary-text-color)}.invoiceLine strong{font-size:15px;text-align:right}.invoiceSubtotal{border-top:1px solid var(--divider-color);margin-top:2px}.invoiceTotal{padding:15px 0;border-top:2px solid var(--divider-color);border-bottom:0}.invoiceTotal span{font-size:15px;font-weight:700;color:var(--primary-text-color)}.invoiceTotal strong{font-size:22px}.invoiceWarning{margin-top:12px;padding:10px 12px;border-radius:9px;background:color-mix(in srgb,var(--warning-color,#f9a825) 14%,transparent);font-size:12px}.invoiceMeta{margin-top:10px;font-size:12px;color:var(--secondary-text-color)}.invoiceLoading{padding:36px;text-align:center;color:var(--secondary-text-color)}.invoiceNoData{margin-top:16px;padding:22px;border-radius:10px;background:var(--secondary-background-color);text-align:center;color:var(--secondary-text-color)}.invoiceMonths{max-width:1100px}.invoiceMonthRow{cursor:pointer}.invoiceMonthRow:hover{background:var(--secondary-background-color)}.invoiceMonthRow.empty{opacity:.55}.invoiceMonthRow small{display:block;margin-top:3px;color:var(--secondary-text-color)}.periodOverview summary{cursor:pointer;font-weight:600}.periodOverview[open] summary{margin-bottom:12px}.settingsSection{max-width:900px}.settingsGroup{margin-top:4px}.themeSettings{margin-top:24px;padding-top:20px;border-top:1px solid var(--divider-color)}.accessSettings{margin-top:4px}.accessUsers{display:grid;gap:7px;margin-top:12px}.accessUser{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 12px;border-radius:10px;background:var(--secondary-background-color)}.accessUser.inactive{opacity:.55}.accessUserMain{display:flex;align-items:center;gap:9px}.accessUserMain input{margin:0}.accessBadges{display:flex;gap:6px;flex-wrap:wrap}.accessBadge{font-size:11px;padding:3px 7px;border-radius:999px;background:var(--primary-color);color:#fff}.accessBadge.muted{background:var(--divider-color);color:var(--primary-text-color)}.settingsTitle{font-size:14px;font-weight:600;margin-bottom:10px}.themeGrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}.themeOption{display:grid;gap:10px;text-align:left;padding:12px;border:1px solid var(--divider-color);background:var(--secondary-background-color);cursor:pointer}.themeOption.active{border:2px solid var(--primary-color);padding:11px}.themeSwatches{display:grid;grid-template-columns:repeat(5,1fr);height:26px;border-radius:7px;overflow:hidden}.themeSwatches i{display:block}.investmentSettings{margin-top:24px;padding-top:20px;border-top:1px solid var(--divider-color)}.fixedCostSettings{margin-top:24px;padding-top:20px;border-top:1px solid var(--divider-color)}.batteryBasisSettings{margin-top:24px;padding-top:20px;border-top:1px solid var(--divider-color)}.investmentFields{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px}.fixedCostFields{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-top:14px}.fixedCostFields label{display:grid;gap:6px;font-size:13px;color:var(--secondary-text-color)}.fixedCostBase{display:grid;gap:5px;margin-top:10px;padding:10px 12px;border-radius:10px;background:var(--secondary-background-color);font-size:12px}.fixedCostBase span{color:var(--secondary-text-color)}.fixedCostTable{margin-top:12px}.fixedCostActions{display:flex;gap:6px}.fixedCostActions button{padding:6px 8px;font-size:12px}.investmentFields label{display:grid;gap:6px;font-size:13px;color:var(--secondary-text-color)}.investmentFields input{width:100%;color:var(--primary-text-color)}.settingsActions{display:flex;align-items:center;gap:12px;margin-top:12px}.primaryAction{border:0;background:var(--primary-color);color:#fff;cursor:pointer}.primaryAction:disabled{opacity:.55;cursor:default}.warningAction{border:0;background:var(--warning-color,#f9a825);color:var(--text-primary-color,#fff);cursor:pointer}.warningAction:disabled{opacity:.55;cursor:default}.settingsStatus{font-size:12px;color:var(--secondary-text-color)}.investmentProgress{max-width:900px;padding:13px 16px}.investmentCompact{display:flex;align-items:end;justify-content:space-between;gap:16px}.investmentCompact>div{display:grid;gap:3px}.investmentCompact span{font-size:12px;color:var(--secondary-text-color)}.investmentCompact b{font-size:15px}.investmentCompact strong{font-size:18px}.investmentBar{height:10px;margin-top:14px;border-radius:999px;overflow:hidden;background:var(--secondary-background-color)}.investmentBar i{display:block;height:100%;border-radius:inherit;background:var(--primary-color)}.investmentProgress .hint{margin-top:7px}@media(max-width:600px){.page{padding:12px}.kpiStrip,.kpiStrip.kpiCount1,.kpiStrip.kpiCount2,.kpiStrip.kpiCount3,.kpiStrip.kpiCount4{grid-template-columns:repeat(2,minmax(0,1fr))}.kpiItem{min-height:78px;padding:11px 12px;border-left:1px solid var(--divider-color);border-top:1px solid var(--divider-color)}.kpiItem:nth-child(-n+2){border-top:0}.kpiItem:nth-child(odd){border-left:0}.kpiStrip.kpiCount1 .kpiItem,.kpiStrip.kpiCount3 .kpiItem:last-child{grid-column:1/-1}.kpiItem b{font-size:18px}.chartPeriodMetrics{width:100%;min-width:0}.chartPeriodMetrics>div{padding:7px 9px}.assetDetailLine{gap:8px 14px}.investmentCompact{align-items:flex-start}.investmentCompact strong{font-size:16px}.page{padding:12px}.head h1{font-size:22px}.value{font-size:23px}.chartBox{height:350px}.chartSection{padding:14px 10px 10px}.chartHead{gap:8px}.chartControls{width:100%}.chartControls button{flex:1}.chartToolbar{align-items:stretch}.chartViewSelector{width:100%}.chartViewSelector button{flex:1}.priceNow{width:100%}.priceNow span{flex:1;min-width:145px}.chartToolbarRight{width:100%}.assetNow{width:100%}.chartYLabel,.chartXLabel,.chartPriceYLabel{font-size:13px}.chartSeriesSelector{margin-inline:-2px}.settingsActions{align-items:flex-start;flex-direction:column}.primaryAction{width:100%}.invoiceSection{padding:14px}.invoiceControls{width:100%}.invoiceControls button{flex:1}.invoiceViewSelector{display:flex;width:100%}.invoiceViewSelector button{flex:1}.invoiceLine{gap:10px}.invoiceTotal strong{font-size:19px}}
      .acSolarBar{fill:var(--ect-solar-production)}.acGridInBar{fill:var(--ect-import)}.acHomeBar{fill:var(--ect-solar-direct)}.acGridOutBar{fill:var(--ect-export)}
      .seriesToggle.acSolar i{background:var(--ect-solar-production)}.seriesToggle.acGridIn i{background:var(--ect-import)}.seriesToggle.acHome i{background:var(--ect-solar-direct)}.seriesToggle.acGridOut i{background:var(--ect-export)}
      .acCoverage{display:flex;flex-direction:column;gap:6px;color:var(--secondary-text-color);font-size:13px}.acDailyTable{overflow-x:auto;max-width:100%}.acDailyTable th,.acDailyTable td{white-space:nowrap}.acDailyTable table{min-width:560px}.acDaily summary{cursor:pointer}
      @media(max-width:600px){.acDailyTable table{min-width:0;width:100%;display:block}.acDailyTable thead{display:none}.acDailyTable tbody{display:grid;gap:8px}.acDailyTable tr{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px;padding:8px;border-bottom:1px solid var(--divider-color)}.acDailyTable td{display:block;white-space:normal;text-align:left!important;padding:4px;overflow-wrap:anywhere}.acDailyTable td:first-child{grid-column:1/-1;font-weight:600}.acDailyTable td:before{content:attr(data-label);display:block;color:var(--secondary-text-color);font-size:11px}}
      .devicePicker{display:flex;flex-wrap:wrap;align-items:center;gap:12px}.devicePicker select{max-width:100%}.deviceCheck{display:flex;gap:8px;align-items:center;margin-top:12px}
      .deviceGridBar{fill:var(--ect-import)}.deviceSolarBar{fill:var(--ect-solar-production)}.deviceBatteryBar{fill:var(--ect-battery-discharge)}.deviceUnknownBar{fill:var(--secondary-text-color);opacity:.55}.deviceCostLine{stroke:var(--ect-cost)}
      .seriesToggle.deviceGrid i,.deviceSwatch.deviceGrid{background:var(--ect-import)}.seriesToggle.deviceSolar i,.deviceSwatch.deviceSolar{background:var(--ect-solar-production)}.seriesToggle.deviceBattery i,.deviceSwatch.deviceBattery{background:var(--ect-battery-discharge)}.seriesToggle.deviceUnknown i,.deviceSwatch.deviceUnknown{background:var(--secondary-text-color)}.seriesToggle.deviceCost i{background:var(--ect-cost)}.deviceSwatch{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:8px}
    </style><div class="page" style="${this.chartThemeStyle()}"><div class="head"><h1>Energy Cost Tracker</h1><button class="refresh" id="refresh">${this.tr("Vernieuwen", "Refresh")}</button></div>${this.accountingStatusBanner()}<div class="tabs">${this.availableTabs().map(([k,l])=>`<button class="tab ${this._tab===k?"active":""}" data-tab="${k}">${l}</button>`).join("")}</div>${content}</div>`;
    this.shadowRoot.querySelectorAll("[data-tab]").forEach(el=>el.addEventListener("click",()=>{
      this._tab=el.dataset.tab;
      if(["overview","solar","battery","devices"].includes(this._tab)){
        this.scheduleChartAutoFocus();
        this.loadChartView(this._chartView,this._chartAnchor);
      } else {
        this.render();
      }
      if(this._tab==="history"&&!this._history)this.loadHistory();
      if(this._tab==="costs"&&!this._invoice)this.loadInvoice(this._invoiceView);
      if(this._tab==="settings"&&this.isAdmin()&&this._accessUsers===null)this.loadPanelAccess();
    }));
    this.shadowRoot.querySelector("#deviceSettings")?.addEventListener("click",()=>{this._tab="settings";this.render();});
    this.shadowRoot.querySelector("#deviceSelect")?.addEventListener("change",ev=>{this._deviceId=ev.target.value;this.loadChartView(this._chartView,this._chartAnchor);});
    this.shadowRoot.querySelectorAll("[data-select-device]").forEach(el=>el.addEventListener("click",()=>{this._deviceId=el.dataset.selectDevice;this.loadChartView(this._chartView,this._chartAnchor);}));
    this.shadowRoot.querySelectorAll("[data-device-field]").forEach(el=>el.addEventListener("input",()=>{
      this._deviceDraft[el.dataset.deviceField]=el.type==="checkbox"?el.checked:el.value;
    }));
    this.shadowRoot.querySelector("#addTrackedDevice")?.addEventListener("click",()=>this.saveTrackedDevice());
    this.shadowRoot.querySelectorAll("[data-toggle-device]").forEach(el=>el.addEventListener("click",()=>this.toggleTrackedDevice(el.dataset.toggleDevice,el.dataset.enabled==="true")));
    this.shadowRoot.querySelector("#refresh")?.addEventListener("click",()=>this.loadSummary());
    this.shadowRoot.querySelector("#search")?.addEventListener("click",()=>this.loadHistory());
    this.shadowRoot.querySelectorAll("[data-invoice-view]").forEach(el => el.addEventListener("click", () => { if (el.dataset.invoiceView !== this._invoiceView) this.loadInvoice(el.dataset.invoiceView); }));
    this.shadowRoot.querySelector("#invoicePrev")?.addEventListener("click", () => this.shiftInvoice(-1));
    this.shadowRoot.querySelector("#invoiceNext")?.addEventListener("click", () => this.shiftInvoice(1));
    this.shadowRoot.querySelector("#invoiceNow")?.addEventListener("click", () => this.loadInvoice(this._invoiceView));
    this.shadowRoot.querySelectorAll("[data-invoice-month]").forEach(el => el.addEventListener("click", () => this.loadInvoice("month", el.dataset.invoiceMonth)));
    this.shadowRoot.querySelectorAll("[data-investment]").forEach(el => el.addEventListener("input", () => {
      const key = el.dataset.investment;
      this._investmentDraft[key] = el.value === "" ? 0 : Number(el.value);
      this._investmentStatus = "";
    }));
    this.shadowRoot.querySelector("#batteryInvestmentStart")?.addEventListener("input", ev => {
      this._investmentDraft.batteryStart = ev.target.value;
      this._investmentStatus = "";
    });
    this.shadowRoot.querySelector("#saveInvestments")?.addEventListener("click", () => this.saveInvestmentSettings());
    this.shadowRoot.querySelector("#savePanelAccess")?.addEventListener("click", () => this.savePanelAccess());
    this.shadowRoot.querySelector("#fixedEffectiveFrom")?.addEventListener("input", ev => { this._fixedCostDraft.effective_from = ev.target.value; this._fixedCostStatus = ""; });
    this.shadowRoot.querySelectorAll("[data-fixed-field]").forEach(el => el.addEventListener("input", () => { this._fixedCostDraft[el.dataset.fixedField] = el.value === "" ? 0 : Number(el.value); this._fixedCostStatus = ""; }));
    this.shadowRoot.querySelector("#saveFixedCost")?.addEventListener("click", () => this.saveFixedCost());
    this.shadowRoot.querySelector("#cancelFixedCost")?.addEventListener("click", () => this.cancelFixedCostEdit());
    this.shadowRoot.querySelectorAll("[data-fixed-edit]").forEach(el => el.addEventListener("click", () => this.editFixedCost(el.dataset.fixedEdit)));
    this.shadowRoot.querySelectorAll("[data-fixed-delete]").forEach(el => el.addEventListener("click", () => this.deleteFixedCost(el.dataset.fixedDelete)));
    this.shadowRoot.querySelector("#markBatteryEmpty")?.addEventListener("click", () => this.markBatteryEmpty());
    this.shadowRoot.querySelectorAll("[data-cashflow-field]").forEach(el => el.addEventListener("input", () => {
      this._cashflowDraft[el.dataset.cashflowField] = el.value;
      this._cashflowStatus = "";
    }));
    this.shadowRoot.querySelector("#saveCashflow")?.addEventListener("click", () => this.saveCashflow(false));
    this.shadowRoot.querySelector("#disableCashflow")?.addEventListener("click", () => this.saveCashflow(true));
    this.shadowRoot.querySelector("#refreshCashflow")?.addEventListener("click", () => this.loadSummary());
    this.shadowRoot.querySelectorAll("[data-basis-field]").forEach(el => el.addEventListener("input", () => {
      this._basisDraft[el.dataset.basisField] = el.value;
      this._basisPreview = null;
      this._basisError = false;
      const apply = this.shadowRoot.querySelector("#applyBatteryBasis");
      if (apply) apply.disabled = true;
      const preview = this.shadowRoot.querySelector("#previewBatteryBasis");
      if (preview) preview.disabled = this._basisBusy || this._basisDraft.energy === "" || this._basisDraft.price === "" ||
        !Number.isFinite(Number(this._basisDraft.energy)) || Number(this._basisDraft.energy) < 0 ||
        !Number.isFinite(Number(this._basisDraft.price));
    }));
    this.shadowRoot.querySelector("#previewBatteryBasis")?.addEventListener("click", () => this.initializeBatteryBasis(false));
    this.shadowRoot.querySelector("#applyBatteryBasis")?.addEventListener("click", () => this.initializeBatteryBasis(true));
    this.bindChartInteractions();
  }
}
if (!customElements.get("energy-cost-tracker-panel")) {
  customElements.define("energy-cost-tracker-panel", EnergyCostTrackerPanel);
}
