import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { test } from "node:test";
import { buildPeriods } from "../lib/aggregate.mjs";
import { normalizeDaily } from "../lib/normalize.mjs";
import { renderHtml } from "../lib/render.mjs";
import { classicRow } from "./helpers.mjs";

// Runs the REAL page script from template.html against a tiny fake DOM, with a fixed "now",
// so the numbers shown on each tab can be asserted.
const TEMPLATE = readFileSync(new URL("../template.html", import.meta.url), "utf8");
const NOW = new Date(2026, 9, 8, 12, 0, 0); // local 2026-10-08

function openPage(dailyRows, { projects, time, hours, generatedAt = NOW.toISOString(), storage = {}, saved = [], sessions, agents, more, version, weekStartDay = "monday", keepDefaults = false, now = NOW } = {}) {
  const daily = normalizeDaily({ daily: dailyRows });
  const measured = new Map(time?.days ?? []); // what build.mjs does: each day's active seconds ride on its row
  for (const row of daily) if (measured.has(row.date)) row.activeSeconds = measured.get(row.date);
  const savedBy = new Map(saved); // date → estimated cache saving (what dailyFromCells attaches in the real pipeline)
  for (const row of daily) if (savedBy.has(row.date)) row.cacheSaved = savedBy.get(row.date);
  const periods = buildPeriods(daily, { weekStart: "monday" });
  const html = renderHtml(TEMPLATE, { daily: periods.daily, weekly: periods.weekly, monthly: periods.monthly, generatedAt, unpriced: [], ...(projects ? { projects } : {}), ...(time ? { time } : {}), ...(sessions ? { sessions } : {}), ...(hours ? { hours } : {}), ...(agents ? { agents } : {}), ...(more ? { more } : {}), ...(version ? { version } : {}), ...(weekStartDay ? { weekStartDay } : {}) }, "");
  const start = html.indexOf("<script>\nconst DATA");
  const script = html.slice(start + "<script>\n".length, html.indexOf("</script>", start));

  const nodes = new Map();
  const makeEl = () => {
    const attrs = {};
    const flags = new Set();
    const handlers = {};
    const el = { textContent: "", value: "", hidden: false, disabled: false, style: {}, dataset: {}, className: "", children: [], handlers,
      classList: { add: c => flags.add(c), remove: c => flags.delete(c), toggle: (c, force) => ((force ?? !flags.has(c)) ? flags.add(c) : flags.delete(c)), contains: c => flags.has(c) },
      addEventListener: (type, fn) => { handlers[type] = fn; }, setAttribute: (k, v) => { attrs[k] = v; }, getAttribute: k => attrs[k] ?? null,
      appendChild(c) { this.children.push(c); } };
    el.remove = () => { if (el === styleEl) styleEl = null; };
    let inner = "";
    Object.defineProperty(el, "innerHTML", { get: () => inner, set: v => { inner = v; if (v === "") el.children = []; } });
    // a <select>: the option values come from the markup the page wrote
    const optionValues = () => [...inner.matchAll(/<option value="([^"]*)"/g)].map(m => m[1]);
    Object.defineProperty(el, "options", { get: optionValues });
    Object.defineProperty(el, "selectedIndex", { get: () => optionValues().indexOf(el.value), set: i => { el.value = optionValues()[i]; } });
    return el;
  };
  let styleEl = null; // the <style id="print-dynamic-styles"> the page adds while printing: absent until it is appended, like in a browser
  const byId = id => {
    if (id === "print-dynamic-styles") return styleEl;
    if (!nodes.has(id)) nodes.set(id, makeEl());
    return nodes.get(id);
  };
  const tbody = makeEl();
  const tabs = ["today", "daily", "weekly", "monthly", "projects", "sessions"].map(v => { const t = makeEl(); t.dataset.view = v; return t; });
  tabs[0].classList.add("active");
  for (const t of tabs) nodes.set("tab-" + t.dataset.view, t); // in a real page the tab button and the element with that id are one thing
  const chips = ["1d", "7d", "30d", "90d", "1y", "all"].map(r => { const c = makeEl(); c.dataset.range = r; return c; });
  chips.find(c => c.dataset.range === "all").classList.add("active");
  const document = {
    getElementById: byId,
    querySelector: sel => (sel === "#tbl tbody" ? tbody : sel === ".tab.active" ? tabs.find(t => t.classList.contains("active")) ?? null : null),
    querySelectorAll: sel => (sel === ".tab" ? tabs : sel === ".chip" ? chips : []),
    createElement: () => makeEl(),
    documentElement: makeEl(),
    head: { appendChild: el => { styleEl = el; } },
  };
  const windowHandlers = {};
  let printCalls = 0;
  const window = { addEventListener: (type, fn) => { windowHandlers[type] = fn; }, print: () => { printCalls++; } };
  class FakeDate extends Date {
    constructor(...a) { a.length ? super(...a) : super(now.getTime()); }
  }
  const charts = {};
  class FakeChart { constructor(canvas, cfg) { charts[canvas === nodes.get("hourly") ? "hourly" : cfg.type] = cfg; } destroy() {} }
  const ctx = vm.createContext({ document, window, Date: FakeDate, Chart: FakeChart, localStorage: { getItem: k => storage[k] ?? null, setItem(k, v) { storage[k] = v; } } });
  vm.runInContext(script, ctx);
  // Daily / Weekly / Monthly open on their first "Last …" window. Most tests below were written when they showed the whole current
  // year (the old default), so the harness picks that year entry unless `keepDefaults` says to test what a visitor really sees.
  if (!keepDefaults) vm.runInContext(`{ const y = YEARS.includes(currentYear) ? currentYear : (YEARS[0] || currentYear); for (const v of ["daily", "weekly", "monthly"]) calChoice[v] = "y:" + y; }`, ctx);

  const text = id => byId(id).textContent;
  return {
    show(view) { vm.runInContext(`render(${JSON.stringify(view)})`, ctx); },
    cards: () => ({ min: [text("kpi-min-label"), text("kpi-min")], avg: [text("kpi-avg-label"), text("kpi-avg")], max: [text("kpi-max-label"), text("kpi-max")] }),
    rows: () => tbody.children,
    rows2: () => byId("tbl2-body").children, // the Today tab's second table (projects, below the sessions)
    isHidden: id => byId(id).hidden,
    hasClass: (id, c) => byId(id).classList.contains(c),
    textOf: id => byId(id).textContent,
    clickSeg: mode => byId("seg-" + mode).handlers.click(),
    segActive: () => ["projects", "sessions"].filter(m => byId("seg-" + m).classList.contains("active")),
    hourly: () => (charts.hourly ? JSON.parse(JSON.stringify(charts.hourly)) : null),
    hourlyConfig: () => charts.hourly,
    // user actions, through the handlers the page registered itself
    clickTab: view => tabs.find(t => t.dataset.view === view).handlers.click(),
    clickRange: r => chips.find(c => c.dataset.range === r).handlers.click(),
    activeChip: () => chips.find(c => c.classList.contains("active"))?.dataset.range,
    rangeHidden: () => byId("range-group").hidden,
    lastHeaderHidden: () => byId("th-last").hidden,
    projectsTabHidden: () => byId("tab-projects").hidden,
    // the tree rows of the Projects table (everything after the Total row): label, depth, marker, cost, last activity
    tree: () => tbody.children.slice(1).map(r => {
      const first = r.innerHTML.match(/<td[^>]*style="padding-left:(\d+)px"[^>]*>(?:<span class="twisty">([^<]*)<\/span>)?([^<]*)<\/td>/);
      const nums = [...r.innerHTML.matchAll(/<td class="num"[^>]*>([^<]*)<\/td>/g)].map(m => m[1]);   // cost, input, output, cache write, cache read
      const plain = [...r.innerHTML.matchAll(/<td(?: class="nowrap")?>([^<]*)<\/td>/g)].map(m => m[1]);              // models, last activity
      return { label: first[3], depth: (Number(first[1]) - 10) / 18, mark: first[2] ?? "", cost: nums[0], models: plain[0], last: plain[1], row: r };
    }),
    clickRow: label => tbody.children.find(r => r.innerHTML.includes(`</span>${label}</td>`)).handlers.click(),
    // the year entries of the period drop-down (keys y:YYYY)
    selectYear: y => { const sel = byId("period-select"); sel.value = "y:" + y; sel.handlers.change(); },
    yearOptions: () => [...byId("period-select").innerHTML.matchAll(/<option value="y:(\d{4})">/g)].map(m => ({ year: m[1], selected: byId("period-select").value === "y:" + m[1] })),
    // the period drop-down of the Projects / Sessions tabs: [value, label] pairs, the selected value, visibility
    periodOptions: () => [...byId("period-select").innerHTML.matchAll(/<option value="([^"]*)">([^<]*)<\/option>/g)].map(m => [m[1], m[2]]),
    periodValue: () => byId("period-select").value,
    periodHidden: () => byId("period-nav").hidden,
    // the ‹ › buttons beside the drop-down: "prev" = the older period, "next" = the newer one
    stepPeriod: dir => byId("period-" + dir).handlers.click(),
    stepDisabled: dir => byId("period-" + dir).disabled,
    pickPeriod: v => { const sel = byId("period-select"); sel.value = v; sel.handlers.change(); },
    // plain copies: objects created inside the vm context have another Array prototype, which strict deepEqual rejects
    header: () => byId("th-first").textContent,
    timeHeaderHidden: () => byId("th-time").hidden,
    // text of the Time cell of every row (Total first): the 6th numeric cell
    timeCells: () => tbody.children.map(r => [...r.innerHTML.matchAll(/<td class="num"[^>]*>([^<]*)<\/td>/g)].map(m => m[1])[5]),
    rateHeaderHidden: () => byId("th-rate").hidden,
    // text of the Rate cell of every row (Total first): the 7th numeric cell
    rateCells: () => tbody.children.map(r => [...r.innerHTML.matchAll(/<td class="num"[^>]*>([^<]*)<\/td>/g)].map(m => m[1])[6]),
    subText: () => byId("sub").textContent,
    // printing: what the browser does around a print job, and what the page then holds
    firePrint: type => windowHandlers[type](),
    clickPrintButton: () => byId("print-btn").handlers.click(),
    printCalls: () => printCalls,
    printContext: () => byId("print-context").textContent,
    printStyle: () => (styleEl ? styleEl.textContent : null),
    theme: () => document.documentElement.getAttribute("data-theme"),
    clickTheme: () => byId("theme-toggle").handlers.click(),
    heading: () => ({ h1: byId("page-title").textContent, title: document.title }),
    agentSelect: () => { const sel = byId("agent-select"); return { hidden: sel.hidden, value: sel.value, options: [...sel.innerHTML.matchAll(/<option value="([^"]*)">([^<]*)<\/option>/g)].map(m => [m[1], m[2]]) }; },
    chooseAgent: id => { const sel = byId("agent-select"); sel.value = id; sel.handlers.change(); },
    tabsHidden: () => ({ projects: byId("tab-projects").hidden, sessions: byId("tab-sessions").hidden, sep: byId("tab-sep").hidden }),
    cacheStripHidden: () => byId("cache-strip").hidden,
    activeTab: () => tabs.find(t => t.classList.contains("active"))?.dataset.view,
    sessionStripHidden: () => byId("session-strip").hidden,
    sessionsTabHidden: () => byId("tab-sessions").hidden,
    tabSepHidden: () => byId("tab-sep").hidden,
    todayCards: () => ({ today: [text("kpi-today-label"), text("kpi-today")], time: [text("kpi-time-label"), text("kpi-time")], vs: [text("kpi-vs-label"), text("kpi-vs")] }),
    sessionStrip: () => ({ count: text("sess-count"), side: text("sess-side"), think: text("sess-think") }),
    // label (first cell, without the "N sessions" note) and numeric cells of every table row, Total first
    tableRows: () => tbody.children.map(r => ({
      label: (r.innerHTML.match(/<td[^>]*>(.*?)<\/td>/)?.[1] ?? "").replace(/<span class="cell-note">.*?<\/span>/, ""),
      note: r.innerHTML.match(/<span class="cell-note">(.*?)<\/span>/)?.[1] ?? "",
      title: r.innerHTML.match(/^\s*<td title="([^"]*)">/)?.[1],
      nums: [...r.innerHTML.matchAll(/<td class="num"[^>]*>([^<]*)<\/td>/g)].map(m => m[1]),
      last: r.innerHTML.match(/<td class="nowrap">([^<]*)<\/td>/)?.[1],
      html: r.innerHTML,
    })),
    cache: () => ({ rate: text("cache-rate"), served: text("cache-served"), saved: text("cache-saved") }),
    clickPrivacy: () => byId("privacy-toggle").handlers.click(),
    privacyButton: () => { const b = byId("privacy-toggle"); return { hidden: b.hidden, on: b.classList.contains("on"), pressed: b.getAttribute("aria-pressed"), title: b.title, label: b.getAttribute("aria-label"), eye: byId("icon-eye").style.display, eyeOff: byId("icon-eye-off").style.display }; },
    // everything a viewer could read that mentions a project: table html, chart labels, tooltip titles, cards
    visibleText: () => JSON.stringify([tbody.children.map(r => r.innerHTML), charts.bar.data.labels, charts.bar.options.plugins.tooltip.callbacks.title(charts.bar.data.labels.map((label, dataIndex) => ({ dataIndex, label }))), ...["min", "avg", "max"].map(k => text("kpi-" + k + "-label"))]),
    barTitle: () => byId("bar-title").textContent,
    // the hover path of every tree row (after the Total row)
    treeTitles: () => tbody.children.slice(1).map(r => r.innerHTML.match(/<td title="([^"]*)"/)?.[1] ?? null),
    cellTitles: () => tbody.children.map(r => r.innerHTML.match(/<td( title="([^"]*)")?>/)?.[2] ?? null),
    barConfig: () => charts.bar, // the raw config, with its callbacks
    bar: () => JSON.parse(JSON.stringify(charts.bar)),
    doughnut: () => JSON.parse(JSON.stringify(charts.doughnut)),
    dates: () => tbody.children.slice(1).map(r => r.innerHTML.match(/<td>([^<]*)<\/td>/)[1]),
    totalCost: () => tbody.children[0].innerHTML.match(/<td class="num"[^>]*>([^<]*)<\/td>/)[1],
  };
}

const D = (date, cost) => classicRow(date, cost);
// 2026-10-08 is a Thursday; the Today window is 2026-09-09 … 2026-10-08
const DATA = [D("2026-08-30", 500), D("2026-09-08", 300), D("2026-09-09", 9), D("2026-09-10", 0.35), D("2026-09-20", 12), D("2026-10-01", 4.5), D("2026-10-08", 40)];

test("Daily tab: min / avg / max over every row of the table, with the date of the extremes", () => {
  const p = openPage(DATA);
  p.show("daily");
  const c = p.cards();
  assert.deepEqual(c.min, ["Min cost / day · 2026-09-10", "$0.35"]);
  assert.deepEqual(c.max, ["Max cost / day · 2026-08-30", "$500.00"]);
  const avg = (500 + 300 + 9 + 0.35 + 12 + 4.5 + 40) / 7;
  assert.deepEqual(c.avg, ["Avg cost / day · 7 days", `$${avg.toFixed(2)}`]);
});

test("Weekly and Monthly tabs use their own rows (week start date / month in the label)", () => {
  const p = openPage(DATA);
  p.show("weekly");
  let c = p.cards();
  // Monday-start weeks: 08-24 (500+… only 08-30 → 500), 09-07 (300+9+0.35 = 309.35), 09-14 none, 09-14… 09-21 week has 09-20 → 09-14 week (12), 09-28 week (4.5), 10-05 week (40)
  assert.deepEqual(c.min, ["Min cost / week · 2026-09-28", "$4.50"]);
  assert.deepEqual(c.max, ["Max cost / week · 2026-08-24", "$500.00"]);
  assert.match(c.avg[0], /^Avg cost \/ week · 5 weeks$/);
  p.show("monthly");
  c = p.cards();
  assert.deepEqual(c.min, ["Min cost / month · 2026-10", "$44.50"]);
  assert.deepEqual(c.max, ["Max cost / month · 2026-08", "$500.00"]);
  assert.equal(c.avg[0], "Avg cost / month · 3 months");
});

test("Today tab: min / avg / max over the last 30 calendar days (days with usage), not just today", () => {
  const p = openPage(DATA);
  p.show("today");
  const c = p.cards();
  // in the window: 09-09 (9), 09-10 (0.35), 09-20 (12), 10-01 (4.5), 10-08 (40); 08-30 and 09-08 are older than 30 days
  assert.deepEqual(c.min, ["Min cost / last 30d · 2026-09-10", "$0.35"]);
  assert.deepEqual(c.max, ["Max cost / last 30d · 2026-10-08", "$40.00"]);
  assert.deepEqual(c.avg, ["Avg cost / day · 5 of 30 days", `$${((9 + 0.35 + 12 + 4.5 + 40) / 5).toFixed(2)}`]);
});

test("Today tab: the window includes today even when it is the only day, and is empty-safe", () => {
  const only = openPage([D("2026-10-08", 7)]);
  only.show("today");
  assert.deepEqual(only.cards().min, ["Min cost / last 30d · 2026-10-08", "$7.00"]);
  const old = openPage([D("2026-01-02", 7)]);
  old.show("today");
  assert.deepEqual(old.cards().min, ["Min cost / last 30d", "—"]);
  assert.deepEqual(old.cards().avg, ["Avg cost / day", "—"]);
});

test("ties show the earliest row", () => {
  const p = openPage([D("2026-09-02", 5), D("2026-09-03", 5), D("2026-09-04", 9)]);
  p.show("daily");
  assert.equal(p.cards().min[0], "Min cost / day · 2026-09-02");
});

test("the table starts with a Total row that sums the columns of the rows below it", () => {
  const p = openPage(DATA);
  p.show("daily");
  const [total, ...rest] = p.rows();
  assert.equal(total.className, "total");
  assert.equal(rest.length, 7);
  assert.equal(total.innerHTML.match(/<td>([^<]*)<\/td>/)[1], "Total", "the label is just Total — the count lives in the Avg card");
  assert.match(total.innerHTML, /\$865\.85/); // 500+300+9+0.35+12+4.5+40
  // 7 rows × (input 10, output 20, cache write 30, cache read 40) — every column is summed, in order
  const cols = [...total.innerHTML.matchAll(/<td class="num"[^>]*>([^<]*)<\/td>/g)].map(m => m[1]);
  assert.deepEqual(cols, ["$865.85", "70", "140", "210", "280"]);
  p.show("monthly");
  assert.equal(p.rows()[0].innerHTML.match(/<td>([^<]*)<\/td>/)[1], "Total");
});

test("Today tab: a row dated after today (clock or time-zone skew) is not part of the 30-day window", () => {
  const p = openPage([D("2026-10-08", 40), D("2026-10-09", 1000)]);
  p.show("today");
  assert.deepEqual(p.cards().max, ["Max cost / last 30d · 2026-10-08", "$40.00"]);
  assert.equal(p.cards().avg[0], "Avg cost / day · 1 of 30 days");
});

// ---- the year drop-down ------------------------------------------------------------------------------
const TWO_YEARS = [D("2025-03-10", 10), D("2025-11-20", 20), D("2025-12-30", 5), D("2026-01-02", 7), D("2026-02-14", 30), D("2026-10-01", 4)];

test("the period drop-down lists every year of the data after the Last … entries, newest first, with the current year selected here", () => {
  const p = openPage(TWO_YEARS);
  assert.equal(p.periodHidden(), true, "no period drop-down on the Today tab");
  p.clickTab("daily");
  assert.deepEqual(p.yearOptions(), [{ year: "2026", selected: true }, { year: "2025", selected: false }]);
  const onlyOld = openPage([D("2024-05-05", 1)]);
  onlyOld.clickTab("daily");
  assert.deepEqual(onlyOld.yearOptions(), [{ year: "2024", selected: true }], "no current-year data → the newest year available is selected");
});

test("Daily tab: choosing a year shows exactly that year in the table, the charts, the cards and the Total row", () => {
  const p = openPage(TWO_YEARS);
  p.clickTab("daily");
  assert.equal(p.periodHidden(), false);
  assert.deepEqual(p.dates(), ["2026-10-01", "2026-02-14", "2026-01-02"]);
  assert.equal(p.totalCost(), "$41.00");
  assert.deepEqual(p.bar().data.labels, ["2026-01-02", "2026-02-14", "2026-10-01"]);
  assert.equal(p.doughnut().data.datasets[0].data.reduce((a, b) => a + b, 0), 41);
  assert.deepEqual(p.cards().max, ["Max cost / day · 2026-02-14", "$30.00"]);

  p.selectYear(2025);
  assert.deepEqual(p.dates(), ["2025-12-30", "2025-11-20", "2025-03-10"]);
  assert.equal(p.totalCost(), "$35.00");
  assert.deepEqual(p.bar().data.labels, ["2025-03-10", "2025-11-20", "2025-12-30"]);
  assert.equal(p.doughnut().data.datasets[0].data.reduce((a, b) => a + b, 0), 35);
  assert.deepEqual(p.cards().min, ["Min cost / day · 2025-12-30", "$5.00"]);
  assert.deepEqual(p.cards().max, ["Max cost / day · 2025-11-20", "$20.00"]);
  assert.equal(p.cards().avg[0], "Avg cost / day · 3 days");

  p.selectYear(2026);
  assert.equal(p.totalCost(), "$41.00", "and back again");
});

test("the chosen window is remembered per tab: 2025 on Daily does not move Monthly or Weekly", () => {
  const p = openPage(TWO_YEARS);
  p.clickTab("daily");
  p.selectYear(2025);
  p.clickTab("monthly");
  assert.deepEqual(p.dates(), ["2026-10", "2026-02", "2026-01"], "Monthly keeps its own choice");
  p.selectYear(2025);
  assert.deepEqual(p.dates(), ["2025-12", "2025-11", "2025-03"]);
  assert.equal(p.totalCost(), "$35.00");
  p.clickTab("daily");
  assert.equal(p.totalCost(), "$35.00", "and Daily still holds 2025");
  p.clickTab("weekly");
  assert.ok(p.dates().every(d => d.startsWith("2026-")));
});

test("the Today tab ignores the year (the drop-down is disabled there)", () => {
  const p = openPage(TWO_YEARS);
  p.clickTab("daily");
  p.selectYear(2025);
  p.clickTab("today");
  assert.equal(p.periodHidden(), true);
  assert.deepEqual(p.cards().max, ["Max cost / last 30d · 2026-10-01", "$4.00"], "still the last 30 days of 2026, not the selected 2025");
});

test("a week crossing New Year: every year's Weekly total equals its Daily total, and no phantom year appears", () => {
  const p = openPage(TWO_YEARS); // 2025-12-30 ($5) and 2026-01-02 ($7) share the Monday week of 2025-12-29
  const totals = {};
  for (const year of [2025, 2026]) {
    p.clickTab("daily");   p.selectYear(year); const daily = p.totalCost();
    p.clickTab("weekly");  p.selectYear(year); const weekly = p.totalCost();
    p.clickTab("monthly"); p.selectYear(year); const monthly = p.totalCost();
    totals[year] = [daily, weekly, monthly];
  }
  assert.deepEqual(totals, { 2025: ["$35.00", "$35.00", "$35.00"], 2026: ["$41.00", "$41.00", "$41.00"] });
  p.clickTab("weekly");
  p.selectYear(2025);
  assert.ok(p.dates().includes("2025-12-29"));
  p.selectYear(2026);
  assert.ok(p.dates().includes("2026-01-01"), "the January part of the split week is listed under 2026");
});

test("data that starts just after New Year does not create a year with nothing in it", () => {
  const p = openPage([D("2026-01-02", 7), D("2026-10-01", 4)]); // Monday-start week of 2025-12-29 holds Jan 2
  p.clickTab("daily");
  assert.deepEqual(p.yearOptions(), [{ year: "2026", selected: true }]);
  p.clickTab("weekly");
  assert.equal(p.totalCost(), "$11.00");
  assert.ok(p.dates().includes("2026-01-01"));
});

// ---- Today tab: breakdown by project ------------------------------------------------------------------
const P = (date, project, model, cost, input = 100, output = 200, cacheCreation = 300, cacheRead = 400) => ({ date, project, model, cost, input, output, cacheCreation, cacheRead });
const TODAY = "2026-10-08";
const PROJECTS = [
  P(TODAY, "~/ok/code_p/app", "claude-opus-5", 10), P(TODAY, "~/ok/code_p/app", "claude-sonnet-5", 20), // cheaper model listed FIRST on purpose
  P(TODAY, "~/ok/code/terraform-config", "claude-sonnet-5", 13.5),
  P(TODAY, "~/ok/code/web/app", "claude-haiku-4-5", 1),         // same folder name "app" as the first one
  P(TODAY, "", "claude-sonnet-5", 0.5),
  P("2026-10-07", "~/ok/yesterday-only", "claude-sonnet-5", 99), // not today → must not appear
];
const withToday = () => openPage([D(TODAY, 45), D("2026-10-07", 99)], { projects: PROJECTS });

test("Today tab: the projects table is the Projects tab's tree for today, under a Total row", () => {
  const p = withToday();
  p.show("today");
  assert.equal(p.header(), "Project");
  assert.equal(p.lastHeaderHidden(), true, "every row is today: no Last activity column");
  const [total, ...rest] = p.rows();
  assert.equal(total.className, "total");
  assert.deepEqual(p.tree().map(r => [r.label, r.depth, r.cost]), [
    ["~/ok", 0, "$44.50"], ["code_p/app", 1, "$30.00"], ["code", 1, "$14.50"], ["terraform-config", 2, "$13.50"], ["web/app", 2, "$1.00"], ["(unattributed)", 0, "$0.50"],
  ], "folders add up what is below them; the unattributed usage is a row of its own");
  const cols = [...total.innerHTML.matchAll(/<td class="num"[^>]*>([^<]*)<\/td>/g)].map(m => m[1]);
  assert.deepEqual(cols, ["$45.00", "500", "1k", "1.5k", "2k"], "today's five project×model rows × (100, 200, 300, 400); yesterday is excluded");
  assert.ok(!rest.some(r => r.innerHTML.includes("yesterday-only")), "yesterday's project is not shown");
});

test("Today tab: a project's Models cell lists its models, the most expensive first; the full path is on the cell's tooltip", () => {
  const p = withToday();
  p.show("today");
  const models = Object.fromEntries(p.tree().map(r => [r.label, r.models]));
  assert.equal(models["code_p/app"], "sonnet-5, opus-5");
  assert.equal(models["web/app"], "haiku-4-5");
  assert.equal(models["terraform-config"], "sonnet-5");
  assert.deepEqual(p.treeTitles().filter(t => t.startsWith("~/ok/code")), ["~/ok/code_p/app", "~/ok/code", "~/ok/code/terraform-config", "~/ok/code/web/app"]);
});

test("Today tab: the bar chart has one stack per project, split by model; the doughnut is today's cost by model", () => {
  const p = withToday();
  p.show("today");
  assert.equal(p.barTitle(), "Cost per project today (by model)");
  const bar = p.bar();
  assert.deepEqual(bar.data.labels, ["Total", "code_p/app", "code/terraform-config", "web/app", "(unattributed)"], "the Total of all projects is the first bar");
  const byModel = Object.fromEntries(bar.data.datasets.map(d => [d.label, d.data]));
  assert.deepEqual(byModel["sonnet-5"], [34, 20, 13.5, 0, 0.5], "Total = the sum of the projects, per model");
  assert.deepEqual(byModel["opus-5"], [10, 10, 0, 0, 0]);
  assert.deepEqual(byModel["haiku-4-5"], [1, 0, 0, 1, 0]);
  const d = p.doughnut().data;
  assert.deepEqual(Object.fromEntries(d.labels.map((l, i) => [l, d.datasets[0].data[i]])), { "sonnet-5": 34, "opus-5": 10, "haiku-4-5": 1 });
});

test("Today tab: the first row is min / avg / max of the last 30 days, the second is today's cost and how it compares with the average day; without time data the time cell is gone", () => {
  const p = withToday();
  p.show("today");
  assert.deepEqual(p.cards().min, ["Min cost / last 30d · 2026-10-08", "$45.00"]);
  assert.deepEqual(p.cards().avg, ["Avg cost / day · 2 of 30 days", "$72.00"]);
  assert.deepEqual(p.cards().max, ["Max cost / last 30d · 2026-10-07", "$99.00"]);
  assert.deepEqual(p.todayCards().today, ["Today · 2026-10-08", "$45.00"]);
  assert.deepEqual(p.todayCards().vs, ["Vs avg / day · $72.00 · 2 of 30 days", "−38%"], "45 against (45 + 99) / 2");
  assert.equal(p.isHidden("today-strip"), false);
  assert.equal(p.isHidden("today-time-tile"), true, "no time measurements: no Active time cell");
  assert.equal(p.hasClass("today-strip", "two"), true, "two cells share the row");
  const only = openPage([D(TODAY, 45)], { projects: PROJECTS.filter(r => r.date === TODAY) });
  only.show("today");
  assert.equal(only.todayCards().vs[1], "—", "today is the only day: nothing to compare with");
  p.clickTab("daily");
  assert.equal(p.isHidden("today-strip"), true, "the row belongs to the Today tab");
});

test("Today tab with no usage today: a clear message instead of an empty table; other tabs switch the layout back", () => {
  const p = openPage([D("2026-10-07", 99)], { projects: PROJECTS.filter(r => r.date !== TODAY) });
  p.show("today");
  assert.equal(p.header(), "Project");
  assert.equal(p.rows().length, 1);
  assert.match(p.rows()[0].innerHTML, /No usage recorded today yet\./);
  p.clickTab("daily");
  assert.equal(p.header(), "Period");
  assert.equal(p.barTitle(), "Cost per day (by model)");
  assert.equal(p.rows()[0].className, "total");
  p.clickTab("today");
  assert.equal(p.header(), "Project");
});

test("without project data (ccusage source or projects: off) Today keeps the period layout", () => {
  const p = openPage([D(TODAY, 45)]);
  p.show("today");
  assert.equal(p.header(), "Period");
  assert.equal(p.barTitle(), "Cost per today (by model)");
  assert.equal(p.rows().length, 2, "Total + today's day, as before");
});

test("project paths are escaped wherever they are printed", () => {
  const evil = '~/ok/<img src=x onerror=1>"';
  const p = openPage([D(TODAY, 1)], { projects: [P(TODAY, evil, "claude-sonnet-5", 1)] });
  p.show("today");
  const html = p.rows().map(r => r.innerHTML).join("");
  assert.ok(!html.includes("<img"), "no raw tag");
  assert.ok(html.includes("&lt;img"));
  assert.ok(!html.includes('title="~/ok/<'), "the tooltip attribute is escaped too");
});

test("project labels: two path parts by default, longer only when two projects would otherwise look alike", () => {
  const same = openPage([D(TODAY, 3)], { projects: [P(TODAY, "~/a/x/app", "claude-sonnet-5", 2), P(TODAY, "~/b/x/app", "claude-sonnet-5", 1)] });
  same.show("today");
  assert.deepEqual(same.bar().data.labels, ["Total", "a/x/app", "b/x/app"], "x/app is ambiguous → three parts");
  const plain = openPage([D(TODAY, 3)], { projects: [P(TODAY, "~", "claude-sonnet-5", 2), P(TODAY, "~/.claude/projects", "claude-sonnet-5", 1), P(TODAY, "/srv/api/", "claude-sonnet-5", 0.5)] });
  plain.show("today");
  assert.deepEqual(plain.bar().data.labels, ["Total", "~", ".claude/projects", "srv/api"], "short paths stay short; the old '…/projects' no longer looks like a mystery folder 'projects'");
  const tip = i => plain.barConfig().options.plugins.tooltip.callbacks.title([{ dataIndex: i, label: "x" }]);
  assert.deepEqual([tip(1), tip(2), tip(3)], ["~", "~/.claude/projects", "/srv/api/"], "full path on the tooltip");
});

test("bar chart axis: labels longer than 20 characters are clipped with an ellipsis; data, tooltip and table keep the full text", () => {
  const long = "~/ok/code_p/ccusage-ui-dashboard_wrap/ccusage-ui-dashboard"; // label "ccusage-ui-dashboard_wrap/ccusage-ui-dashboard"
  const p = openPage([D(TODAY, 4)], { projects: [
    P(TODAY, long, "claude-sonnet-5", 2),
    P(TODAY, "~/a/b123456789012345678", "claude-sonnet-5", 1.5), // label "a/b123456789012345678" = 21 characters
    P(TODAY, "~/a/12345678901234567", "claude-sonnet-5", 1),     // label "a/12345678901234567" = 19 characters
    P(TODAY, "~/c/123456789012345678", "claude-sonnet-5", 0.9),  // label "c/123456789012345678" = 20 characters: the boundary
    P(TODAY, "~/ok/app", "claude-sonnet-5", 0.4),
    P(TODAY, "", "claude-sonnet-5", 0.1),
  ] });
  p.show("today");
  const cfg = p.barConfig();
  const labels = [...cfg.data.labels];
  assert.deepEqual(labels, ["Total", "ccusage-ui-dashboard_wrap/ccusage-ui-dashboard", "a/b123456789012345678", "a/12345678901234567", "c/123456789012345678", "ok/app", "(unattributed)"], "the chart data keeps the full labels");
  const tick = i => cfg.options.scales.x.ticks.callback.call({ getLabelForValue: v => labels[v] }, i);
  assert.equal(tick(0), "Total");
  assert.equal(tick(1), "ccusage-ui-dashboar…");
  assert.equal(tick(1).length, 20);
  assert.equal(tick(2), "a/b12345678901234567…".slice(0, 19) + "…", "21 characters → 19 + …");
  assert.equal(tick(3), "a/12345678901234567", "19 characters are left alone");
  assert.equal(tick(4), "c/123456789012345678", "exactly 20 characters fit and are not clipped");
  assert.equal(tick(5), "ok/app");
  assert.equal(tick(6), "(unattributed)");
  // the tooltip shows the real path, never the clipped text
  const title = items => cfg.options.plugins.tooltip.callbacks.title(items);
  assert.equal(title([{ dataIndex: 0, label: labels[0] }]), "Total (all projects)");
  assert.equal(title([{ dataIndex: 1, label: labels[1] }]), long);
  assert.equal(title([{ dataIndex: 6, label: labels[6] }]), "(unattributed)");
});

test("clipping touches nothing but long axis labels: dates on the other tabs stay whole, tooltips on them show the label", () => {
  const p = openPage(TWO_YEARS);
  p.clickTab("daily");
  const cfg = p.barConfig();
  const labels = [...cfg.data.labels];
  assert.equal(labels[0], "2026-01-02");
  assert.equal(cfg.options.scales.x.ticks.callback.call({ getLabelForValue: v => labels[v] }, 0), "2026-01-02");
  assert.equal(cfg.options.plugins.tooltip.callbacks.title([{ dataIndex: 0, label: "2026-01-02" }]), "2026-01-02");
  const longLabel = "x".repeat(40);
  assert.equal(cfg.options.plugins.tooltip.callbacks.title([{ dataIndex: 0, label: longLabel }]), longLabel, "tooltips never show clipped text");
});

// ---- Projects tab -------------------------------------------------------------------------------------
const PR = (date, project, cost, model = "claude-sonnet-5") => ({ date, project, model, cost, input: 10, output: 20, cacheCreation: 30, cacheRead: 40 });
const PROJECT_ROWS = [
  PR("2026-10-05", "~/ok/code/terraform-config", 10),
  PR("2026-10-08", "~/ok/code", 4, "claude-opus-5"),
  PR("2026-09-01", "~/ok/code_p/app", 20),
  PR("2026-10-07", "~/ok/code_p/app/test", 2),
  PR("2026-10-08", "~/.claude", 1),
  PR("2026-08-15", "/srv/api", 3),
  PR("2026-08-20", "", 0.5),
  PR("2026-10-08", "~", 0.25),
];
const projectsPage = (rows = PROJECT_ROWS) => { const p = openPage([D(TODAY, 1)], { projects: rows }); p.clickTab("projects"); return p; };
const shape = p => p.tree().map(r => `${"  ".repeat(r.depth)}${r.mark}${r.label} ${r.cost}`);

test("Projects tab: a path tree, ancestors add up their descendants, chains fold, big branches start open", () => {
  const p = projectsPage();
  assert.equal(p.header(), "Project");
  assert.equal(p.lastHeaderHidden(), false);
  assert.deepEqual(shape(p), [
    "▾~/ok $36.00",
    "  ▾code_p/app $22.00",
    "    .. (this folder) $20.00",
    "    test $2.00",
    "  ▾code $14.00",
    "    .. (this folder) $4.00",
    "    terraform-config $10.00",
    "/srv/api $3.00",
    "~/.claude $1.00",
    "(unattributed) $0.50",
    "~ (home folder) $0.25",
  ]);
});

test("Projects tab: the Total row sums every project (incl. unattributed) and shows the latest activity", () => {
  const p = projectsPage();
  const total = p.rows()[0];
  assert.equal(total.className, "total");
  const cells = [...total.innerHTML.matchAll(/<td[^>]*>([^<]*)<\/td>/g)].map(m => m[1]);
  assert.deepEqual(cells.slice(0, 6), ["Total", "$40.75", "80", "160", "240", "320"]);
  assert.equal(cells[7], "2026-10-08");
  assert.equal(cells[6], "sonnet-5, opus-5");
  assert.equal(p.tree().find(r => r.label === "code_p/app").last, "2026-10-07", "a folder's last activity covers its subfolders");
  assert.equal(p.tree().find(r => r.label === "/srv/api").last, "2026-08-15");
});

test("Projects tab: clicking a row collapses / expands it; leaves do nothing", () => {
  const p = projectsPage();
  p.clickRow("code_p/app");
  assert.deepEqual(shape(p).slice(0, 4), ["▾~/ok $36.00", "  ▸code_p/app $22.00", "  ▾code $14.00", "    .. (this folder) $4.00"]);
  p.clickRow("~/ok");
  assert.deepEqual(shape(p).slice(0, 2), ["▸~/ok $36.00", "/srv/api $3.00"]);
  p.clickRow("~/ok");
  assert.equal(shape(p)[0], "▾~/ok $36.00");
  assert.equal(shape(p)[1], "  ▸code_p/app $22.00", "the user's earlier choice is remembered");
  assert.equal(p.tree().find(r => r.label === "/srv/api").row.handlers.click, undefined, "a leaf has no toggle");
});

test("Projects tab: period chips filter by days (today included); chains fold again when a folder loses its own usage", () => {
  const p = projectsPage();
  assert.equal(p.activeChip(), "all");
  p.clickRange("30d"); // 2026-09-09 … 2026-10-08
  assert.equal(p.activeChip(), "30d");
  assert.equal(p.barTitle(), "Cost per project, last 30 days (by model)");
  assert.deepEqual(shape(p), [
    "▾~/ok $16.00",
    "  ▾code $14.00",
    "    .. (this folder) $4.00",
    "    terraform-config $10.00",
    "  code_p/app/test $2.00",
    "~/.claude $1.00",
    "~ (home folder) $0.25",
  ]);
  p.clickRange("7d"); // 2026-10-02 … 2026-10-08 — same rows, the 09-01 usage is out anyway
  assert.equal(p.tree().length, 7);
  p.clickRange("1y");
  assert.equal(p.tree().find(r => r.label === "/srv/api").cost, "$3.00", "12 months reaches back to August");
  p.clickRange("all");
  assert.equal(p.barTitle(), "Cost per project, all time (by model)");
});

test("Projects tab: the chips reset what you expanded or collapsed", () => {
  const p = projectsPage();
  p.clickRow("~/ok");
  assert.equal(p.tree()[0].mark, "▸");
  p.clickRange("30d");
  assert.equal(p.tree()[0].mark, "▾", "back to the default for the new period");
});

test("Projects tab: cards = cheapest / average / most expensive project (folders as recorded, unattributed excluded)", () => {
  const p = projectsPage();
  const c = p.cards();
  assert.deepEqual(c.min, ["Min cost / project · ~", "$0.25"]);
  assert.deepEqual(c.max, ["Max cost / project · code_p/app", "$20.00"]);
  assert.equal(c.avg[0], "Avg cost / project · 7 projects");
  assert.equal(c.avg[1], `$${((10 + 4 + 20 + 2 + 1 + 3 + 0.25) / 7).toFixed(2)}`);
  const none = projectsPage([PR("2026-10-08", "", 1)]);
  assert.deepEqual(none.cards().min, ["Min cost / project", "—"]);
});

test("Projects tab: chart = the biggest folders split by model, the rest as one '+N more' bar; doughnut = cost by model", () => {
  const many = Array.from({ length: 14 }, (_, i) => PR("2026-10-08", `~/ok/p${String(i).padStart(2, "0")}`, 100 - i));
  const p = projectsPage(many);
  const bar = p.bar();
  assert.equal(bar.data.labels.length, 13);
  assert.equal(bar.data.labels.at(-1), "+2 more");
  assert.equal(bar.data.datasets[0].data.at(-1), +(88 + 87).toFixed(4), "the last bar is the sum of the two smallest projects");
  const title = items => p.barConfig().options.plugins.tooltip.callbacks.title(items);
  assert.equal(title([{ dataIndex: 0 }]), "~/ok/p00");
  assert.equal(title([{ dataIndex: 12 }]), "2 more projects");
  const d = p.doughnut().data;
  assert.equal(d.datasets[0].data.reduce((a, b) => a + b, 0), many.reduce((s, r) => s + r.cost, 0));
});

test("Projects tab: controls — period chips shown (the drop-down waits for a chip other than All); other tabs get the drop-down without chips", () => {
  const p = projectsPage();
  assert.equal(p.periodHidden(), true, "chip All: nothing to choose");
  assert.equal(p.rangeHidden(), false);
  p.clickTab("daily");
  assert.equal(p.periodHidden(), false);
  assert.equal(p.rangeHidden(), true);
  assert.equal(p.lastHeaderHidden(), true);
  assert.equal(p.header(), "Period");
  p.clickTab("today");
  assert.equal(p.periodHidden(), true);
  assert.equal(p.rangeHidden(), true);
});

test("Projects tab: empty period, and no tab at all when the data has no projects", () => {
  const p = projectsPage([PR("2026-01-01", "~/ok/old", 5)]);
  p.clickRange("7d");
  assert.match(p.rows()[0].innerHTML, /No usage in this period\./);
  assert.equal(p.projectsTabHidden() !== true, true);
  const without = openPage([D(TODAY, 1)]);
  assert.equal(without.projectsTabHidden(), true);
});

test("Projects tab: Windows and absolute paths form their own roots; folder names are escaped", () => {
  const p = projectsPage([PR("2026-10-08", "C:\\Users\\me\\app", 3), PR("2026-10-08", "/Volumes/disk/a", 2), PR("2026-10-08", "/Volumes/disk/b", 1), PR("2026-10-08", "~/ok/<img src=x onerror=1>", 0.5)]);
  assert.deepEqual(shape(p).map(s => s.trim()), ["C:/Users/me/app $3.00", "▾/Volumes/disk $3.00", "a $2.00", "b $1.00", "~/ok/&lt;img src=x onerror=1&gt; $0.50"]); // shown escaped (the harness reads the raw HTML)
  const html = p.rows().map(r => r.innerHTML).join("");
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes("&lt;img"));
});

test("Projects tab: a small branch starts collapsed (below 20% of the spend) and opens on click", () => {
  const p = projectsPage([PR("2026-10-08", "~/ok/big", 100), PR("2026-10-08", "~/tools/a", 3), PR("2026-10-08", "~/tools/b", 2)]);
  assert.deepEqual(shape(p), ["~/ok/big $100.00", "▸~/tools $5.00"], "~/tools has two children but only 4.8% of the spend");
  p.clickRow("~/tools");
  assert.deepEqual(shape(p), ["~/ok/big $100.00", "▾~/tools $5.00", "  a $3.00", "  b $2.00"]);
});

test("Projects tab: 7d means today and the six days before it; tomorrow's (skewed) rows are never included", () => {
  const p = projectsPage([PR("2026-10-08", "~/ok/today", 1), PR("2026-10-02", "~/ok/edge-in", 1), PR("2026-10-01", "~/ok/edge-out", 1), PR("2026-10-09", "~/ok/tomorrow", 9)]);
  p.clickRange("7d");
  assert.deepEqual(p.tree().map(r => r.label).sort(), ["edge-in", "today", "~/ok"], "~/ok and its two children; edge-out (8 days back) and tomorrow are out");
  p.clickRange("all");
  assert.ok(!p.tree().some(r => r.label.includes("tomorrow")), "even in 'all time'");
  assert.ok(p.tree().some(r => r.label === "edge-out"), "all time does include the old rows");
  assert.equal(p.rows()[0].innerHTML.match(/<td>([^<]*)<\/td>/)[1], "Total");
  assert.match(p.rows()[0].innerHTML, /\$3\.00/, "1 + 1 + 1, tomorrow's $9 excluded");
});

test("project labels: only a name that collides with another gets longer; the others stay at two parts", () => {
  const p = openPage([D(TODAY, 3)], { projects: [P(TODAY, "~/a/x/app", "claude-sonnet-5", 5), P(TODAY, "~/b/x/app", "claude-sonnet-5", 4), P(TODAY, "~/ok/code", "claude-sonnet-5", 3), P(TODAY, "~/ok/code_p/solo", "claude-sonnet-5", 2)] });
  p.show("today");
  assert.deepEqual(p.bar().data.labels, ["Total", "a/x/app", "b/x/app", "ok/code", "code_p/solo"]);
});

test("Projects tab: the indentation is padding on the first cell, so a wrapped name stays aligned", () => {
  const p = projectsPage();
  const html = p.tree()[2].row.innerHTML; // a depth-2 row
  assert.match(html, /<td title="[^"]*" style="padding-left:46px">/);
  assert.ok(!html.includes("margin-left"));
});

test("Projects tab: a folder's own usage is the FIRST row under it, even when it is smaller than its subfolders", () => {
  const p = projectsPage([PR("2026-10-08", "~/ok/app", 1), PR("2026-10-08", "~/ok/app/big", 50), PR("2026-10-08", "~/ok/app/mid", 20)]);
  assert.deepEqual(shape(p), ["▾~/ok/app $71.00", "  .. (this folder) $1.00", "  big $50.00", "  mid $20.00"]);
});

test("Projects tab: 1d is the same folder tree for today only", () => {
  const p = projectsPage([
    PR("2026-10-08", "~/ok/code/a", 6), PR("2026-10-08", "~/ok/code", 2), PR("2026-10-08", "~/ok/code/b", 1),
    PR("2026-10-07", "~/ok/yesterday", 50), PR("2026-10-09", "~/ok/tomorrow", 70),
  ]);
  p.clickRange("1d");
  assert.equal(p.activeChip(), "1d");
  assert.equal(p.barTitle(), "Cost per project, today (by model)");
  assert.deepEqual(shape(p), ["▾~/ok/code $9.00", "  .. (this folder) $2.00", "  a $6.00", "  b $1.00"]);
  assert.match(p.rows()[0].innerHTML, /\$9\.00/, "the Total row too");
  assert.deepEqual(p.bar().data.labels, ["code/a", "ok/code", "code/b"]);
  assert.equal(p.cards().avg[0], "Avg cost / project · 3 projects");
  p.clickRange("7d");
  assert.deepEqual(shape(p), ["▾~/ok $59.00", "  yesterday $50.00", "  ▸code $9.00"], "7d includes yesterday (and still not tomorrow); code is below 20% of the spend, so it starts closed");
});

test("Projects tab: 1d with nothing used today says so", () => {
  const p = projectsPage([PR("2026-10-07", "~/ok/old", 5)]);
  p.clickRange("1d");
  assert.match(p.rows()[0].innerHTML, /No usage in this period\./);
  assert.deepEqual(p.cards().min, ["Min cost / project", "—"]);
});

// ---- the Time column ----------------------------------------------------------------------------------------
const H = 3600;
const withTime = (days, projects = []) => ({ idleMinutes: 10, days, projects });

test("Time column: hidden when the data has no time; present in every table when it does", () => {
  const none = openPage([D(TODAY, 1)]);
  none.show("daily");
  assert.equal(none.timeHeaderHidden(), true);
  assert.deepEqual(none.timeCells().filter(x => x !== undefined), []);
  const p = openPage([D(TODAY, 1)], { time: withTime([[TODAY, 600]]) });
  for (const view of ["daily", "weekly", "monthly", "today"]) {
    p.show(view);
    assert.equal(p.timeHeaderHidden(), false, view);
    assert.ok(p.timeCells().every(c => c !== undefined), `${view}: every row has a Time cell`);
  }
});

test("Time column: durations read 45m · 3h 12m · 5d 3h, rounded to the minute, <1m for a few seconds", () => {
  const cases = [[0, "0m"], [20, "&lt;1m"], [30, "1m"], [45 * 60, "45m"], [59 * 60 + 40, "1h"], [H, "1h"], [3 * H + 12 * 60, "3h 12m"], [24 * H, "1d"], [25 * H, "1d 1h"], [5 * 24 * H + 3 * H, "5d 3h"], [5 * 24 * H + 30 * 60, "5d 1h"]];
  const rows = cases.map(([, ], i) => D(`2026-09-${String(i + 1).padStart(2, "0")}`, 1));
  const p = openPage(rows, { time: withTime(cases.map(([sec], i) => [`2026-09-${String(i + 1).padStart(2, "0")}`, sec])) });
  p.show("daily");
  const shown = p.timeCells().slice(1).reverse(); // newest first → oldest first
  assert.deepEqual(shown, cases.map(([, text]) => text), "(the < of <1m is HTML-escaped in the cell)");
});

test("Time column: a day without measured time shows —, the Total adds the measured days and says ≥ when some are missing", () => {
  const p = openPage([D("2026-10-06", 1), D("2026-10-07", 1), D("2026-10-08", 1)], { time: withTime([["2026-10-06", H], ["2026-10-08", 30 * 60]]) });
  p.show("daily");
  assert.deepEqual(p.timeCells(), ["≥ 1h 30m", "30m", "—", "1h"]);
  const all = openPage([D("2026-10-07", 1), D("2026-10-08", 1)], { time: withTime([["2026-10-07", H], ["2026-10-08", H]]) });
  all.show("daily");
  assert.equal(all.timeCells()[0], "2h", "no ≥ when every day was measured");
  const nothing = openPage([D("2026-10-08", 1)], { time: withTime([]) });
  nothing.show("daily");
  assert.deepEqual(nothing.timeCells(), ["—", "—"]);
});

test("Time column: weekly and monthly rows add up their days; ≥ marks a period with unmeasured days", () => {
  const rows = [D("2026-10-05", 1), D("2026-10-06", 1), D("2026-10-07", 1), D("2026-09-30", 1)];
  const p = openPage(rows, { time: withTime([["2026-10-05", H], ["2026-10-06", H], ["2026-09-30", 600]]) }); // 10-07 not measured
  p.show("weekly");
  // Sunday-or-Monday week starts aside, the three October days share one week row and 09-30 sits in an earlier one
  assert.ok(p.timeCells().slice(1).includes("≥ 2h"), "the week with an unmeasured day: 1h + 1h, marked ≥");
  assert.ok(p.timeCells().slice(1).includes("10m"));
  p.show("monthly");
  assert.deepEqual(p.timeCells().slice(1), ["≥ 2h", "10m"], "October (2h, one day unmeasured) above September (10m, complete)");
  assert.equal(p.timeCells()[0], "≥ 2h 10m");
});

test("Time column on Today: per project, with — for a project that has no measured time, and the real total", () => {
  const projects = [P(TODAY, "~/ok/a", "claude-sonnet-5", 5), P(TODAY, "~/ok/b", "claude-sonnet-5", 3), P(TODAY, "~/ok/c", "claude-sonnet-5", 1)];
  const time = withTime([[TODAY, 5400]], [[TODAY, "~/ok/a", 3600], [TODAY, "~/ok/b", 3600], ["2026-10-07", "~/ok/c", 99]]);
  const p = openPage([D(TODAY, 9)], { projects, time });
  p.show("today");
  // a and b overlapped: 1h each, but only 1h30m of real time in total (the folder ~/ok adds its children up: 2h); c has time only on another day
  assert.deepEqual(p.timeCells(), ["1h 30m", "2h", "1h", "1h", "—"]);
});

test("Time column on Projects: folders add up their children, the Total is the real time of the period, ≥ when days are unmeasured", () => {
  const rows = [PR("2026-10-07", "~/ok/code/a", 5), PR("2026-10-08", "~/ok/code/b", 3), PR("2026-10-08", "~/ok/code", 1)];
  const time = withTime([["2026-10-07", 2 * H], ["2026-10-08", H]], [["2026-10-07", "~/ok/code/a", 2 * H], ["2026-10-08", "~/ok/code/b", 40 * 60], ["2026-10-08", "~/ok/code", 20 * 60]]);
  const p = openPage([D("2026-10-07", 5), D(TODAY, 4)], { projects: rows, time });
  p.clickTab("projects");
  assert.equal(p.timeCells()[0], "3h", "Total = the two days' real time, 2h + 1h");
  const cells = p.timeCells();
  const t = Object.fromEntries(p.tree().map((r, i) => [r.label, cells[1 + i]]));
  assert.equal(t["~/ok/code"], "3h", "2h + 40m + 20m: the folder adds up what is below it");
  assert.equal(t["a"], "2h");
  assert.equal(t[".. (this folder)"], "20m");
  p.clickRange("1d");
  assert.equal(p.timeCells()[0], "1h", "today only");
  const gap = openPage([D("2026-10-07", 5), D("2026-10-08", 4)], { projects: rows, time: withTime([["2026-10-08", H]], [["2026-10-08", "~/ok/code/b", H]]) });
  gap.clickTab("projects");
  assert.equal(gap.timeCells()[0], "≥ 1h", "10-07 has usage but no measured time");
});

test("Time column: the empty-table messages span all the columns", () => {
  const p = openPage([D(TODAY, 1)], { projects: [], time: withTime([]) });
  p.show("today");
  assert.match(p.rows()[0].innerHTML, /colspan="9"/);
  p.clickTab("projects");
  assert.match(p.rows()[0].innerHTML, /colspan="10"/);
  const noTime = openPage([D(TODAY, 1)], { projects: [] });
  noTime.show("today");
  assert.match(noTime.rows()[0].innerHTML, /colspan="7"/);
});

// ---- the Rate column (Cost ÷ Time) --------------------------------------------------------------------------
test("Rate column: hidden when the data has no time; present in every table when it does", () => {
  const none = openPage([D(TODAY, 1)]);
  none.show("daily");
  assert.equal(none.rateHeaderHidden(), true);
  assert.deepEqual(none.rateCells().filter(x => x !== undefined), []);
  const p = openPage([D(TODAY, 1)], { time: withTime([[TODAY, 600]]) });
  for (const view of ["daily", "weekly", "monthly", "today"]) {
    p.show(view);
    assert.equal(p.rateHeaderHidden(), false, view);
    assert.ok(p.rateCells().every(c => c !== undefined), `${view}: every row has a Rate cell`);
  }
});

test("Rate column: cost per hour of active work; — when there is no time to divide by", () => {
  const rows = [D("2026-10-05", 6), D("2026-10-06", 5), D("2026-10-07", 3), D("2026-10-08", 9)];
  const p = openPage(rows, { time: withTime([["2026-10-05", H], ["2026-10-06", 0], ["2026-10-08", 30 * 60]]) }); // 10-07 not measured, 10-06 measured as 0
  p.show("daily");
  assert.deepEqual(p.rateCells().slice(1), ["$18.00/h", "—", "—", "$6.00/h"], "newest first: $9 / 0.5h, unmeasured, zero seconds, $6 / 1h");
});

test("Rate column: under a minute of time is too little to divide by — shows —, from a minute on it shows the rate", () => {
  const p = openPage([D("2026-10-06", 0.16), D("2026-10-07", 0.16), D("2026-10-08", 0.16)], { time: withTime([["2026-10-06", 5], ["2026-10-07", 59], ["2026-10-08", 60]]) });
  p.show("daily");
  assert.deepEqual(p.rateCells().slice(1), ["$9.60/h", "—", "—"], "newest first: 60 s → $0.16 per minute; 59 s and 5 s → —");
});

test("Rate column: the Total divides only the cost of the measured days by the real time, ~ marks a partly measured period", () => {
  const p = openPage([D("2026-10-06", 6), D("2026-10-07", 3), D("2026-10-08", 9)], { time: withTime([["2026-10-06", H], ["2026-10-08", 30 * 60]]) });
  p.show("daily");
  // $15 spent on the two measured days in 1h30m = $10/h; dividing all $18 would give $12/h
  assert.equal(p.rateCells()[0], "~ $10.00/h");
  const all = openPage([D("2026-10-07", 4), D("2026-10-08", 8)], { time: withTime([["2026-10-07", H], ["2026-10-08", H]]) });
  all.show("daily");
  assert.equal(all.rateCells()[0], "$6.00/h", "no ~ when every day was measured: $12 / 2h");
});

test("Rate column: weekly and monthly rows leave the cost of unmeasured days out", () => {
  const rows = [D("2026-10-05", 10), D("2026-10-06", 20), D("2026-10-07", 100), D("2026-09-30", 3)];
  const p = openPage(rows, { time: withTime([["2026-10-05", H], ["2026-10-06", H], ["2026-09-30", 1800]]) }); // 10-07 ($100) not measured
  p.show("monthly");
  assert.deepEqual(p.rateCells().slice(1), ["~ $15.00/h", "$6.00/h"], "October: $30 over 2h, not $130; September: $3 / 0.5h");
  p.show("weekly");
  assert.ok(p.rateCells().slice(1).includes("~ $15.00/h"));
  assert.equal(p.rateCells()[0], "~ $13.20/h", "$33 over 2h30m");
});

test("Rate column on Today: per project, — for a project without measured time, the Total uses the united time", () => {
  const projects = [P(TODAY, "~/ok/a", "claude-sonnet-5", 5), P(TODAY, "~/ok/b", "claude-sonnet-5", 3), P(TODAY, "~/ok/c", "claude-sonnet-5", 1)];
  const time = withTime([[TODAY, 5400]], [[TODAY, "~/ok/a", 3600], [TODAY, "~/ok/b", 3600], ["2026-10-07", "~/ok/c", 99]]);
  const p = openPage([D(TODAY, 9)], { projects, time });
  p.show("today");
  // a and b overlapped (1h each, 1h30m together): the Total is $9 / 1.5h, not $9 / 2h
  assert.deepEqual(p.rateCells(), ["$6.00/h", "$4.00/h", "$5.00/h", "$3.00/h", "—"], "the folder ~/ok: $8 over 2h");
});

test("Rate column on Projects: folders divide their summed cost by their summed time, the Total by the real time", () => {
  const rows = [PR("2026-10-07", "~/ok/code/a", 5), PR("2026-10-08", "~/ok/code/b", 3), PR("2026-10-08", "~/ok/code", 1)];
  const time = withTime([["2026-10-07", 2 * H], ["2026-10-08", H]], [["2026-10-07", "~/ok/code/a", 2 * H], ["2026-10-08", "~/ok/code/b", 40 * 60], ["2026-10-08", "~/ok/code", 20 * 60]]);
  const p = openPage([D("2026-10-07", 5), D(TODAY, 4)], { projects: rows, time });
  p.clickTab("projects");
  assert.equal(p.rateHeaderHidden(), false);
  assert.equal(p.rateCells()[0], "$3.00/h", "Total: $9 over 3h");
  const cells = p.rateCells();
  const t = Object.fromEntries(p.tree().map((r, i) => [r.label, cells[1 + i]]));
  assert.equal(t["~/ok/code"], "$3.00/h", "$9 over 2h + 40m + 20m");
  assert.equal(t["a"], "$2.50/h");
  assert.equal(t["b"], "$4.50/h", "$3 over 40m");
  assert.equal(t[".. (this folder)"], "$3.00/h", "$1 over 20m");
  p.clickRange("1d");
  assert.equal(p.rateCells()[0], "$4.00/h", "today only: $4 over 1h");
  // 10-07 has usage but no measured time: its $5 stays out of the numerator
  const gap = openPage([D("2026-10-07", 5), D("2026-10-08", 4)], { projects: rows, time: withTime([["2026-10-08", H]], [["2026-10-08", "~/ok/code/b", H]]) });
  gap.clickTab("projects");
  assert.equal(gap.rateCells()[0], "~ $4.00/h", "$4 over 1h, not $9");
  const gapCells = gap.rateCells();
  const g = Object.fromEntries(gap.tree().map((r, i) => [r.label, gapCells[1 + i]]));
  assert.equal(g["a"], "—", "a has no measured time");
  assert.equal(g["b"], "$3.00/h");
  assert.equal(g["~/ok/code"], "$3.00/h", "only b's measured $3 counts, not a's $5 or the folder's own $1 (no time for it)");
  // a project with time on one day and spend on an unmeasured one: only the measured day's spend is divided
  const mixed = openPage([D("2026-10-07", 6), D("2026-10-08", 3)], { projects: [PR("2026-10-07", "~/ok/code/b", 6), PR("2026-10-08", "~/ok/code/b", 3)], time: withTime([["2026-10-08", H]], [["2026-10-08", "~/ok/code/b", H]]) });
  mixed.clickTab("projects");
  assert.equal(mixed.tree()[0].label, "~/ok/code/b");
  assert.equal(mixed.rateCells()[1], "$3.00/h", "$3 of the measured day over 1h, not $9");
});

// ---- compact token counts and rows that stay on one line --------------------------------------------------
test("Token columns: 842 · 1k · 1.4B style, the exact number in the tooltip, rounding never shows 1000k", () => {
  const sizes = [0, 842, 999, 1000, 1049, 1050, 12345, 99949, 99950, 190245, 999499, 999500, 4315998, 1418630336, 2.5e12];
  const projects = sizes.map((n, i) => P(TODAY, `~/ok/p${i}`, "claude-sonnet-5", 1, n, n, n, n));
  const p = openPage([D(TODAY, sizes.length)], { projects });
  p.show("today");
  const cell = i => { const r = p.rows().find(x => x.innerHTML.includes(`>ok/p${i}</td>`) || x.innerHTML.includes(`>p${i}</td>`)); return [...r.innerHTML.matchAll(/<td class="num"([^>]*)>([^<]*)<\/td>/g)].slice(1, 5).map(m => [m[2], m[1]]); };
  const want = ["0", "842", "999", "1k", "1k", "1.1k", "12.3k", "99.9k", "100k", "190k", "999k", "1M", "4.3M", "1.4B", "2.5T"];
  assert.deepEqual(sizes.map((_, i) => cell(i)[0][0]), want);
  assert.deepEqual(cell(13)[0], ["1.4B", ' title="1,418,630,336"'], "hover shows the exact count");
  for (let c = 0; c < 4; c++) assert.equal(cell(13)[c][0], "1.4B", "all four token columns use it");
});

test("Token columns: the Total row is compact too, and so is a period table", () => {
  const p = openPage([{ ...D("2026-10-08", 5), inputTokens: 1234567, outputTokens: 2, cacheCreationTokens: 3000, cacheReadTokens: 78907412 }]);
  p.show("daily");
  for (const row of p.rows()) assert.deepEqual([...row.innerHTML.matchAll(/<td class="num"[^>]*>([^<]*)<\/td>/g)].map(m => m[1]).slice(1), ["1.2M", "2", "3k", "78.9M"]);
});

test("Time, Rate and Last activity never wrap: nowrap on the numeric cells, the date cell and its header", () => {
  assert.match(TEMPLATE, /td\.num, th\.num \{[^}]*white-space: nowrap/);
  assert.match(TEMPLATE, /td\.nowrap, #th-last \{ white-space: nowrap; \}/);
  const p = openPage([D("2026-10-07", 5)], { projects: [PR("2026-10-07", "~/ok/app", 5)] });
  p.clickTab("projects");
  for (const row of p.rows()) assert.match(row.innerHTML, /<td class="nowrap">2026-10-07<\/td>/);
});

// ---- the red average line on the bar chart ----------------------------------------------------------------------
// is the x-axis label of the bar at this index drawn bold (the scriptable `font` of the ticks, as Chart.js calls it)
const boldTick = (p, index) => p.barConfig().options.scales.x.ticks.font({ index }).weight === "bold";
const labelColor = (p, index) => p.barConfig().options.scales.x.ticks.color({ index }); // the ticks' colour is scriptable: the Total label differs
const avgOf = p => p.barConfig().options.plugins.avgLine.value;
const AVG_ROWS = [D("2026-10-06", 2), D("2026-10-07", 4), D("2026-10-08", 6)];

test("Average line: Daily, Weekly and Monthly draw it at the value of the Avg card", () => {
  const p = openPage(AVG_ROWS);
  for (const view of ["daily", "weekly", "monthly"]) {
    p.show(view);
    const card = Number(p.cards().avg[1].slice(1));
    assert.equal(avgOf(p), view === "daily" ? 4 : 12, view); // 4 per day; the three days are one week and one month of 12 each
    assert.equal(avgOf(p).toFixed(2), card.toFixed(2), `${view}: the line equals the card`);
    assert.deepEqual([...p.barConfig().plugins.map(x => x.id)], ["avgLine"]);
  }
});

test("Average line: Today draws it at the Avg card's value, whether the bars are days or projects", () => {
  const plain = openPage([...AVG_ROWS]);
  plain.show("today");
  assert.equal(avgOf(plain), 4, "no project data: the Today bars are days");
  // daily average over the last 30 days = (30 + 6) / 2 = 18, although both of today's projects cost far less
  const byProject = openPage([D("2026-10-07", 30), D(TODAY, 6)], { projects: [P(TODAY, "~/ok/a", "claude-sonnet-5", 4), P(TODAY, "~/ok/b", "claude-sonnet-5", 2)] });
  byProject.show("today");
  assert.match(byProject.todayCards().vs[0], /\$18\.00/);
  assert.equal(byProject.cards().avg[1], "$18.00");
  assert.equal(avgOf(byProject), 18, "the same value as the card, not the average per project");
  assert.ok(byProject.barConfig().options.scales.y.suggestedMax >= 18, "the axis reaches the line even though every bar is lower");
  const noneToday = openPage([D(TODAY, 1)], { projects: [P("2026-10-07", "~/ok/old", "claude-sonnet-5", 1)] });
  noneToday.show("today");
  assert.equal(avgOf(noneToday), 1, "no project used today: the line is still the card's value");
});

test("Average line: the axis is stretched only when there is a line", () => {
  const p = openPage(AVG_ROWS);
  p.show("daily");
  assert.ok(p.barConfig().options.scales.y.suggestedMax >= 4);
  const none = openPage([]);
  none.show("daily");
  assert.equal(none.barConfig().options.scales.y.suggestedMax, undefined);
});

test("Average line: Projects draws it at the average cost per project; nothing to average, no line", () => {
  const p = openPage([D(TODAY, 9)], { projects: [PR(TODAY, "~/ok/a", 6), PR(TODAY, "~/ok/b", 2), PR(TODAY, "", 100)] });
  p.clickTab("projects");
  assert.equal(avgOf(p), 4, "(6 + 2) / 2 named projects; unattributed usage is not a project");
  assert.equal(avgOf(p).toFixed(2), p.cards().avg[1].slice(1));
  const empty = openPage([D(TODAY, 1)], { projects: [] });
  empty.clickTab("projects");
  assert.equal(avgOf(empty), null);
  const none = openPage([]);
  none.show("daily");
  assert.equal(avgOf(none), null);
});

test("Average line: the plugin strokes a red horizontal line across the plot area with an 'Avg $x' label", () => {
  const p = openPage(AVG_ROWS);
  p.show("daily");
  const plugin = p.barConfig().plugins[0];
  const calls = [];
  const rec = name => (...a) => calls.push([name, ...a]);
  const ctx = { save: rec("save"), restore: rec("restore"), beginPath: rec("beginPath"), moveTo: rec("moveTo"), lineTo: rec("lineTo"), stroke: rec("stroke"), setLineDash: rec("setLineDash"), fillText: rec("fillText") };
  const chart = { ctx, chartArea: { left: 40, right: 500, top: 10, bottom: 300 }, scales: { y: { getPixelForValue: v => 300 - v * 10 } } };
  plugin.afterDatasetsDraw(chart, {}, { value: 4 });
  assert.deepEqual(calls.filter(c => c[0] === "moveTo" || c[0] === "lineTo"), [["moveTo", 40, 260], ["lineTo", 500, 260]]);
  assert.match(ctx.strokeStyle, /^#e5484d$/i);
  assert.equal(ctx.lineWidth, 1);
  assert.deepEqual(calls.filter(c => c[0] === "setLineDash").map(c => [...c[1]]), [[6, 4], []], "dashed for the line, solid again for the label");
  assert.ok(calls.findIndex(c => c[0] === "setLineDash") < calls.findIndex(c => c[0] === "stroke"), "the dash is set before stroking");
  assert.deepEqual(calls.find(c => c[0] === "fillText"), ["fillText", "Avg $4.00", 496, 257]);
  assert.match(ctx.font, /\b9px\b/, "a small label");

  assert.ok(calls.some(c => c[0] === "stroke"));
  // nothing drawn without a value, or when the value falls outside the plot area
  for (const opts of [{ value: null }, undefined, { value: 40 }]) {
    const before = calls.length;
    plugin.afterDatasetsDraw(chart, {}, opts);
    assert.equal(calls.length, before, JSON.stringify(opts));
  }
});

test("Today by project: the Total bar is the first one and equals the sum of the projects, so it can be read against the average line", () => {
  const p = openPage([D("2026-10-07", 30), D(TODAY, 6)], { projects: [P(TODAY, "~/ok/a", "claude-sonnet-5", 4), P(TODAY, "~/ok/b", "claude-opus-5", 2)] });
  p.show("today");
  const bar = p.bar();
  assert.deepEqual(bar.data.labels, ["Total", "ok/a", "ok/b"]);
  const stack = i => bar.data.datasets.reduce((s, d) => s + d.data[i], 0);
  assert.deepEqual([stack(0), stack(1), stack(2)], [6, 4, 2]);
  assert.equal(avgOf(p), 18, "the line is the daily average the Total bar is compared with");
  assert.deepEqual([0, 1, 2].map(i => boldTick(p, i)), [true, false, false], "only the Total label is bold, like the Total row of the tables");
  assert.notEqual(labelColor(p, 0), labelColor(p, 1), "and brighter than the project labels");
  assert.equal(labelColor(p, 1), labelColor(p, 2));
  assert.equal(p.rows()[0].className, "total", "the table's Total row is still the first row");
  const empty = openPage([D(TODAY, 1)], { projects: [] });
  empty.show("today");
  assert.deepEqual([...empty.bar().data.labels], [], "no usage today: no Total bar either");
  const days = openPage(AVG_ROWS);
  days.show("today");
  assert.ok(!days.bar().data.labels.includes("Total"), "without project data the bars are days, no Total bar");
});

// ---- the generation time in the sub-line ------------------------------------------------------------------------
test("Generated at: local date and time with the zone offset, not a UTC ISO string", () => {
  const was = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone; // a named zone: on Windows `delete process.env.TZ` does not bring the old one back, and the tests after this one would run in Kyiv
  const stamp = tz => { process.env.TZ = tz; return openPage([D(TODAY, 1)], { generatedAt: "2026-10-08T22:28:52.087Z" }).subText().split(" · ")[0]; };
  try {
    assert.equal(stamp("Europe/Kyiv"), "Generated at 2026-10-09 01:28:52 GMT+3", "the day rolls over with the offset");
    assert.equal(stamp("America/Los_Angeles"), "Generated at 2026-10-08 15:28:52 GMT-7");
    assert.equal(stamp("Asia/Kolkata"), "Generated at 2026-10-09 03:58:52 GMT+5:30", "half-hour offsets keep their minutes");
    assert.equal(stamp("UTC"), "Generated at 2026-10-08 22:28:52 GMT");
    assert.doesNotMatch(stamp("Europe/Kyiv"), /\dT\d|\.\d{3}Z/, "no ISO separator, no milliseconds, no Z");
    process.env.TZ = "Europe/Kyiv";
    assert.match(openPage([D(TODAY, 1)], { generatedAt: "garbage" }).subText(), /^Generated at garbage/, "an unreadable stamp is shown as is");
  } finally {
    process.env.TZ = was;
  }
});

// ---- privacy mode (the eye) -------------------------------------------------------------------------------------
const SECRETS = ["ccusage-ui-dashboard_wrap", "terraform-config", "acme", "bob", "solo"];
const privacyRows = () => [
  P(TODAY, "~/ok/code_p/ccusage-ui-dashboard_wrap/ccusage-ui-dashboard", "claude-sonnet-5", 5),
  P(TODAY, "~/ok/code/terraform-config", "claude-sonnet-5", 3),
  P(TODAY, "/srv/acme/solo", "claude-sonnet-5", 2),
  P(TODAY, "C:\\Users\\bob\\app", "claude-sonnet-5", 1.5),
  P(TODAY, "~", "claude-sonnet-5", 1),
  P(TODAY, "", "claude-sonnet-5", 0.5),
];
const leaks = p => SECRETS.filter(w => p.visibleText().includes(w));

test("Privacy: the eye is next to the theme toggle, open by default, and nothing is hidden", () => {
  const p = openPage([D(TODAY, 13)], { projects: privacyRows() });
  p.show("today");
  assert.deepEqual(p.privacyButton(), { hidden: false, on: false, pressed: "false", title: "Hide project names", label: "Hide project names", eye: "", eyeOff: "none" });
  assert.ok(leaks(p).length > 0, "names are visible");
  assert.match(TEMPLATE, /<div class="header-actions">\s*<select id="agent-select"[^>]*><\/select>\s*<button id="privacy-toggle"[\s\S]*?<button id="theme-toggle"/, "markup order: AI tool, eye, theme toggle, in one group");
});

test("Privacy: Today by project — the closed eye masks every segment in the table, titles, chart and tooltip; Total and (unattributed) stay", () => {
  const p = openPage([D(TODAY, 13)], { projects: privacyRows() });
  p.show("today");
  p.clickPrivacy();
  assert.deepEqual(p.privacyButton(), { hidden: false, on: true, pressed: "true", title: "Show project names", label: "Show project names", eye: "none", eyeOff: "" });
  assert.deepEqual(leaks(p), [], "no project name is left anywhere");
  assert.deepEqual([...p.bar().data.labels], ["Total", "****/****", "****/****", "****/****", "****/****", "~", "(unattributed)"]);
  assert.deepEqual(p.treeTitles(), ["~/****", "~/****/****/****/****", "~/****/****/****", "/****/****/****", "C:\\****\\****\\****", "~", ""], "the hover path is masked per segment; ~ is not a name");
  const html = p.rows()[1].innerHTML;
  assert.match(html, /\$8\.00/, "the numbers are untouched (the folder ~/ok adds up its two projects)");
  const title = items => p.barConfig().options.plugins.tooltip.callbacks.title(items);
  assert.equal(title([{ dataIndex: 1, label: "x" }]), "~/****/****/****/****");
  assert.equal(title([{ dataIndex: 2, label: "x" }]), "~/****/****/****");
  assert.equal(title([{ dataIndex: 0, label: "Total" }]), "Total (all projects)");
  p.clickPrivacy();
  assert.deepEqual(p.privacyButton().on, false);
  assert.ok(leaks(p).length > 0, "the open eye brings the names back");
  assert.deepEqual([...p.bar().data.labels].slice(0, 2), ["Total", "ccusage-ui-dashboard_wrap/ccusage-ui-dashboard"]);
});

test("Privacy: Projects tab — tree labels, hover paths, cards and bars are masked, the structure and the numbers stay", () => {
  const rows = [PR(TODAY, "~/ok/code/terraform-config", 9), PR(TODAY, "~/ok/code", 4), PR(TODAY, "~/ok/acme/solo", 3), PR(TODAY, "", 1)];
  const p = openPage([D(TODAY, 17)], { projects: rows });
  p.clickTab("projects");
  const plain = p.tree().map(r => [r.label, r.cost, r.depth]);
  p.clickPrivacy();
  assert.deepEqual(leaks(p), []);
  const masked = p.tree().map(r => [r.label, r.cost, r.depth]);
  assert.deepEqual(masked.map(r => r[1]), plain.map(r => r[1]), "same costs");
  assert.deepEqual(masked.map(r => r[2]), plain.map(r => r[2]), "same indentation");
  assert.deepEqual(masked.map(r => r[0]), plain.map(([label]) => (label === ".. (this folder)" || label === "(unattributed)" ? label : label.replace(/[^/]+/g, seg => (seg === "~" ? seg : "****")))));
  assert.ok(masked.some(r => r[0] === ".. (this folder)"), "the structural label stays");
  assert.match(p.cards().min[0], /^Min cost \/ project · \*\*\*\*\/\*\*\*\*$/);
  assert.match(p.cards().max[0], /\*\*\*\*/);
  assert.ok(p.tree().every(r => !/terraform|acme|solo/.test(r.row.innerHTML)), "not even in the title attributes");
  // clicking a row still expands / collapses it while the names are hidden
  const before = p.tree().length;
  const folder = p.tree().find(r => r.mark === "▾" || r.mark === "▸");
  p.clickRow(folder.label);
  assert.notEqual(p.tree().length, before);
  assert.deepEqual(leaks(p), []);
});

test("Privacy: the '+N more' bar keeps its label; the choice survives a tab switch; Daily has no names to hide", () => {
  const many = Array.from({ length: 14 }, (_, i) => PR(TODAY, `~/ok/secret${String(i).padStart(2, "0")}`, 100 - i));
  const p = openPage([D(TODAY, 1000)], { projects: many });
  p.clickTab("projects");
  p.clickPrivacy();
  assert.equal([...p.bar().data.labels].at(-1), "+2 more");
  assert.equal(p.visibleText().includes("secret"), false);
  p.clickTab("today");
  assert.equal(p.visibleText().includes("secret"), false, "still hidden after switching tabs");
  assert.equal(p.privacyButton().on, true);
  p.clickTab("daily");
  assert.equal(p.rows().length > 1, true);
  p.clickTab("projects");
  assert.equal(p.visibleText().includes("secret"), false);
});

test("Privacy: the eye is hidden when the page has no project data, and every page starts with the names shown", () => {
  const none = openPage([D(TODAY, 1)]);
  none.show("today");
  assert.equal(none.privacyButton().hidden, true);
  const fresh = openPage([D(TODAY, 1)], { projects: privacyRows() });
  assert.equal(fresh.privacyButton().on, false, "the choice is not remembered between pages");
});

// ---- theme storage key (renamed with the package) ------------------------------------------------------------------
test("Theme: saved under ai-usage-cost-theme; a choice stored under the old ccusage-theme key is still honoured", () => {
  const stored = {};
  const p = openPage([D(TODAY, 1)], { storage: stored });
  assert.deepEqual(Object.keys(stored), ["ai-usage-cost-theme"], "the default theme is written under the new key only");
  assert.equal(stored["ai-usage-cost-theme"], "dark");
  const migrated = openPage([D(TODAY, 1)], { storage: { "ccusage-theme": "light" } });
  assert.equal(migrated.theme(), "light", "the old key is read");
  const both = openPage([D(TODAY, 1)], { storage: { "ccusage-theme": "light", "ai-usage-cost-theme": "dark" } });
  assert.equal(both.theme(), "dark", "the new key wins");
  assert.ok(p);
});

// ---- the prompt cache strip --------------------------------------------------------------------------------------
test("Cache strip: hit rate = cache reads / (input + cache writes + cache reads), tokens served from cache, saving", () => {
  // every classic row: input 10, cache write 30, cache read 40
  const p = openPage([D("2026-10-06", 1), D("2026-10-07", 1)], { saved: [["2026-10-06", 1.25], ["2026-10-07", 0.5]] });
  p.show("daily");
  assert.deepEqual(p.cache(), { rate: "50.0%", served: "80", saved: "$1.75" }, "80 / (20 + 60 + 80); two days of 40 read tokens; 1.25 + 0.5");
  p.show("monthly");
  assert.deepEqual(p.cache(), { rate: "50.0%", served: "80", saved: "$1.75" }, "periods add up the same rows");
  p.show("weekly");
  assert.equal(p.cache().saved, "$1.75");
});

test("Cache strip: a cache that cost more than it saved is shown as a negative amount; no usage → dashes", () => {
  const p = openPage([D("2026-10-07", 1)], { saved: [["2026-10-07", -1.2]] });
  p.show("daily");
  assert.equal(p.cache().saved, "−$1.20");
  const empty = openPage([]);
  empty.show("daily");
  assert.deepEqual(empty.cache(), { rate: "—", served: "—", saved: "—" });
});

test("Cache strip: without a price table (ccusage source) the rate is still shown but the saving is not invented", () => {
  const p = openPage([D("2026-10-07", 1)]); // no cacheSaved on the row
  p.show("daily");
  assert.deepEqual(p.cache(), { rate: "50.0%", served: "40", saved: "—" });
});

test("Cache strip: compact numbers for big counts", () => {
  const p = openPage([{ ...D("2026-10-07", 1), cacheReadTokens: 1_418_630_336, inputTokens: 0, cacheCreationTokens: 0 }], { saved: [["2026-10-07", 1] ] });
  p.show("daily");
  assert.deepEqual(p.cache(), { rate: "100.0%", served: "1.4B", saved: "$1.00" });
});

test("Cache strip on Today by project and on Projects: built from the project rows and their saving", () => {
  // P(): input 100, cache write 300, cache read 400 → 400 / 800
  const rows = [{ ...P(TODAY, "~/ok/a", "claude-sonnet-5", 5), saved: 0.75 }, { ...P(TODAY, "~/ok/b", "claude-sonnet-5", 3), saved: 0.25 }, { ...P("2026-09-20", "~/ok/old", "claude-sonnet-5", 2, 100, 200, 300, 1000), saved: 4 }];
  const p = openPage([D(TODAY, 8), D("2026-09-20", 2)], { projects: rows });
  p.show("today");
  assert.deepEqual(p.cache(), { rate: "50.0%", served: "800", saved: "$1.00" });
  p.clickTab("projects");
  assert.deepEqual(p.cache(), { rate: "60.0%", served: "1.8k", saved: "$5.00" }, "all time adds the old project: 1800 read / (300 + 900 + 1800)");
  p.clickRange("1d");
  assert.deepEqual(p.cache(), { rate: "50.0%", served: "800", saved: "$1.00" }, "the period chip narrows the strip too");
  const none = openPage([D(TODAY, 8)], { projects: [P("2026-09-01", "~/ok/old", "claude-sonnet-5", 1)] });
  none.clickTab("projects");
  none.clickRange("1d");
  assert.deepEqual(none.cache(), { rate: "—", served: "—", saved: "—" }, "nothing in the chosen period");
});

test("Cache strip: markup and tooltips explain the definitions", () => {
  assert.match(TEMPLATE, /id="cache-strip"/);
  assert.match(TEMPLATE, /title="Share of the input-side tokens[^"]*"/);
  assert.match(TEMPLATE, /title="Estimate at today's prices[^"]*"/);
});

// ---- the Sessions tab ---------------------------------------------------------------------------------------------
const ms = (month, day, hour = 12) => new Date(2026, month - 1, day, hour).getTime(); // local, like the page
// row = [branch, model, subagent, input, output, cacheWrite, cacheRead, cacheWrite1h, thinking, cost, cacheSaved]
const SR = (branch, cost, over = []) => [branch, "claude-sonnet-5", 0, 1000, 2000, 3000, 4000, 0, 500, cost, 1, ...over];
const S = (id, over = {}) => ({ id, title: "", project: "~/ok/app", t0: ms(10, 8, 9), t1: ms(10, 8), seconds: 0, prs: [], rows: [SR("main", 1)], ...over });
const SESSIONS = () => [
  S("aaaaaaaa-1", { title: "Fix login", seconds: 3600, prs: [["acme/web", 12]], rows: [["feature/login", "claude-sonnet-5", 0, 1000, 2000, 3000, 4000, 0, 500, 6, 1], ["feature/login", "claude-sonnet-5", 1, 100, 200, 300, 400, 0, 50, 2, 0.5]] }),
  S("bbbbbbbb-1", { project: "~/ok/lib", t1: ms(10, 7), seconds: 0, rows: [["main", "claude-opus-5", 0, 10, 20, 30, 40, 0, 0, 3, 0.1]] }),
  S("cccccccc-1", { title: "Docs", t0: ms(9, 20, 9), t1: ms(9, 20), seconds: 7200, prs: [["acme/web", 12], ["acme/api", 3]], rows: [["feature/login", "claude-sonnet-5", 0, 1, 1, 1, 1, 0, 1, 1, 0], ["main", "claude-sonnet-5", 0, 2, 2, 2, 2, 0, 2, 4, 0]] }),
];
const sessionsPage = (sessions = SESSIONS(), opts = {}) => { const p = openPage([D(TODAY, 1)], { sessions, time: withTime([]), ...opts }); p.clickTab("sessions"); return p; };
const costs = p => p.tableRows().map(r => r.nums[0]);
const labels = p => p.tableRows().map(r => r.label);

test("Sessions tab: shown only when the page has sessions; the eye also works with sessions alone", () => {
  assert.equal(openPage([D(TODAY, 1)], { sessions: SESSIONS() }).sessionsTabHidden(), false);
  assert.equal(openPage([D(TODAY, 1)], { sessions: [] }).sessionsTabHidden(), true);
  assert.equal(openPage([D(TODAY, 1)]).sessionsTabHidden(), true);
  assert.equal(openPage([D(TODAY, 1)], { sessions: SESSIONS() }).privacyButton().hidden, false, "names to hide: titles, branches");
  assert.equal(openPage([D(TODAY, 1)]).privacyButton().hidden, true);
});

test("Sessions tab: one row per session, the most recently active first, with its title (or a short id), cost, time and rate; the Total adds the costs but not the time", () => {
  const p = sessionsPage();
  assert.equal(p.header(), "Session");
  assert.deepEqual(labels(p), ["Total", "Fix login", "(untitled) bbbbbbbb", "Docs"], "newest first: 10-08, 10-07, 09-20 — not by cost");
  assert.deepEqual(costs(p), ["$16.00", "$8.00", "$3.00", "$5.00"]);
  const t = p.tableRows();
  assert.deepEqual(t.map(r => r.nums.slice(5)), [["—", "—"], ["1h", "$8.00/h"], ["—", "—"], ["2h", "$2.50/h"]], "sessions overlap in time: no total; a session without measured time shows —");
  assert.deepEqual(t.map(r => r.last), ["2026-10-08", "2026-10-08", "2026-10-07", "2026-09-20"], "last activity, descending; the Total shows the latest");
  assert.equal(t[1].title, "~/ok/app · feature/login · aaaaaaaa · acme/web#12", "hover: project, branches, id, pull requests");
  assert.equal(t[2].title, "~/ok/lib · main · bbbbbbbb");
  assert.equal(p.rangeHidden(), false);
  assert.equal(p.lastHeaderHidden(), false);
  assert.equal(p.periodHidden(), true, "chip All");
});

test("Sessions tab: the period chips use the day of a session's LAST message and count the whole session", () => {
  const p = sessionsPage();
  p.clickRange("7d");
  assert.deepEqual(labels(p), ["Total", "Fix login", "(untitled) bbbbbbbb"], "the September session is out");
  assert.equal(costs(p)[0], "$11.00");
  assert.equal(p.header(), "Session", "a chip on this tab re-renders this tab, not Projects");
  p.clickRange("1d");
  assert.deepEqual(labels(p), ["Total", "Fix login"]);
  p.clickRange("30d");
  assert.deepEqual(labels(p), ["Total", "Fix login", "(untitled) bbbbbbbb", "Docs"], "09-20 is within 30 days of 10-08");
  assert.equal(p.barTitle(), "Cost per session, last 30 days (by model)");
  const none = sessionsPage([S("x", { t1: ms(8, 1) })]);
  none.clickRange("1d");
  assert.match(none.rows()[0].innerHTML, /No sessions in this period\./);
  assert.match(none.rows()[0].innerHTML, /colspan="10"/, "all columns: 7 + Time + Rate + Last activity");
  assert.deepEqual(none.cards().avg, ["Avg cost / session", "—"]);
  assert.deepEqual(none.sessionStrip(), { count: "0", side: "—", think: "—" });
});

test("Sessions tab: no Session / Branch / PR switch — one row per session, the branch and the PR count are labels under the title", () => {
  assert.doesNotMatch(TEMPLATE, /data-group=|id="group-by"|gchip/, "the switch is gone from the page");
  const p = sessionsPage();
  assert.deepEqual(p.tableRows().map(r => r.note), ["", "feature/login · 1 PR", "main", "feature/login +1 · 2 PRs"], "Fix login: one branch, one PR; the untitled one: main only; Docs: two branches, two PRs");
  assert.deepEqual(labels(p), ["Total", "Fix login", "(untitled) bbbbbbbb", "Docs"], "the label itself is unchanged by the note");
  const detached = sessionsPage([S("d", { title: "No branch", rows: [SR("HEAD", 3), SR("", 1)] })]);
  assert.equal(detached.tableRows()[1].note, "", "HEAD (nothing checked out) and an empty branch are not branches: no label");
  assert.equal(detached.tableRows()[1].title, "~/ok/app · (detached HEAD) · d", "but the hover still says so (an empty branch is simply left out)");
  assert.equal(sessionsPage([S("one", { rows: [SR("solo", 1)] })]).cards().avg[0], "Avg cost / session · 1 session", "singular");
});

test("Sessions tab: a session that linked many pull requests is still ONE row and its cost counts once (no PR grouping to multiply it)", () => {
  const prs = Array.from({ length: 23 }, (_, i) => ["acme/web", 100 + i]);
  const p = sessionsPage([S("big", { title: "Release train", prs, rows: [SR("main", 171)] }), S("small", { title: "Small", rows: [SR("main", 4)] })]);
  assert.deepEqual(costs(p), ["$175.00", "$171.00", "$4.00"], "$171 once, not 23 times");
  assert.equal(p.tableRows()[1].note, "main · 23 PRs");
  assert.match(p.tableRows()[1].title, /acme\/web#100, acme\/web#101/, "the hover lists them");
  assert.equal(sessionsPage([S("one", { prs: [["a/b", 1]] })]).tableRows()[1].note, "main · 1 PR", "singular");
});

test("Sessions tab: cards, chart and average line; the chart shows the 12 biggest rows and says so, with no summed '+N more' bar", () => {
  const p = sessionsPage();
  assert.deepEqual(p.cards().min, ["Min cost / session · (untitled) bbbbbbbb", "$3.00"]);
  assert.deepEqual(p.cards().avg, ["Avg cost / session · 3 sessions", "$5.33"]);
  assert.deepEqual(p.cards().max, ["Max cost / session · Fix login", "$8.00"]);
  assert.deepEqual([...p.bar().data.labels], ["Fix login", "Docs", "(untitled) bbbbbbbb"]);
  assert.equal(p.barConfig().options.plugins.avgLine.value, 16 / 3);
  assert.equal(p.barTitle(), "Cost per session, all time (by model)", "nothing is cut: no remark");
  const many = sessionsPage(Array.from({ length: 14 }, (_, i) => S(`s${String(i).padStart(2, "0")}`, { title: `T${i}`, rows: [SR("main", 100 - i)] })));
  assert.deepEqual([...many.bar().data.labels], Array.from({ length: 12 }, (_, i) => `T${i}`), "the twelve biggest, in order, and no merged bar");
  assert.equal(many.barTitle(), "Cost per session, all time — the 12 biggest of 14 (by model)");
  const exactly = sessionsPage(Array.from({ length: 12 }, (_, i) => S(`e${i}`, { title: `E${i}`, rows: [SR("main", 50 - i)] })));
  assert.equal(exactly.barTitle(), "Cost per session, all time (by model)", "twelve rows all fit: no remark");
  assert.equal([...exactly.bar().data.labels].length, 12);
  assert.equal(many.cards().avg[0], "Avg cost / session · 14 sessions", "the cards still cover every row");
  assert.equal(many.barConfig().options.plugins.avgLine.value, (100 + 99 + 98 + 97 + 96 + 95 + 94 + 93 + 92 + 91 + 90 + 89 + 88 + 87) / 14, "so does the average line");
  assert.equal(many.tableRows().length, 15, "and the table lists all of them (Total + 14)");
  const doughnut = p.doughnut().data;
  assert.deepEqual(Object.fromEntries(doughnut.labels.map((l, i) => [l, doughnut.datasets[0].data[i]])), { "sonnet-5": 13, "opus-5": 3 }, "cost share by model over the period's sessions");
});

test("Sessions tab: strip with the number of sessions, the subagent share of the cost and the thinking share of the output; the cache strip counts the sessions too", () => {
  const p = sessionsPage();
  assert.deepEqual(p.sessionStrip(), { count: "3", side: "12.5%", think: "24.9%" }, "2 of 16 dollars by a subagent; 553 of 2223 output tokens were thinking");
  assert.equal(p.sessionStripHidden(), false);
  assert.deepEqual(p.cache(), { rate: "50.0%", served: "4.4k", saved: "$1.60" });
  p.clickRange("1d");
  assert.deepEqual(p.sessionStrip(), { count: "1", side: "25.0%", think: "25.0%" }, "A alone: subagent $2 of $8; 550 of 2200");
  p.clickTab("daily");
  assert.equal(p.sessionStripHidden(), true);
  assert.equal(p.rangeHidden(), true);
  p.clickTab("sessions");
  assert.equal(p.sessionStripHidden(), false);
});

test("Sessions tab: without active time the Time and Rate columns are not there", () => {
  const p = openPage([D(TODAY, 1)], { sessions: SESSIONS() });
  p.clickTab("sessions");
  assert.deepEqual(p.tableRows()[1].nums.length, 5, "cost + four token columns");
  assert.equal(p.timeHeaderHidden(), true);
});

test("Privacy: titles, branches and pull request repositories are masked on the Sessions tab (in the title, the note and the hover); the structure and the numbers stay", () => {
  const p = sessionsPage();
  p.clickPrivacy();
  const secrets = ["Fix login", "Docs", "acme", "feature/login", "ok/app", "ok/lib"];
  const everything = () => JSON.stringify([p.tableRows().map(r => r.html), p.bar().data.labels, p.barConfig().options.plugins.tooltip.callbacks.title([0, 1, 2].map(i => ({ dataIndex: i, label: "x" }))), p.cards()]);
  for (const w of secrets) assert.ok(!everything().includes(w), `${w} is visible`);
  assert.deepEqual(labels(p), ["Total", "****", "(untitled) bbbbbbbb", "****"], "an untitled session has nothing to hide");
  assert.deepEqual(costs(p), ["$16.00", "$8.00", "$3.00", "$5.00"]);
  assert.equal(p.tableRows()[1].title, "~/****/**** · **** · aaaaaaaa · ****#12");
  assert.deepEqual(p.tableRows().map(r => r.note), ["", "**** · 1 PR", "****", "**** +1 · 2 PRs"], "the branch is hidden, how many PRs there are is not");
  p.clickPrivacy();
  assert.deepEqual([labels(p)[1], labels(p)[3]], ["Fix login", "Docs"], "the open eye brings the titles back");
  assert.equal(p.tableRows()[1].note, "feature/login · 1 PR");
  assert.equal(p.tableRows()[1].title, "~/ok/app · feature/login · aaaaaaaa · acme/web#12");
});

// ---- the divider between the time tabs and the Projects / Sessions tabs ---------------------------------------------
test("Tabs: a divider sits between Monthly and Projects — time views on the left, views by what the money went to on the right", () => {
  const order = [...TEMPLATE.matchAll(/<button class="tab[^"]*"[^>]*data-view="(\w+)"|<span class="tab-sep"/g)].map(m => m[1] ?? "|");
  assert.deepEqual(order, ["today", "daily", "weekly", "monthly", "|", "projects", "sessions"]);
  assert.match(TEMPLATE, /<span class="tab-sep" id="tab-sep" aria-hidden="true">/, "decoration only: hidden from assistive technology, not a tab");
  assert.match(TEMPLATE, /\.tab-sep \{[^}]*width: 1px;[^}]*background: var\(--border\)/);
});

test("Tabs: the divider is shown when Projects or Sessions exists and hidden when neither does", () => {
  assert.equal(openPage([D(TODAY, 1)], { projects: [P(TODAY, "~/ok/a", "claude-sonnet-5", 1)] }).tabSepHidden(), false, "Projects only");
  assert.equal(openPage([D(TODAY, 1)], { sessions: SESSIONS() }).tabSepHidden(), false, "Sessions only");
  assert.equal(openPage([D(TODAY, 1)], { projects: [P(TODAY, "~/ok/a", "claude-sonnet-5", 1)], sessions: SESSIONS() }).tabSepHidden(), false);
  assert.equal(openPage([D(TODAY, 1)]).tabSepHidden(), true, "nothing to the right of it");
  assert.equal(openPage([D(TODAY, 1)], { sessions: [] }).tabSepHidden(), true, "an empty sessions list is no tab");
});

test("Average line: the label is the plain word 'Avg' plus the amount on EVERY tab — never 'Avg / project', 'Avg / session' or the like", () => {
  const draw = p => {
    const cfg = p.barConfig();
    const texts = [];
    const ctx = { save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, setLineDash() {}, fillText: t => texts.push(t) };
    cfg.plugins[0].afterDatasetsDraw({ ctx, chartArea: { left: 0, right: 100, top: 0, bottom: 100 }, scales: { y: { getPixelForValue: () => 50 } } }, {}, cfg.options.plugins.avgLine);
    return { texts, options: cfg.options.plugins.avgLine };
  };
  const cases = {
    daily: () => { const p = openPage(AVG_ROWS); p.show("daily"); return p; },
    "today (days)": () => { const p = openPage(AVG_ROWS); p.show("today"); return p; },
    "today by project": () => { const p = openPage([D(TODAY, 6)], { projects: [P(TODAY, "~/ok/a", "claude-sonnet-5", 6)] }); p.show("today"); return p; },
    projects: () => { const p = openPage([D(TODAY, 6)], { projects: [PR(TODAY, "~/ok/a", 6), PR(TODAY, "~/ok/b", 2)] }); p.clickTab("projects"); return p; },
    sessions: () => sessionsPage(),
  };
  for (const [name, make] of Object.entries(cases)) {
    const { texts, options } = draw(make());
    assert.equal(texts.length, 1, name);
    assert.match(texts[0], /^Avg \$\d+\.\d\d$/, `${name}: "${texts[0]}"`);
    assert.deepEqual(Object.keys(options), ["value"], `${name}: no per-tab label option is left`);
  }
});

test("Sessions tab: the table is ordered by the moment of the last message (newest first, the time of day counts); the chart still shows the most expensive", () => {
  const sessions = [
    S("old-big", { title: "Old but expensive", t1: ms(10, 1, 9), rows: [SR("main", 90)] }),
    S("new-small", { title: "New and cheap", t1: ms(10, 8, 15), rows: [SR("main", 1)] }),
    S("same-day-early", { title: "Same day, earlier", t1: ms(10, 8, 9), rows: [SR("main", 50)] }),
    S("same-day-late", { title: "Same day, later", t1: ms(10, 8, 14), rows: [SR("main", 2)] }),
    S("tie-a", { title: "Tie A", t1: ms(10, 5, 12), rows: [SR("main", 5)] }),
    S("tie-b", { title: "Tie B", t1: ms(10, 5, 12), rows: [SR("main", 7)] }),
  ];
  const p = sessionsPage(sessions);
  assert.deepEqual(labels(p).slice(1), ["New and cheap", "Same day, later", "Same day, earlier", "Tie B", "Tie A", "Old but expensive"], "10-08 15:00, 14:00, 09:00, then the 10-05 tie (dearer first), then 10-01");
  assert.deepEqual([...p.bar().data.labels], ["Old but expensive", "Same day, earlier", "Tie B", "Tie A", "Same day, later", "New and cheap"], "the chart: by cost");
  p.clickRange("7d");
  assert.deepEqual(labels(p).slice(1), ["New and cheap", "Same day, later", "Same day, earlier", "Tie B", "Tie A"], "the order survives a period change");
  p.clickPrivacy();
  assert.deepEqual(p.tableRows().slice(1).map(r => r.last), ["2026-10-08", "2026-10-08", "2026-10-08", "2026-10-05", "2026-10-05"], "and masking titles does not reorder anything");
});

// ---- several AI tools (agents): heading, drop-down, switching ------------------------------------------------------
const ALL_CAPS = { cache: true, time: true, projects: true, sessions: true, subagents: true, thinking: true };
const NO_CAPS = { cache: true, time: false, projects: false, sessions: false, subagents: false, thinking: false };
const CLAUDE = { id: "claude", label: "Claude Code", capabilities: ALL_CAPS };
const GEMINI = { id: "gemini", label: "Google Gemini", capabilities: NO_CAPS };
// the data of an agent that sits under `more`: periods built the way build.mjs does
const moreOf = (rows, extra = {}) => { const periods = buildPeriods(normalizeDaily({ daily: rows }), { weekStart: "monday" }); return { daily: periods.daily, weekly: periods.weekly, monthly: periods.monthly, projects: null, time: null, sessions: null, ...extra }; };
const twoAgents = (opts = {}) => openPage([D(TODAY, 10)], {
  projects: [P(TODAY, "~/ok/a", "claude-sonnet-5", 10)], sessions: SESSIONS(), time: withTime([[TODAY, 3600]]),
  agents: [CLAUDE, GEMINI], more: { gemini: moreOf([D("2025-12-30", 70), D(TODAY, 7)]) }, ...opts,
});

test("Agents: the heading is '<tool> AI Usage Dashboard' and the drop-down is hidden while there is one tool", () => {
  const p = openPage([D(TODAY, 1)]);
  assert.deepEqual(p.heading(), { h1: "Claude Code AI Usage Dashboard", title: "Claude Code AI Usage Dashboard" }, "a payload without an agent list still says which tool it is");
  assert.equal(p.agentSelect().hidden, true);
  const gem = openPage([D(TODAY, 1)], { agents: [GEMINI] });
  assert.equal(gem.heading().h1, "Google Gemini AI Usage Dashboard");
  assert.equal(gem.agentSelect().hidden, true);
  assert.doesNotMatch(TEMPLATE, /__USER_NAME__/);
  assert.match(TEMPLATE, /<h1 id="page-title">AI Usage Dashboard<\/h1>/, "the static text, before the script names the tool");
});

test("Agents: with several tools the drop-down lists them in order and switching changes the heading, the numbers and the chart", () => {
  const p = twoAgents();
  assert.deepEqual(p.agentSelect(), { hidden: false, value: "claude", options: [["claude", "Claude Code"], ["gemini", "Google Gemini"]] });
  assert.equal(p.heading().h1, "Claude Code AI Usage Dashboard");
  p.clickTab("daily");
  assert.equal(p.totalCost(), "$10.00");
  p.chooseAgent("gemini");
  assert.deepEqual(p.heading(), { h1: "Google Gemini AI Usage Dashboard", title: "Google Gemini AI Usage Dashboard" });
  assert.equal(p.agentSelect().value, "gemini");
  assert.equal(p.totalCost(), "$7.00", "Gemini's daily total (2026 only: the year filter follows the data)");
  assert.deepEqual(p.cards().max, ["Max cost / day · 2026-10-08", "$7.00"]);
  assert.deepEqual([...p.bar().data.labels], ["2026-10-08"]);
  p.chooseAgent("claude");
  assert.equal(p.totalCost(), "$10.00");
  assert.equal(p.heading().h1, "Claude Code AI Usage Dashboard");
});

test("Agents: the years follow the agent on screen", () => {
  const p = twoAgents();
  p.clickTab("daily");
  assert.deepEqual(p.yearOptions().map(o => o.year), ["2026"]);
  p.chooseAgent("gemini");
  assert.deepEqual(p.yearOptions().map(o => o.year), ["2026", "2025"], "Gemini has December 2025 as well");
  assert.equal(p.periodValue(), "r:7d", "the switch goes back to the tab's default window");
  p.selectYear(2025);
  assert.equal(p.totalCost(), "$70.00");
  p.chooseAgent("claude");
  assert.deepEqual(p.yearOptions().map(o => o.year), ["2026"]);
  assert.equal(p.totalCost(), "$10.00", "the year of the other tool does not stick");
});

test("Agents: tabs the tool cannot fill are hidden, and the one on screen falls back to Today", () => {
  const p = twoAgents();
  assert.deepEqual(p.tabsHidden(), { projects: false, sessions: false, sep: false });
  p.clickTab("sessions");
  assert.equal(p.activeTab(), "sessions");
  p.chooseAgent("gemini");
  assert.deepEqual(p.tabsHidden(), { projects: true, sessions: true, sep: true }, "no Projects, no Sessions, so no divider either");
  assert.equal(p.activeTab(), "today", "the Sessions tab it was on is gone");
  assert.equal(p.barTitle(), "Cost per today (by model)", "Today shows the plain period layout (Gemini has no projects), not 'per project'");
  p.chooseAgent("claude");
  assert.deepEqual(p.tabsHidden(), { projects: false, sessions: false, sep: false }, "and they come back");
  p.clickTab("projects");
  p.chooseAgent("gemini");
  assert.equal(p.activeTab(), "today");
  p.chooseAgent("claude");
  assert.equal(p.activeTab(), "today", "it does not jump back by itself");
});

test("Agents: Time and Rate columns, the eye and the project layout follow the tool's own data", () => {
  const p = twoAgents();
  p.clickTab("daily");
  assert.equal(p.timeHeaderHidden(), false);
  assert.equal(p.privacyButton().hidden, false);
  p.chooseAgent("gemini");
  assert.equal(p.timeHeaderHidden(), true, "Gemini has no time");
  assert.equal(p.rateHeaderHidden(), true);
  assert.equal(p.privacyButton().hidden, true, "nothing to hide: no project names, no sessions");
  assert.deepEqual(p.timeCells().filter(c => c !== undefined), []);
  p.chooseAgent("claude");
  assert.equal(p.timeHeaderHidden(), false);
  assert.equal(p.privacyButton().hidden, false);
});

test("Agents: capabilities the tool does not have are not shown as if they were zero", () => {
  const caps = { cache: false, time: true, projects: true, sessions: true, subagents: false, thinking: false };
  const p = openPage([D(TODAY, 1)], { sessions: SESSIONS(), agents: [{ ...CLAUDE, id: "other", label: "Other Tool", capabilities: caps }] });
  assert.equal(p.cacheStripHidden(), true, "no cache tokens → no cache panel");
  p.clickTab("sessions");
  assert.deepEqual(p.sessionStrip(), { count: "3", side: "—", think: "—" }, "no subagents or thinking to report on");
  const full = openPage([D(TODAY, 1)], { sessions: SESSIONS(), agents: [CLAUDE] });
  assert.equal(full.cacheStripHidden(), false);
  full.clickTab("sessions");
  assert.equal(full.sessionStrip().side, "12.5%");
  const legacy = openPage([D(TODAY, 1)], { sessions: SESSIONS() }); // payload from before agents: nothing is denied
  legacy.clickTab("sessions");
  assert.equal(legacy.sessionStrip().think, "24.9%");
  assert.equal(legacy.cacheStripHidden(), false);
});

test("Agents: the privacy eye keeps working after a switch, and a switch does not lose the choice", () => {
  const p = twoAgents();
  p.clickTab("sessions");
  p.clickPrivacy();
  p.chooseAgent("gemini");
  p.chooseAgent("claude");
  p.clickTab("sessions");
  assert.equal(p.privacyButton().on, true);
  assert.deepEqual(labels(p).slice(1, 2), ["****"], "titles are still masked");
});

test("Agents: a switch starts the other tool with a clean folder tree (what was opened or closed belongs to the first tool)", () => {
  const rows = [PR(TODAY, "~/ok/code/a", 6), PR(TODAY, "~/ok/code/b", 4), PR(TODAY, "~/ok/lib", 1)];
  const p = openPage([D(TODAY, 11)], { projects: rows, agents: [CLAUDE, GEMINI], more: { gemini: moreOf([D(TODAY, 3)]) } });
  p.clickTab("projects");
  const before = p.tree().map(r => r.label);
  assert.deepEqual(before, ["~/ok", "code", "a", "b", "lib"]);
  p.clickRow("code");
  assert.deepEqual(p.tree().map(r => r.label), ["~/ok", "code", "lib"], "closing `code` hid its two children");
  p.chooseAgent("gemini");
  p.chooseAgent("claude");
  p.clickTab("projects");
  assert.deepEqual(p.tree().map(r => r.label), before, "back at the default layout");
});

test("Agents: the line under the heading names the tool on screen", () => {
  const p = twoAgents();
  assert.match(p.subText(), /^Generated at .* · data from local Claude Code logs$/);
  p.chooseAgent("gemini");
  assert.match(p.subText(), /^Generated at .* · data from local Google Gemini logs$/);
  p.chooseAgent("claude");
  assert.match(p.subText(), /data from local Claude Code logs/);
});

// ---- printing ------------------------------------------------------------------------------------------------------
const lightTick = "#6b7280", darkTick = "#8a93a3";
const tickColor = p => p.barConfig().options.scales.x.ticks.color({ index: 1 }); // a label that is not the Total

test("Print: the button calls window.print(), and nothing else happens on screen", () => {
  const p = openPage(AVG_ROWS);
  p.show("daily");
  p.clickPrintButton();
  assert.equal(p.printCalls(), 1);
  assert.equal(p.printStyle(), null, "the page-header style is added by beforeprint, not by the click");
  assert.match(TEMPLATE, /<div class="header-actions">[\s\S]*id="print-btn"[\s\S]*id="theme-toggle"/, "the button sits with the other header buttons (all hidden on paper)");
});

test("Print: beforeprint redraws in the light palette without animation and stamps the page; afterprint puts everything back", () => {
  const stored = {};
  const p = openPage(AVG_ROWS, { storage: stored });
  p.clickTab("daily");
  assert.equal(p.theme(), "dark");
  assert.equal(tickColor(p), darkTick);
  assert.equal(p.barConfig().options.animation, undefined, "the screen chart animates as before");
  const writes = [];
  const before = { ...stored };
  p.firePrint("beforeprint");
  assert.equal(p.theme(), "light", "paper is white");
  assert.equal(tickColor(p), lightTick, "the canvas chart was drawn again with the light colours");
  assert.equal(p.barConfig().options.animation, false, "and without animation: a half-drawn frame must not reach the paper");
  assert.equal(p.doughnut().options.animation, false);
  assert.deepEqual(stored, before, "the saved theme preference is not touched by printing");
  p.firePrint("afterprint");
  assert.equal(p.theme(), "dark", "back to what the user had");
  assert.equal(tickColor(p), darkTick);
  assert.equal(p.barConfig().options.animation, undefined);
  assert.equal(p.printStyle(), null, "the page-header style is removed");
  assert.deepEqual(stored, before);
  assert.deepEqual(writes, []);
});

test("Print: a user who had the light theme keeps it; the choice made before printing is what comes back", () => {
  const p = openPage(AVG_ROWS, { storage: { "ai-usage-cost-theme": "light" } });
  p.clickTab("daily");
  p.firePrint("beforeprint");
  assert.equal(p.theme(), "light");
  p.firePrint("afterprint");
  assert.equal(p.theme(), "light");
  p.clickTheme();
  assert.equal(p.theme(), "dark", "and the toggle still works afterwards");
});

test("Print: the page header / footer text names the tool, the tab and its period; the version is in the footer", () => {
  const p = openPage(AVG_ROWS, { agents: [{ ...CLAUDE, label: "Claude Code" }] });
  p.clickTab("daily");
  p.firePrint("beforeprint");
  const css = p.printStyle();
  assert.match(css, /^@media print \{ @page \{ @top-left \{ content: "Claude Code AI Usage Dashboard · Daily · year 2026";/);
  assert.match(css, /@bottom-left \{ content: "npmjs\.com\/package\/ai-usage-cost";/, "no version in this payload: just the address people can install from");
  p.firePrint("afterprint");
  const versioned = openPage(AVG_ROWS, { version: "1.3.0" });
  versioned.clickTab("daily");
  versioned.firePrint("beforeprint");
  assert.match(versioned.printStyle(), /@top-left \{ content: "Claude Code AI Usage Dashboard/);
  assert.match(versioned.printStyle(), /@bottom-left \{ content: "npmjs\.com\/package\/ai-usage-cost · v1\.3\.0";/, "the npm address and the version are in the footer of every page");
  p.firePrint("beforeprint");
  p.firePrint("beforeprint");
  assert.equal((p.printStyle().match(/@top-left/g) ?? []).length, 1, "printing twice does not stack the style");
});

test("Print: text that goes into the CSS content string is escaped (a quote or a backslash cannot break out)", () => {
  const nasty = { ...CLAUDE, label: 'Evil "tool" \\ \n</style>' };
  const p = openPage(AVG_ROWS, { agents: [nasty] });
  p.clickTab("daily");
  p.firePrint("beforeprint");
  const css = p.printStyle();
  assert.ok(css.includes('content: "Evil \\"tool\\" \\\\  </style> AI Usage Dashboard · Daily · year 2026"'), "quotes and backslashes escaped, the newline became a space: " + css.slice(0, 120));
  assert.equal(css.split("\n").length, 1);
});

test("Print: the printed page says which tab and which period it shows (the controls that carry them are not printed)", () => {
  const rows = [PR(TODAY, "~/ok/a", 6)];
  const p = openPage([D(TODAY, 6), D("2025-12-30", 2)], { projects: rows, sessions: SESSIONS() });
  p.show("today");
  assert.equal(p.printContext(), "Today · 2026-10-08");
  p.clickTab("daily");
  assert.equal(p.printContext(), "Daily · year 2026");
  p.selectYear(2025);
  assert.equal(p.printContext(), "Daily · year 2025");
  p.clickTab("weekly");
  p.selectYear(2025);
  assert.equal(p.printContext(), "Weekly · year 2025");
  p.clickTab("monthly");
  p.selectYear(2025);
  assert.equal(p.printContext(), "Monthly · year 2025");
  p.clickTab("projects");
  assert.equal(p.printContext(), "Projects · all time");
  p.clickRange("30d");
  assert.equal(p.printContext(), "Projects · last 30 days");
  p.clickTab("sessions");
  assert.equal(p.printContext(), "Sessions · last 30 days", "the chip is shared with Projects");
  p.clickRange("1d");
  assert.equal(p.printContext(), "Sessions · today");
});

test("Print: what is printed is the tab on screen, in the state on screen — privacy mode, agent, period", () => {
  const p = twoAgents();
  p.clickTab("sessions");
  p.clickRange("7d");
  p.clickPrivacy();
  p.firePrint("beforeprint");
  assert.equal(p.printContext(), "Sessions · last 7 days");
  assert.deepEqual(labels(p).slice(1, 2), ["****"], "titles are still masked on paper");
  p.firePrint("afterprint");
  assert.equal(p.activeTab(), "sessions");
  p.chooseAgent("gemini");
  p.firePrint("beforeprint");
  assert.match(p.printStyle(), /content: "Google Gemini AI Usage Dashboard · Today · 2026-10-08"/, "the other tool, and the Today tab it fell back to");
  p.firePrint("afterprint");
});

// ---- text that comes from a conversation or a git repository is never interpreted as HTML ------------------------------
test("Escaping: session titles, branches, pull request repositories and tool names are text, not markup", () => {
  const evil = '<img src=x onerror="alert(1)">';
  const sessions = [S("evil-1", { title: evil, project: `~/ok/${evil}`, prs: [[evil, 7]], rows: [[evil, "claude-sonnet-5", 0, 1, 1, 1, 1, 0, 0, 1, 0]] })];
  const p = openPage([D(TODAY, 1)], { sessions, agents: [{ ...CLAUDE, label: evil }], more: {} });
  p.clickTab("sessions");
  const html = p.tableRows().map(r => r.html).join("\n");
  assert.ok(!html.includes("<img"), "no element was created from a title or a branch");
  assert.ok(html.includes("&lt;img"), "it is shown as text");
  assert.equal(p.tableRows()[1].title.includes("<"), false, "also inside the hover attribute");
  assert.equal(p.tableRows()[1].title.includes('"'), false, "and a quote cannot close the attribute");
  const entries = p.agentSelect().options;
  assert.equal(entries.length, 1, "the entry exists (if it carried markup it would not even parse as an option)");
  assert.ok(entries[0][1].startsWith("&lt;img"), "and shows the tool name as text");
  p.clickPrivacy();
  assert.ok(!p.tableRows().map(r => r.html).join("").includes("<img"));
});

// ---- period navigator: the drop-down next to the period chips of the Projects / Sessions tabs ----------------------------
// NOW is Thursday 2026-10-08; with Monday weeks the current week is Oct 5-11.
const bothPage = (rows = PROJECT_ROWS, opts = {}) => { const p = openPage([D(TODAY, 1)], { projects: rows, sessions: SESSIONS(), time: withTime([]), ...opts }); p.clickTab("projects"); return p; };
const optionsFor = (p, range) => { p.clickRange(range); return p.periodOptions(); };

test("Period navigator: the entries depend on the chip, newest first, the rolling window first, only periods with data (plus the current one)", () => {
  const p = projectsPage();
  assert.equal(p.periodHidden(), true, "the default chip is All: nothing to choose");
  assert.deepEqual(optionsFor(p, "1d"), [["last", "Today"], ["d:2026-10-07", "Yesterday"], ["d:2026-10-05", "Mon, Oct 5"], ["d:2026-09-01", "Tue, Sep 1"], ["d:2026-08-20", "Thu, Aug 20"], ["d:2026-08-15", "Sat, Aug 15"]]);
  assert.deepEqual(optionsFor(p, "7d"), [["last", "Last 7 days"], ["w:2026-10-05", "Oct 5-11"], ["w:2026-08-31", "Aug 31 - Sep 6"], ["w:2026-08-17", "Aug 17-23"], ["w:2026-08-10", "Aug 10-16"]]);
  assert.deepEqual(optionsFor(p, "30d"), [["last", "Last 30 days"], ["m:2026-10", "October"], ["m:2026-09", "September"], ["m:2026-08", "August"]]);
  assert.deepEqual(optionsFor(p, "90d"), [["last", "Last 90 days"], ["q:2026-Q4", "Q4 · Oct - Dec"], ["q:2026-Q3", "Q3 · Jul - Sep"]]);
  assert.deepEqual(optionsFor(p, "1y"), [["last", "Last 12 months"], ["y:2026", "2026"]]);
  assert.equal(p.periodHidden(), false);
  assert.equal(p.periodValue(), "last", "the rolling window is the default");
  p.clickRange("all");
  assert.equal(p.periodHidden(), true);
});

test("Period navigator: one drop-down for every tab but Today; on Projects and Sessions it waits for a chip other than All", () => {
  const p = bothPage();
  assert.equal(p.periodHidden(), true, "Projects, chip All");
  p.clickRange("30d");
  assert.equal(p.periodHidden(), false);
  p.clickTab("sessions");
  assert.equal(p.periodHidden(), false);
  for (const tab of ["daily", "weekly", "monthly"]) { p.clickTab(tab); assert.equal(p.periodHidden(), false, tab); }
  p.clickTab("today");
  assert.equal(p.periodHidden(), true);
});

test("Period navigator: the current week and month are listed even without data; other periods only with data", () => {
  const p = projectsPage([PR("2026-09-01", "~/ok/app", 3)]);
  assert.deepEqual(optionsFor(p, "7d"), [["last", "Last 7 days"], ["w:2026-10-05", "Oct 5-11"], ["w:2026-08-31", "Aug 31 - Sep 6"]]);
  assert.deepEqual(optionsFor(p, "30d"), [["last", "Last 30 days"], ["m:2026-10", "October"], ["m:2026-09", "September"]]);
  assert.deepEqual(optionsFor(p, "1y"), [["last", "Last 12 months"], ["y:2026", "2026"]]);
});

test("Period navigator: week boundaries follow weekStartDay from the payload (Monday when it is missing)", () => {
  const mk = weekStartDay => { const p = openPage([D(TODAY, 1)], { projects: PROJECT_ROWS, weekStartDay }); p.clickTab("projects"); return p; };
  assert.deepEqual(optionsFor(mk("sunday"), "7d"), [["last", "Last 7 days"], ["w:2026-10-04", "Oct 4-10"], ["w:2026-08-30", "Aug 30 - Sep 5"], ["w:2026-08-16", "Aug 16-22"], ["w:2026-08-09", "Aug 9-15"]]);
  assert.equal(optionsFor(mk("monday"), "7d")[1][1], "Oct 5-11");
  assert.equal(optionsFor(mk(false), "7d")[1][1], "Oct 5-11", "no weekStartDay in the payload: Monday");
});

test("Period navigator: labels name the year when it is not the current one; a week may span two years", () => {
  const p = projectsPage([PR("2025-12-31", "~/x", 1), PR("2025-10-15", "~/y", 2), PR("2026-10-08", "~/z", 4)]);
  assert.deepEqual(optionsFor(p, "1d"), [["last", "Today"], ["d:2025-12-31", "Wed, Dec 31, 2025"], ["d:2025-10-15", "Wed, Oct 15, 2025"]]);
  assert.deepEqual(optionsFor(p, "7d"), [["last", "Last 7 days"], ["w:2026-10-05", "Oct 5-11"], ["w:2025-12-29", "Dec 29, 2025 - Jan 4, 2026"], ["w:2025-10-13", "Oct 13-19, 2025"]]);
  assert.deepEqual(optionsFor(p, "30d"), [["last", "Last 30 days"], ["m:2026-10", "October"], ["m:2025-12", "December 2025"], ["m:2025-10", "October 2025"]]);
  assert.deepEqual(optionsFor(p, "90d"), [["last", "Last 90 days"], ["q:2026-Q4", "Q4 · Oct - Dec"], ["q:2025-Q4", "Q4 · Oct - Dec 2025"]]);
  assert.deepEqual(optionsFor(p, "1y"), [["last", "Last 12 months"], ["y:2026", "2026"], ["y:2025", "2025"]]);
  p.clickRange("7d");
  p.pickPeriod("w:2025-12-29");
  assert.equal(p.totalCost(), "$1.00", "the week across New Year is one window");
  p.clickRange("1y");
  p.pickPeriod("y:2025");
  assert.equal(p.totalCost(), "$3.00");
});

test("Period navigator: a chosen window filters Projects, both ends inclusive, and the title names it", () => {
  const rows = [PR("2026-09-27", "~/a", 1), PR("2026-09-28", "~/b", 2), PR("2026-10-04", "~/c", 4), PR("2026-10-05", "~/d", 8)];
  const p = projectsPage(rows);
  p.clickRange("7d");
  assert.equal(p.totalCost(), "$12.00", "the rolling window: Oct 2-8 holds Oct 4 and Oct 5");
  p.pickPeriod("w:2026-09-28");
  assert.equal(p.totalCost(), "$6.00", "Sep 28 (first day) and Oct 4 (last day) count, Sep 27 and Oct 5 do not");
  assert.equal(p.barTitle(), "Cost per project, Sep 28 - Oct 4 (by model)");
  p.clickRange("30d");
  p.pickPeriod("m:2026-09");
  assert.equal(p.totalCost(), "$3.00");
  assert.equal(p.barTitle(), "Cost per project, September (by model)");
  p.pickPeriod("last");
  assert.equal(p.totalCost(), "$15.00", "back to the rolling 30 days");
});

test("Period navigator: Sessions are picked by the day of their LAST message", () => {
  const p = bothPage();
  p.clickTab("sessions");
  assert.deepEqual(optionsFor(p, "30d"), [["last", "Last 30 days"], ["m:2026-10", "October"], ["m:2026-09", "September"]]);
  p.pickPeriod("m:2026-09");
  assert.deepEqual(labels(p), ["Total", "Docs"]);
  assert.deepEqual(costs(p), ["$5.00", "$5.00"]);
  assert.equal(p.barTitle(), "Cost per session, September (by model)");
  p.pickPeriod("m:2026-10");
  assert.deepEqual(labels(p), ["Total", "Fix login", "(untitled) bbbbbbbb"]);
  p.clickRange("1d");
  p.pickPeriod("d:2026-10-07");
  assert.deepEqual(labels(p), ["Total", "(untitled) bbbbbbbb"]);
});

test("Period navigator: switching a chip, a tab or the data resets a choice that no longer applies", () => {
  const p = bothPage();
  p.clickRange("30d");
  p.pickPeriod("m:2026-09");
  assert.equal(p.periodValue(), "m:2026-09");
  p.clickRange("7d");
  assert.equal(p.periodValue(), "last", "a chip switch goes back to the rolling window");
  p.clickRange("30d");
  assert.equal(p.periodValue(), "last", "and stays there when the chip is chosen again");
  p.pickPeriod("m:2026-09");
  p.clickRange("30d");
  assert.equal(p.periodValue(), "last", "clicking the chip that is already on starts over too (the key would still exist)");
  // a day that only the Sessions tab has: on Projects the choice does not exist and falls back
  p.clickRange("1d");
  p.clickTab("sessions");
  p.pickPeriod("d:2026-09-20");
  assert.deepEqual(labels(p), ["Total", "Docs"]);
  p.clickTab("projects");
  assert.equal(p.periodValue(), "last");
  assert.equal(p.barTitle(), "Cost per project, today (by model)");
});

test("Period navigator: choosing a window collapses the user's tree toggles back to the default", () => {
  const p = projectsPage();
  p.clickRange("30d");
  p.pickPeriod("m:2026-10");
  const first = p.tree()[0];
  assert.equal(first.mark, "▾", "a big branch starts open");
  p.clickRow(first.label);
  assert.equal(p.tree()[0].mark, "▸", "the user closed it");
  p.pickPeriod("m:2026-10");
  assert.equal(p.tree()[0].mark, "▾", "a new window starts from the defaults");
});

test("Period navigator: the Total time of Projects covers the chosen window", () => {
  const time = withTime([["2026-09-01", 3600]], [["2026-09-01", "~/ok/code_p/app", 3600]]);
  const p = openPage([D(TODAY, 1)], { projects: PROJECT_ROWS, time });
  p.clickTab("projects");
  p.clickRange("30d");
  p.pickPeriod("m:2026-09");
  assert.equal(p.timeCells()[0], "1h");
  p.pickPeriod("m:2026-10");
  assert.notEqual(p.timeCells()[0], "1h", "October has no measured time");
});

test("Period navigator: the print header names the chosen window", () => {
  const p = bothPage();
  p.clickRange("30d");
  p.pickPeriod("m:2026-09");
  p.firePrint("beforeprint");
  assert.equal(p.printContext(), "Projects · September");
  p.firePrint("afterprint");
  p.clickTab("sessions");
  p.firePrint("beforeprint");
  assert.equal(p.printContext(), "Sessions · September");
  p.firePrint("afterprint");
});

// ---- Daily / Weekly / Monthly: the "Last …" windows and the years in the same drop-down --------------------------------------
// NOW = Thursday 2026-10-08, Monday weeks. Window starts: 7 days 10-02, 30 days 09-09, 90 days 07-11, 6 months 04-09.
// Every row sits one day before or exactly on a boundary, and each costs a power of two so a total names the rows behind it.
const WIN_ROWS = [D("2025-12-30", 1), D("2026-04-08", 2), D("2026-04-09", 4), D("2026-07-10", 8), D("2026-07-11", 16), D("2026-09-08", 32), D("2026-09-09", 64), D("2026-10-01", 128), D("2026-10-02", 256), D("2026-10-08", 512)];
const winPage = (view, opts = {}) => { const p = openPage(WIN_ROWS, { keepDefaults: true, ...opts }); p.clickTab(view); return p; };
const pickOn = (p, key) => { p.pickPeriod(key); return p.dates(); };

test("Window drop-down: Last … entries first, then the years; each tab opens on its first entry", () => {
  const daily = winPage("daily");
  assert.deepEqual(daily.periodOptions(), [["r:7d", "Last 7 days"], ["r:30d", "Last 30 days"], ["r:90d", "Last 90 days"], ["r:6m", "Last 6 months"], ["y:2026", "2026"], ["y:2025", "2025"]]);
  assert.equal(daily.periodValue(), "r:7d");
  const weekly = winPage("weekly");
  assert.deepEqual(weekly.periodOptions(), [["r:30d", "Last month"], ["r:90d", "Last quarter"], ["r:6m", "Last 6 months"], ["y:2026", "2026"], ["y:2025", "2025"]]);
  assert.equal(weekly.periodValue(), "r:30d");
  const monthly = winPage("monthly");
  assert.deepEqual(monthly.periodOptions(), [["r:3m", "Last quarter"], ["r:6m", "Last 6 months"], ["y:2026", "2026"], ["y:2025", "2025"]]);
  assert.equal(monthly.periodValue(), "r:3m");
  assert.equal(winPage("today").periodHidden(), true);
});

test("Window drop-down, Daily: rolling windows include their first day and today, nothing before", () => {
  const p = winPage("daily");
  assert.deepEqual(p.dates(), ["2026-10-08", "2026-10-02"], "7 days: 10-02 is the first day, 10-01 is out");
  assert.equal(p.totalCost(), "$768.00");
  assert.deepEqual(pickOn(p, "r:30d"), ["2026-10-08", "2026-10-02", "2026-10-01", "2026-09-09"], "09-08 is out");
  assert.deepEqual(pickOn(p, "r:90d"), ["2026-10-08", "2026-10-02", "2026-10-01", "2026-09-09", "2026-09-08", "2026-07-11"], "07-10 is out");
  assert.deepEqual(pickOn(p, "r:6m"), ["2026-10-08", "2026-10-02", "2026-10-01", "2026-09-09", "2026-09-08", "2026-07-11", "2026-07-10", "2026-04-09"], "six months back: 04-09 in, 04-08 out");
  assert.equal(p.totalCost(), "$1020.00");
});

test("Window drop-down, Daily: years — the current one up to today, an earlier one whole", () => {
  const p = winPage("daily");
  assert.equal(pickOn(p, "y:2026").length, 9);
  assert.equal(p.totalCost(), "$1022.00");
  assert.deepEqual(pickOn(p, "y:2025"), ["2025-12-30"]);
  assert.equal(p.totalCost(), "$1.00");
});

test("Window drop-down: the cards, the chart and the print header follow the window", () => {
  const p = winPage("daily");
  assert.deepEqual(p.cards().max, ["Max cost / day · 2026-10-08", "$512.00"]);
  assert.equal(p.cards().avg[0], "Avg cost / day · 2 days");
  assert.deepEqual([...p.bar().data.labels], ["2026-10-02", "2026-10-08"]);
  p.firePrint("beforeprint");
  assert.equal(p.printContext(), "Daily · last 7 days");
  p.firePrint("afterprint");
  p.pickPeriod("y:2025");
  p.firePrint("beforeprint");
  assert.equal(p.printContext(), "Daily · year 2025");
  p.firePrint("afterprint");
});

test("Window drop-down, Weekly: whole weeks that touch the window", () => {
  const p = winPage("weekly");
  assert.deepEqual(p.dates(), ["2026-10-05", "2026-09-28", "2026-09-07"], "last month starts 09-09: the week of 09-07 touches it and is listed whole");
  assert.equal(p.totalCost(), "$992.00");
  assert.deepEqual(pickOn(p, "r:90d"), ["2026-10-05", "2026-09-28", "2026-09-07", "2026-07-06"], "the week of 07-06 reaches 07-11");
  assert.deepEqual(pickOn(p, "r:6m"), ["2026-10-05", "2026-09-28", "2026-09-07", "2026-07-06", "2026-04-06"]);
  assert.equal(p.totalCost(), "$1022.00");
  assert.deepEqual(pickOn(p, "y:2025"), ["2025-12-29"]);
});

test("Window drop-down, Monthly: a quarter is three calendar months with the current one, 6 months are six", () => {
  const p = winPage("monthly");
  assert.deepEqual(p.dates(), ["2026-10", "2026-09"], "Aug, Sep, Oct — August has no usage");
  assert.equal(p.totalCost(), "$992.00");
  assert.deepEqual(pickOn(p, "r:6m"), ["2026-10", "2026-09", "2026-07"], "May … Oct: April is out");
  assert.equal(p.totalCost(), "$1016.00");
  assert.deepEqual(pickOn(p, "y:2026"), ["2026-10", "2026-09", "2026-07", "2026-04"]);
});

test("Window drop-down: six months back is clamped to the length of that month", () => {
  const rows = [D("2026-02-28", 1), D("2026-03-01", 2), D("2026-08-31", 4)];
  const p = openPage(rows, { keepDefaults: true, now: new Date(2026, 7, 31, 12) });
  p.clickTab("daily");
  assert.deepEqual(pickOn(p, "r:6m"), ["2026-08-31", "2026-03-01"], "Aug 31 minus six months is Feb 28 (the month has no 31st); the window starts the day after");
});

test("Window drop-down: every tab remembers its own choice, and a tool switch goes back to the defaults", () => {
  const p = winPage("daily");
  p.pickPeriod("r:30d");
  p.clickTab("monthly");
  assert.equal(p.periodValue(), "r:3m", "Monthly has its own");
  p.pickPeriod("y:2025");
  p.clickTab("daily");
  assert.equal(p.periodValue(), "r:30d");
  p.clickTab("monthly");
  assert.equal(p.periodValue(), "y:2025");
  const q = twoAgents({ keepDefaults: true });
  q.clickTab("daily");
  q.pickPeriod("r:6m");
  q.chooseAgent("gemini");
  assert.equal(q.periodValue(), "r:7d");
});

test("Window drop-down, Weekly: a week that ends exactly on the first day of the window is listed", () => {
  // Monday 2026-10-12: the last 30 days start on Sunday 2026-09-13, the last day of the week of 09-07
  const p = openPage([D("2026-09-08", 1), D("2026-09-06", 2), D("2026-10-12", 4)], { keepDefaults: true, now: new Date(2026, 9, 12, 12) });
  p.clickTab("weekly");
  assert.deepEqual(p.dates(), ["2026-10-12", "2026-09-07"], "the week of 09-07 ends on 09-13 and is in; the week of 08-31 (ends 09-06) is out");
});

test("Window drop-down, Daily: a day after today is not part of a window that ends today", () => {
  const p = openPage([D("2026-10-08", 1), D("2026-10-09", 2)], { keepDefaults: true });
  p.clickTab("daily");
  assert.deepEqual(p.dates(), ["2026-10-08"]);
});

// ---- the period chip survives a reload -----------------------------------------------------------------------------------------
test("Period chip: the choice is saved in localStorage and restored on the next visit", () => {
  const stored = {};
  const p = openPage([D(TODAY, 1)], { projects: PROJECT_ROWS, sessions: SESSIONS(), storage: stored });
  p.clickTab("projects");
  assert.equal(p.activeChip(), "all", "nothing saved yet: All");
  assert.equal("ai-usage-cost-range" in stored, false, "and nothing is written just by looking");
  p.clickRange("30d");
  assert.equal(stored["ai-usage-cost-range"], "30d");
  p.clickRange("all");
  assert.equal(stored["ai-usage-cost-range"], "all");
  p.clickRange("7d");

  const again = openPage([D(TODAY, 1)], { projects: PROJECT_ROWS, sessions: SESSIONS(), storage: stored });
  again.clickTab("projects");
  assert.equal(again.activeChip(), "7d");
  assert.equal(again.barTitle(), "Cost per project, last 7 days (by model)");
  assert.equal(again.periodHidden(), false, "the drop-down belongs to the restored chip");
  again.clickTab("sessions");
  assert.equal(again.activeChip(), "7d", "the same chip serves Sessions");
});

test("Period chip: a saved value that is not a chip is ignored (All), also names that exist on every object", () => {
  for (const bad of ["", "2d", "bogus", "toString", "__proto__", "constructor"]) {
    const p = openPage([D(TODAY, 1)], { projects: PROJECT_ROWS, storage: { "ai-usage-cost-range": bad } });
    p.clickTab("projects");
    assert.equal(p.activeChip(), "all", JSON.stringify(bad));
    assert.equal(p.barTitle(), "Cost per project, all time (by model)");
  }
});

test("Period steps: ‹ › move through the drop-down (prev = older, next = newer) and stop at both ends", () => {
  const p = bothPage();
  p.clickRange("1d");
  assert.equal(p.periodValue(), "last");
  assert.equal(p.stepDisabled("next"), true, "already on the newest entry");
  assert.equal(p.stepDisabled("prev"), false);
  p.stepPeriod("prev");
  assert.equal(p.periodValue(), "d:2026-10-07");
  assert.equal(p.stepDisabled("next"), false);
  p.stepPeriod("prev");
  assert.equal(p.periodValue(), "d:2026-10-05");
  p.stepPeriod("next");
  assert.equal(p.periodValue(), "d:2026-10-07");
  for (let i = 0; i < 10; i++) if (!p.stepDisabled("prev")) p.stepPeriod("prev");
  assert.equal(p.periodValue(), "d:2026-08-15", "the oldest entry");
  assert.equal(p.stepDisabled("prev"), true);
  assert.equal(p.activeChip(), "1d", "stepping does not touch the chip");
});

test("Period steps: the table follows the step, and Daily steps through its own list", () => {
  const p = bothPage(PROJECT_ROWS, { keepDefaults: true });
  p.clickRange("1d");
  p.stepPeriod("prev");
  assert.equal(p.barTitle(), "Cost per project, yesterday (by model)");
  p.clickTab("daily");
  assert.equal(p.periodValue(), "r:7d");
  assert.equal(p.stepDisabled("next"), true);
  p.stepPeriod("prev");
  assert.equal(p.periodValue(), "r:30d");
});

// ---- model colours: the hue names the family, the lightness names the tier ------------------------------------------------
const lum = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
const PANEL = { dark: "#171a21", light: "#ffffff" };
const MIN_CONTRAST = { dark: 3, light: 2 }; // the light theme trades 3:1 for a lighter palette (owner decision 2026-10-19)
const modelPage = models => {
  const p = openPage([classicRow("2026-10-01", 100, Object.fromEntries(models.map((m, i) => [m, 1 + i / 10])))]);
  p.clickTab("daily"); // the current tab is what a theme switch or the print redraw re-renders
  return p;
};
const barColours = p => {
  const c = Object.fromEntries(p.bar().data.datasets.map(d => [d.label, d.backgroundColor]));
  assert.ok(Object.keys(c).length > 0, "the Daily bars have datasets");
  return c;
};
const TIERS = ["haiku-5-5", "sonnet-5", "sonnet-5-5", "opus-5", "opus-5-5", "fable-5"]; // weakest → strongest

test("model colours: a stronger model is a darker shade, in both themes (Haiku < Sonnet < Opus < Fable, older < newer)", () => {
  const p = modelPage(TIERS.map(m => "claude-" + m));
  for (const theme of ["dark", "light"]) {
    if (p.theme() !== theme) p.clickTheme();
    const c = barColours(p);
    for (let i = 1; i < TIERS.length; i++) {
      assert.ok(lum(c[TIERS[i - 1]]) > lum(c[TIERS[i]]), `${theme}: ${TIERS[i - 1]} (${c[TIERS[i - 1]]}) must be lighter than ${TIERS[i]} (${c[TIERS[i]]})`);
    }
  }
});

test("model colours: the newest Sonnet is never darker than the oldest Opus, however many versions each family has", () => {
  const p = modelPage(["sonnet-4-5", "sonnet-4-6", "sonnet-5", "sonnet-5-5", "opus-4-5", "opus-4-6", "opus-4-7", "opus-4-8", "opus-5", "opus-5-5"].map(m => "claude-" + m));
  for (const theme of ["dark", "light"]) {
    if (p.theme() !== theme) p.clickTheme();
    const c = barColours(p);
    assert.ok(lum(c["sonnet-5-5"]) > lum(c["opus-4-5"]), `${theme}: ${c["sonnet-5-5"]} vs ${c["opus-4-5"]}`);
  }
});

test("model colours: every shade keeps its minimum contrast (3:1 dark, 2:1 light) against its panel, unknown models included", () => {
  const p = modelPage([...TIERS.map(m => "claude-" + m), "claude-haiku-4-5", "claude-sonnet-4-5", "claude-opus-4-5", "claude-fable-5-1", "gpt-9", "gemini-x", "other"]);
  for (const theme of ["dark", "light"]) {
    if (p.theme() !== theme) p.clickTheme();
    for (const [model, colour] of Object.entries(barColours(p))) assert.ok(contrast(colour, PANEL[theme]) >= MIN_CONTRAST[theme], `${theme}: ${model} ${colour} is ${contrast(colour, PANEL[theme]).toFixed(2)}:1`);
  }
});

test("model colours: unknown models are neutral greys, the costliest the darkest; a model with a date suffix shares its colour", () => {
  const p = modelPage(["claude-opus-4-5", "claude-opus-4-5-20251101", "gpt-9", "gemini-x", "other"]);
  const c = barColours(p);
  const opus = p.bar().data.datasets.filter(d => d.label === "opus-4-5").map(d => d.backgroundColor);
  assert.equal(opus.length, 2, "the date suffix is not shown, so both rows are labelled alike");
  assert.equal(opus[0], opus[1], "the same version, the same colour");
  for (const m of ["gpt-9", "gemini-x", "other"]) assert.match(c[m], /^#([0-9a-f]{2})\1\1$/, `${m} ${c[m]} is not a grey`);
  assert.ok(lum(c["gpt-9"]) > lum(c["gemini-x"]) && lum(c["gemini-x"]) > lum(c["other"]), "costlier = darker among the unknown (rows are weighted 1.0, 1.1, 1.2 …)");
});

test("model colours: same colour for a model in the bars and the doughnut; the print redraw uses the light shades and afterprint restores them", () => {
  const p = modelPage(["claude-sonnet-5", "claude-opus-5", "claude-haiku-5-5"]);
  const dark = barColours(p);
  const ring = () => Object.fromEntries(p.doughnut().data.labels.map((l, i) => [l, p.doughnut().data.datasets[0].backgroundColor[i]]));
  assert.deepEqual(ring(), dark);
  p.firePrint("beforeprint");
  const printed = barColours(p);
  assert.notDeepEqual(printed, dark, "paper is white: the light shades");
  assert.deepEqual(ring(), printed);
  for (const [m, colour] of Object.entries(printed)) assert.ok(contrast(colour, PANEL.light) >= MIN_CONTRAST.light, `${m} ${colour} on paper`);
  p.firePrint("afterprint");
  assert.deepEqual(barColours(p), dark);
});

// ---- Today tab: sessions, the chart switch, the hour-by-hour chart ----------------------------------------------------
const NOON = ms(10, 8, 12);
const todaySessions = () => [
  S("t-morning", { title: "Morning fix", t0: ms(10, 8, 9), t1: ms(10, 8, 10), seconds: 3600, rows: [SR("fix/a", 4)] }),
  S("t-carried", { title: "Carried over", t0: ms(10, 7, 22), t1: ms(10, 8, 11), seconds: 1800, rows: [SR("main", 9)] }),
  S("yesterday", { title: "Yesterday only", t0: ms(10, 7, 9), t1: ms(10, 7, 10), rows: [SR("main", 50)] }),
];
const HOURS = [[ms(10, 8, 9), "claude-sonnet-5", 1.5], [ms(10, 8, 9) + 900000, "claude-sonnet-5", 0.5], [ms(10, 8, 11), "claude-opus-5", 3], [ms(10, 7, 23), "claude-sonnet-5", 7]];
const richToday = (extra = {}) => openPage([D(TODAY, 45), D("2026-10-07", 99)], { projects: PROJECTS, sessions: todaySessions(), time: withTime([[TODAY, 3600]], []), hours: HOURS, ...extra });

test("Today tab: sessions first, projects below; both are today's, the session table says when each ran", () => {
  const p = richToday();
  p.show("today");
  assert.equal(p.header(), "Session");
  assert.equal(p.textOf("tbl-title"), "Sessions today");
  assert.equal(p.isHidden("tbl-title"), false);
  assert.equal(p.isHidden("card2"), false);
  assert.equal(p.lastHeaderHidden(), true, "no Active column: when a session ran is in its note and its hover");
  const rows = p.tableRows();
  assert.ok(rows.every(r => !/nowrap/.test(r.html)), "no cell for it in any row, the Total included");
  assert.deepEqual(rows.map(r => r.label), ["Total", "Carried over", "Morning fix"], "newest first; yesterday's session is not part of the day");
  assert.deepEqual(rows.map(r => r.nums[0]), ["$13.00", "$9.00", "$4.00"], "whole session costs");
  assert.deepEqual(rows.slice(1).map(r => r.note), ["↩ from 10-07 22:00 · main", "from 09:00 · fix/a"], "a session that began earlier is marked ↩ and shows its first day");
  assert.match(rows[1].title, /^10-07 22:00–11:00 · .*\nStarted 2026-10-07 22:00: the whole session cost is counted here/s, "the span and the explanation are in the hover");
  assert.equal(p.isHidden("tbl-note"), false, "the note explains why sessions can add up to more than projects");
  assert.match(p.textOf("tbl-note"), /^↩ the session began on an earlier day/);
  assert.equal(p.rows2().length > 0 && p.rows2()[0].className, "total", "the projects table below starts with its Total");
  assert.deepEqual(p.rows2().slice(1).map(r => r.innerHTML.match(/<span class="twisty">[^<]*<\/span>([^<]*)<\/td>/)?.[1]).filter(Boolean), ["~/ok", "code_p/app", "code", "terraform-config", "web/app", "(unattributed)"]);
  assert.doesNotMatch(p.rows2()[0].innerHTML, /nowrap/, "no Last activity column in the projects table");
});

test("Today tab: the second row is the time worked, today's cost and the comparison; there is no sessions row", () => {
  const p = richToday();
  p.show("today");
  assert.equal(p.sessionStripHidden(), true, "no sessions row on Today: the table and the bars show it");
  assert.deepEqual(p.todayCards().today, ["Today · 2026-10-08", "$45.00"]);
  assert.deepEqual(p.todayCards().time, ["Active time · $45.00/h", "1h"], "with time data the middle figure is the time worked and its rate");
  assert.equal(p.isHidden("today-time-tile"), false);
  assert.equal(p.hasClass("today-strip", "two"), false);
  p.clickTab("sessions");
  assert.equal(p.sessionStripHidden(), false, "the Sessions tab keeps its strip");
});

test("Today tab: the chart switches between projects and sessions; the doughnut stays today's cost by model", () => {
  const p = richToday();
  p.show("today");
  assert.equal(p.isHidden("chart-mode"), false);
  assert.deepEqual(p.segActive(), ["sessions"], "sessions first: the day's biggest sessions");
  assert.equal(p.barTitle(), "Cost per session today (by model)");
  assert.deepEqual([...p.bar().data.labels], ["Total", "Carried over", "Morning fix"], "the Total of the day first, then the biggest sessions");
  const stack = i => p.bar().data.datasets.reduce((sum, d) => sum + d.data[i], 0);
  assert.deepEqual([stack(0), stack(1), stack(2)], [45, 9, 4], "the Total bar is the day's cost (the card's figure), not the sum of the sessions");
  assert.deepEqual([0, 1, 2].map(i => boldTick(p, i)), [true, false, false], "the Total label is bold, so it does not read as one more conversation");
  const tip = items => p.barConfig().options.plugins.tooltip.callbacks.title(items);
  assert.equal(tip([{ dataIndex: 0 }]), "Total (today's cost)");
  assert.match(tip([{ dataIndex: 1 }]), /^10-07 22:00–11:00 · /, "the bars after the Total keep their own tooltips");
  assert.equal(avgOf(p).toFixed(2), p.cards().avg[1].slice(1), "the session bars are drawn against the daily average of the Avg cost card");
  const doughnut = JSON.stringify(p.doughnut().data);
  p.clickSeg("projects");
  assert.deepEqual(p.segActive(), ["projects"]);
  assert.equal(p.barTitle(), "Cost per project today (by model)");
  assert.equal(p.bar().data.labels[0], "Total", "the Total bar against the daily average");
  assert.equal(JSON.stringify(p.doughnut().data), doughnut);
  p.clickSeg("sessions");
  assert.equal(p.barTitle(), "Cost per session today (by model)");
});

test("Today tab: with sessions but no project data the sessions take the place of both the table and the chart", () => {
  const p = openPage([D(TODAY, 13)], { sessions: todaySessions() });
  p.show("today");
  assert.equal(p.header(), "Session");
  assert.equal(p.isHidden("card2"), true);
  assert.equal(p.isHidden("chart-mode"), true, "nothing to switch to");
  assert.equal(p.barTitle(), "Cost per session today (by model)");
  assert.equal(p.isHidden("tbl-title"), true, "a single table needs no heading");
  assert.deepEqual(p.tableRows().map(r => r.label), ["Total", "Carried over", "Morning fix"]);
  assert.deepEqual([...p.bar().data.labels], ["Total", "Carried over", "Morning fix"], "the Total bar also when the day's cost comes from the daily rows");
  assert.equal(p.bar().data.datasets.reduce((sum, d) => sum + d.data[0], 0), 13);
});

test("Today tab: with project data but no sessions the layout is the projects table alone", () => {
  const p = openPage([D(TODAY, 45)], { projects: PROJECTS });
  p.show("today");
  assert.equal(p.header(), "Project");
  assert.equal(p.isHidden("card2"), true);
  assert.equal(p.isHidden("chart-mode"), true);
  assert.equal(p.sessionStripHidden(), true);
  assert.equal(p.tree()[0].label, "~/ok");
});

test("Today tab: no sessions yet today → a clear message in the sessions table", () => {
  const p = openPage([D(TODAY, 45)], { projects: PROJECTS, sessions: todaySessions().filter(s => s.id === "yesterday") });
  p.show("today");
  assert.equal(p.rows().length, 1);
  assert.match(p.rows()[0].innerHTML, /No sessions today yet\./);
  assert.match(p.rows()[0].innerHTML, /colspan="7"/, "the empty message spans the seven columns of a table without a last-activity column");
  assert.deepEqual([...p.bar().data.labels], [], "no sessions today: no Total bar either");
  assert.equal(p.sessionStripHidden(), true);
});

test("Today tab: the hour-by-hour chart sums today's buckets into local hours, split by model; yesterday's are left out", () => {
  const p = richToday();
  p.show("today");
  assert.equal(p.isHidden("hourly-card"), false);
  assert.equal(p.hasClass("charts", "merged"), true, "one panel for the hour chart and the two charts under it");
  const h = p.hourly();
  assert.equal(h.data.labels.length, 24);
  assert.deepEqual(h.data.labels.slice(8, 12), ["08", "09", "10", "11"]);
  const by = Object.fromEntries(h.data.datasets.map(d => [d.label, d.data]));
  assert.equal(by["sonnet-5"][9], 2, "two buckets of the 09:00 hour: 1.5 + 0.5");
  assert.equal(by["opus-5"][11], 3);
  assert.equal(by["sonnet-5"][23], 0, "23:00 yesterday is not today");
  assert.equal(p.hourlyConfig().options.plugins.tooltip.callbacks.title([{ dataIndex: 9 }]), "09:00–09:59");
});

test("Today tab: no hour data (ccusage source, or nothing today) → no hourly card; other tabs hide everything Today added", () => {
  const none = richToday({ hours: undefined });
  none.show("today");
  assert.equal(none.isHidden("hourly-card"), true);
  const old = richToday({ hours: [[ms(10, 7, 9), "claude-sonnet-5", 1]] });
  old.show("today");
  assert.equal(old.isHidden("hourly-card"), true);

  const p = richToday();
  p.show("today");
  p.clickTab("daily");
  for (const id of ["hourly-card", "card2", "chart-mode", "tbl-title", "tbl-note"]) assert.equal(p.isHidden(id), true, id);
  assert.equal(p.textOf("th-last"), "Last activity");
  assert.equal(p.hasClass("charts", "merged"), false);
  assert.equal(p.sessionStripHidden(), true);
  p.clickTab("today");
  assert.equal(p.isHidden("hourly-card"), false, "and they come back");
});

test("Privacy: the closed eye also hides the hour-by-hour chart on Today, and the open eye brings it back", () => {
  const p = richToday();
  p.show("today");
  assert.equal(p.isHidden("hourly-card"), false);
  p.clickPrivacy();
  assert.equal(p.isHidden("hourly-card"), true);
  assert.equal(p.hasClass("charts", "merged"), true, "the other two charts stay in their panel");
  p.clickPrivacy();
  assert.equal(p.isHidden("hourly-card"), false);
  assert.equal(p.hourly().data.labels.length, 24, "redrawn");
});

test("Today tab: the hour chart marks the current moment, so hours still to come are not mistaken for hours without work", () => {
  const p = richToday(); // the page's clock stands at 12:00
  p.show("today");
  const cfg = p.hourlyConfig();
  assert.equal(cfg.options.plugins.nowLine.at, 12);
  assert.equal(cfg.plugins.length, 1, "the plugin that draws the line is registered with the chart");
  assert.equal(cfg.plugins[0].id, "nowLine");
  const calls = [];
  const ctx = new Proxy({}, { get: (_, k) => (...a) => { calls.push([k, ...a]); }, set: (_, k, v) => { calls.push(["set " + k, v]); return true; } });
  cfg.plugins[0].afterDatasetsDraw({ ctx, chartArea: { left: 100, right: 340, top: 10, bottom: 90 } }, {}, cfg.options.plugins.nowLine);
  assert.deepEqual(calls.filter(c => c[0] === "moveTo" || c[0] === "lineTo"), [["moveTo", 220, 10], ["lineTo", 220, 90]], "noon is the middle of the 24 hours");
  assert.deepEqual(calls.find(c => c[0] === "fillText").slice(0, 2), ["fillText", "now"]);
});

test("Today tab: sessions with the same title are told apart by their start time, in the row's note and in the tooltip", () => {
  const twins = [
    S("a", { title: "Same title", t0: ms(10, 8, 9), t1: ms(10, 8, 10), rows: [SR("feature/x", 2)] }),
    S("b", { title: "Same title", t0: ms(10, 8, 11), t1: ms(10, 8, 12), rows: [SR("feature/x", 3)] }),
    S("c", { title: "Carried", t0: ms(10, 7, 22), t1: ms(10, 8, 1), rows: [SR("main", 1)] }),
  ];
  const p = openPage([D(TODAY, 6)], { projects: PROJECTS, sessions: twins });
  p.show("today");
  const rows = p.tableRows().slice(1);
  assert.deepEqual(rows.map(r => r.note), ["from 11:00 · feature/x", "from 09:00 · feature/x", "↩ from 10-07 22:00 · main"]);
  assert.match(rows[0].title, /^11:00–12:00 · /);
  assert.match(rows[2].title, /^10-07 22:00–01:00 · /);
  p.clickSeg("sessions");
  const tip = p.barConfig().options.plugins.tooltip.callbacks.title;
  assert.equal(tip([{ dataIndex: 0 }]), "Total (today's cost)");
  assert.ok(tip([{ dataIndex: 1 }]).startsWith("11:00–12:00 · "), "the dearer one comes first (after the Total) and shows its own time");
  assert.ok(tip([{ dataIndex: 2 }]).startsWith("09:00–10:00 · "));
});

test("Sessions and Today tabs: the note counts what a session used (distinct skills, agents, MCP servers, commands); the hover lists names with counts", () => {
  const use = { skills: [["ok-retro", 3], ["phd-x", 1]], agents: [["general-purpose", 18]], mcp: [["atlassian", 25], ["glean", 2], ["context7", 1]], commands: [["ok-pr-review", 1]] };
  const sessions = [S("u1", { title: "Busy", prs: [["acme/web", 1]], use, rows: [SR("main", 2)] }), S("u2", { title: "Quiet", rows: [SR("main", 1)] }), S("u3", { title: "Legacy", use: { skills: [], agents: [], mcp: [], commands: [] }, rows: [SR("main", 1)] })];
  const p = sessionsPage(sessions);
  const row = t => p.tableRows().find(r => r.label === t);
  assert.equal(row("Busy").note, "main · 1 PR · 2 skills · 1 agent · 3 MCP · 1 command", "counts of distinct names, singular / plural");
  assert.equal(row("Quiet").note, "main", "nothing used: nothing added");
  assert.equal(row("Legacy").note, "main");
  assert.equal(row("Busy").title, "~/ok/app · main · u1 · acme/web#1\nSkills: ok-retro ×3, phd-x ×1\nAgents: general-purpose ×18\nMCP servers: atlassian ×25, glean ×2, context7 ×1\nCommands: ok-pr-review ×1");
  assert.equal(row("Quiet").title, "~/ok/app · main · u2", "no use, no extra lines");
  const today = openPage([D(TODAY, 6)], { projects: PROJECTS, sessions });
  today.show("today");
  assert.ok(today.tableRows().some(r => /^from \d\d:\d\d · main · 1 PR · 2 skills · 1 agent · 3 MCP · 1 command$/.test(r.note)), "the Today note keeps `from HH:MM` first");
  p.clickPrivacy();
  const masked = p.tableRows().find(r => r.title?.startsWith("~/****/**** · **** · u1"));
  assert.ok(masked, "the Busy row is still there, its project and branch hidden");
  assert.equal(masked.title.split("\n")[1], "Skills: **** ×3, **** ×1", "names are masked by the eye, the counts are not");
  assert.match(masked.note, /2 skills · 1 agent · 3 MCP · 1 command$/);
});

// ---- Today: a session carried over from yesterday counts only the part spent today ------------------------------------
const slice = (at, branch, cost, over = []) => [at, ...SR(branch, cost, over)]; // [bucket start ms, ...the usual row]
const carriedToday = () => [
  S("m", { title: "Morning", t0: ms(10, 8, 9), t1: ms(10, 8, 10), seconds: 3600, rows: [SR("main", 4)], recent: { rows: [slice(ms(10, 8, 9), "main", 4)], secs: [[ms(10, 8, 9), 3600]] } }),
  S("c", { title: "Carried", t0: ms(10, 7, 22), t1: ms(10, 8, 11), seconds: 7200, rows: [SR("main", 9)], recent: { rows: [slice(ms(10, 7, 22), "main", 7), slice(ms(10, 8, 10), "main", 2)], secs: [[ms(10, 7, 22), 6600], [ms(10, 8, 10), 600]] } }),
];

test("Today tab: a session carried over from yesterday shows only what was spent today, so the Total of the sessions is the day's cost", () => {
  const p = openPage([D(TODAY, 6)], { projects: [P(TODAY, "~/ok/a", "claude-sonnet-5", 6)], sessions: carriedToday(), time: withTime([[TODAY, 4200]], []) });
  p.show("today");
  const rows = p.tableRows();
  assert.deepEqual(rows.map(r => r.label), ["Total", "Carried", "Morning"]);
  assert.deepEqual(rows.map(r => r.nums[0]), ["$6.00", "$2.00", "$4.00"], "yesterday's $7 of the carried session is not counted");
  assert.equal(p.todayCards().today[1], "$6.00");
  assert.equal(p.rows2()[0].className, "total");
  assert.match(p.rows2()[0].innerHTML, /\$6\.00/, "the projects table's Total is the same figure");
  assert.deepEqual(rows[1].nums.slice(5), ["10m", "$12.00/h"], "time and rate of the part too: 600 s of the 6600 + 600 s");
  assert.deepEqual(rows[2].nums.slice(5), ["1h", "$4.00/h"]);
  assert.match(rows[1].title, /\nStarted 2026-10-07 22:00: only what was spent today is shown here; the whole session cost \$9\.00/);
  assert.equal(rows[1].note, "↩ from 10-07 22:00 · main");
  assert.equal(p.lastHeaderHidden(), true);
  assert.match(p.textOf("tbl-note"), /^↩ the session began on an earlier day: only what was spent today is shown/);
  const bar = p.bar();
  assert.deepEqual([...bar.data.labels], ["Total", "Morning", "Carried"]);
  const stack = i => bar.data.datasets.reduce((s, d) => s + d.data[i], 0);
  assert.deepEqual([stack(0), stack(1), stack(2)], [6, 4, 2], "the session bars add up to the Total bar");
});

test("Today tab: a session without per-day data (an agent that cannot cut its sessions) keeps its whole cost and the old note", () => {
  const p = richToday();
  p.show("today");
  assert.deepEqual(p.tableRows().map(r => r.nums[0]), ["$13.00", "$9.00", "$4.00"]);
  assert.match(p.textOf("tbl-note"), /^↩ the session began on an earlier day: its whole cost is counted here/);
});
