// ==UserScript==
// @name         MIA2 PPA Export + Slack
// @namespace    http://tampermonkey.net/
// @version      9.0.0
// @description  Export MIA2 PPA data and post hourly SC/MHE/recap summaries to Slack. Webhook URLs are configured locally (Tampermonkey storage), never stored in this repo.
// @author       trentnucc
// @match        *://*/*
// @grant        GM_setValue
// @grant        GM_getValue
// @updateURL    https://raw.githubusercontent.com/trentnucc/rvre/main/scripts/mia2-ppa.user.js
// @downloadURL  https://raw.githubusercontent.com/trentnucc/rvre/main/scripts/mia2-ppa.user.js
// ==/UserScript==

(function () {
 'use strict';

 // ---------- Slack webhooks ----------
 // This script is distributed from a PUBLIC repo, so webhook URLs must NEVER be
 // hardcoded here — a committed hooks.slack.com URL is a leaked secret. Instead
 // each machine stores its own URLs in Tampermonkey (GM storage), entered once via
 // the "⚙ Webhooks" button. Nothing here to scrape.
 const WEBHOOK_KEYS = ['sc', 'mhe', 'recap', 'combined'];
 let webhooks = { sc: '', mhe: '', recap: '', combined: '' };
 function isHook(u) { return typeof u === 'string' && /^https:\/\/hooks\.slack\.com\//.test(u); }
 // One-message mode: when a Combined webhook is set, BOTH page exports feed a single
 // message that fires once both halves (SC + MHE) are in for the hour. Unset -> the
 // separate SC/MHE messages.
 function combinedMode() { return isHook(webhooks.combined); }

 // ---------- shift / hour ----------
 // The day's sorts form a continuous chain of 1-hour buckets. Each bucket is labelled
 // by its sort + hour, and the report label is simply the bucket that most recently
 // CLOSED. That makes it correct across every handoff and across midnight, regardless
 // of whether a sort's hours land on the :00 (TWI, Morning) or the :30 (Day, NIT,
 // Wrapdown), and it tolerates exporting any time within ~the hour after a close.
 //   NIT      8:30 PM start  (:30)  H1-H5  -> ends 1:30 AM
 //   Wrapdown 1:30 AM start  (:30)  H1-H3  -> H3 closes 4:00 AM (mostly crossdock)
 //   Morning  4:00 AM start  (:00)  H1-H5
 //   Day      9:30 AM start  (:30)  H1-H5
 //   TWI      3:00 PM start  (:00)  H1-H5
 // close times are minutes-from-midnight (mod 1440).
 const SORT_BUCKETS = (() => {
  const defs = [
   { name: 'NIT', start: 20 * 60 + 30, n: 5 },
   { name: 'Wrapdown', start: 60 + 30, n: 3, lastClose: 4 * 60 }, // H3 closes at 4:00, not 4:30
   { name: 'Morning', start: 4 * 60, n: 5 },
   { name: 'Day', start: 9 * 60 + 30, n: 5 },
   { name: 'TWI', start: 15 * 60, n: 5 },
  ];
  const out = [];
  for (const d of defs) {
   for (let h = 1; h <= d.n; h++) {
    let close = (d.start + h * 60) % 1440;
    if (d.lastClose && h === d.n) close = d.lastClose % 1440;
    out.push({ shift: d.name, hour: h, close });
   }
  }
  return out;
 })();

 const REPORT_LOOKBACK = 70; // a bucket counts as "just closed" for up to this many min

 // The shift + hour an export should be LABELLED with: the bucket that most recently closed.
 function getReportShiftAndHour() {
  const now = new Date();
  const mins = now.getHours() * 60 + now.getMinutes();
  let best = null, bestDelta = Infinity;
  for (const b of SORT_BUCKETS) {
   const delta = (mins - b.close + 1440) % 1440; // minutes since this bucket closed
   if (delta < REPORT_LOOKBACK && delta < bestDelta) { bestDelta = delta; best = b; }
  }
  return best ? { shift: best.shift, hour: best.hour } : { shift: 'Unknown', hour: 1 };
 }

 // Kept as an alias so any older reference still resolves.
 function getCurrentShiftAndHour() { return getReportShiftAndHour(); }

 // PPA finalizes ~6 min after a bucket closes; point to the next finalize time.
 function getNextExportTime() {
  const now = new Date();
  const mins = now.getHours() * 60 + now.getMinutes();
  let best = Infinity, bestFin = null;
  for (const b of SORT_BUCKETS) {
   const fin = (b.close + 6) % 1440;
   const d = (fin - mins + 1440) % 1440;
   if (d < best) { best = d; bestFin = fin; }
  }
  if (bestFin === null) return '';
  const tag = `:${String(bestFin % 60).padStart(2, '0')}`;
  return best === 0 ? `now (${tag})` : `in ${best} min (${tag})`;
 }

 // ---------- persistent storage (survives full page reloads / origin changes) ----------
 // Tampermonkey's GM storage is shared across all tabs/pages/origins, unlike
 // session/localStorage which the FCLM portal does not share between its report
 // pages. Falls back to localStorage if GM_* isn't granted.
 function store(key, val) {
  try { if (typeof GM_setValue === 'function') { GM_setValue(key, val); return; } } catch (e) { /* */ }
  try { localStorage.setItem(key, val); } catch (e) { /* */ }
 }
 function load(key, dflt) {
  try { if (typeof GM_getValue === 'function') { const v = GM_getValue(key, undefined); return v === undefined ? dflt : v; } } catch (e) { /* */ }
  try { const v = localStorage.getItem(key); return v === null ? dflt : v; } catch (e) { /* */ }
  return dflt;
 }
 function loadJSON(key, dflt) { try { return JSON.parse(load(key, '') || ''); } catch (e) { return dflt; } }
 function saveJSON(key, obj) { store(key, JSON.stringify(obj)); }

 const SHIFT_RESET_MS = 9 * 60 * 60 * 1000; // a saved session older than this (or a different shift) starts fresh

 // ---------- session state ----------
 const blankTotals = () => ({
  sortable: 0, linear: 0, mech: 0, xdLoaded: 0,
  hoursPosted: [], tphReadings: [], cphReadings: [],
  boxMixReadings: [], linearUPH: [], amzlUPH: [], dduUPH: [],
  shift: '', lastTs: 0,
 });

 let sessionTotals = blankTotals();
 let sessionMHE = { linearUPH: 0, amzlUPH: 0, dduUPH: 0, mech: 0, exported: false, shift: '', hour: 0, ts: 0 };
 let sessionSC = { sortable: 0, tph: 0, cph: 0, hc: 0, xdLoaded: 0, boxMix: 0, boxTypes: {}, shift: '', hour: 0, ts: 0 };
 // Goal model mirrors the MIA2 tracker. Per-hour goals are derived from the plans/
 // targets, the sort length, and which hour the break falls in. H1 runs at start-up
 // pace and the break hour runs reduced, so we plan less volume/rate for those hours.
 const STARTUP_FACTOR = 0.88; // H1 ramp-up
 const BREAK_FACTOR = 0.75;   // the hour the break lands in
 let goals = {
  sortable: 21000, xd: 1300, cph: 12, tphTarget: 75,
  linearPlan: 0, mechPlan: 0,
  sortLength: 5, breakLength: 0.25, breakHour: 3,
 };
 function procTime() { return Math.max(0.1, (goals.sortLength || 5) - (goals.breakLength || 0)); }
 function rateScale() { return (goals.sortLength || 5) / procTime(); } // hourly-rate inflation (E3 logic)
 function hourFactor(h) {
  if (h === 1) return STARTUP_FACTOR;
  if (h === goals.breakHour) return BREAK_FACTOR;
  return 1;
 }
 function tphGoalFor(h) { return Math.round((goals.tphTarget || 75) * rateScale() * hourFactor(h)); }
 function cphGoalFor(h) { return +((goals.cph || 12) * rateScale() * hourFactor(h)).toFixed(2); }
 function linearGoalFor(h) { return Math.round((goals.linearPlan || 0) / procTime() * hourFactor(h)); }
 function mechGoalFor(h) { return Math.round((goals.mechPlan || 0) / procTime() * hourFactor(h)); }
 function xdGoalFor(h) { return Math.round((goals.xd || 0) / procTime() * hourFactor(h)); }
 function sortableGoalFor(h) { return Math.round((goals.sortable || 0) / procTime() * hourFactor(h)); }
 let goalsSet = false;
 let lastFire = '—';

 (function loadState() {
  const si = getReportShiftAndHour();
  const now = Date.now();
  const today = new Date().toISOString().slice(0, 10);

  // Webhooks: stored per-machine, never in the repo.
  for (const k of WEBHOOK_KEYS) webhooks[k] = load('mia2_webhook_' + k, '') || '';

  // Goals: persist across days, but re-prompt once on a new day.
  const g = loadJSON('mia2_goals', null);
  if (g && g.sortable) {
   goals = {
    sortable: g.sortable || 21000,
    xd: g.xd || 1300,
    cph: g.cph || 12,
    tphTarget: g.tphTarget || (Array.isArray(g.tphHours) ? g.tphHours[1] : g.tph) || 75,
    linearPlan: g.linearPlan || g.linear || 0,
    mechPlan: g.mechPlan || g.mech || 0,
    sortLength: g.sortLength || 5,
    breakLength: (g.breakLength != null) ? g.breakLength : 0.25,
    breakHour: (g.breakHour != null) ? g.breakHour : 3,
   };
   goalsSet = (g.date === today);
  }

  // Cumulative shift totals: keep if same shift name and recent, else reset.
  const t = loadJSON('mia2_session', null);
  if (t && t.shift === si.shift && (now - (t.lastTs || 0)) < SHIFT_RESET_MS) {
   sessionTotals = Object.assign(blankTotals(), t);
  }

  // Latest MHE snapshot (used by the SC message). Drop if stale.
  const m = loadJSON('mia2_mhe', null);
  if (m && (now - (m.ts || 0)) < SHIFT_RESET_MS) sessionMHE = Object.assign(sessionMHE, m);

  // Latest SC snapshot (this-hour Sortable Total, used by the MHE Linear calc). Drop if stale.
  const sc = loadJSON('mia2_sc', null);
  if (sc && (now - (sc.ts || 0)) < SHIFT_RESET_MS) sessionSC = Object.assign(sessionSC, sc);
 })();

 function persistAll() {
  sessionTotals.lastTs = Date.now();
  saveJSON('mia2_session', sessionTotals);
  saveJSON('mia2_mhe', sessionMHE);
  saveJSON('mia2_sc', sessionSC);
 }

 // ---------- helpers ----------
 function cleanText(v) { return (v || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').replace(/,/g, '').trim(); }
 function oneLine(s) { return String(s == null ? '' : s).replace(/\s{2,}/g, ' ').trim(); }
 function csvEscape(v) { return `"${String(v ?? '').replace(/"/g, '""')}"`; }
 function num(s) { return parseFloat(String(s ?? '0').replace(/,/g, '')) || 0; }
 function fmt(n) { return Math.round(Math.abs(parseFloat(n) || 0)).toLocaleString('en-US'); }
 function fmtK(n) { n = parseFloat(n) || 0; return n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(Math.round(n)); }
 function avg(arr) { return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0; }
 function nowTime() { return new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }); }
 function attrEsc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }

 function getVisibleTables() {
  return Array.from(document.querySelectorAll('table')).filter(t => {
   const r = t.getBoundingClientRect();
   return r.width > 0 && r.height > 0 && cleanText(t.innerText).length > 0;
  });
 }

 // ---------- reliable page detection ----------
 function detectPageType() {
  // Detection keys off the FIRST cell of each row only. The SC Inspector page
  // contains "Linear"/"Mechlite" as attribute values in non-label columns, so
  // scanning every cell falsely flags it as MHE. The reliable signals are:
  //   SC  -> a row whose label is "Sortable Total" / "Cross Dock Total"
  //   MHE -> a "MHE_TYPE" header row, or a row labelled LINEAR/MECHLITE/UNKNOWN/NONCONMANUAL
  let hasSortableTotal = false, hasCrossDock = false, hasMheHeader = false;
  const mheRowLabels = new Set();

  getVisibleTables().forEach(table => {
   Array.from(table.querySelectorAll('tr')).forEach(tr => {
    const firstCell = tr.querySelector('td,th');
    const f = cleanText(firstCell ? firstCell.innerText : '').toUpperCase();
    if (f === 'SORTABLE TOTAL') hasSortableTotal = true;
    if (f === 'CROSS DOCK TOTAL') hasCrossDock = true;
    if (f === 'MHE_TYPE') hasMheHeader = true;
    if (f === 'LINEAR' || f === 'MECHLITE' || f === 'UNKNOWN' || f === 'NONCONMANUAL') mheRowLabels.add(f);
   });
  });

  // SC Inspector is definitive when those total rows are present.
  if (hasSortableTotal || hasCrossDock) return 'SC';
  // MHE PPA view: MHE_TYPE header, or the type names sitting as a row's label.
  if (hasMheHeader || mheRowLabels.size >= 1) return 'MHE';
  return 'SC';
 }

 // ---------- parsing ----------
 function parseMetrics(allRows) {
  const sc = {};
  const mhe = {};
  // Box Mix = (Medium + Large + Extra Large + Non-Conveyable + Non-Conveyable Plus)
  // container-built units / Sortable Total. Sortable Total (total volume) INCLUDES
  // XS + Small — they count in the denominator, just not the numerator.
  const BOX_MIX = ['Medium', 'Large', 'Extra Large', 'Non-Conveyable', 'Non-Conveyable Plus'];
  let boxMixNum = 0, sortableTotal = 0;
  let linearUnits = 0, amzlUnits = 0, dduUnits = 0, nonconUnits = 0;
  let linearHrs = 0, amzlHrs = 0, dduHrs = 0;
  const boxTypes = {};

  allRows.forEach(row => {
   const key = (row[0] || '').trim();
   const laborProc = (row[2] || '').trim();
   const size = (row[5] || '').trim();
   // Units = first numeric value at/after the size column. Aggregated rows put units at
   // col 6; rows broken out by Pallet/Cart/Shuttle push units to col 8. Scanning makes
   // both layouts work — reading col 8 outright misreads aggregated rows as the hours col.
   let units = 0;
   for (let ci = 6; ci < row.length; ci++) {
    const cell = (row[ci] || '').trim();
    if (/^-?[\d,]+(\.\d+)?$/.test(cell)) { units = num(cell); break; }
   }

   // --- SC Inspector TABLE_2 (first occurrence wins; later aggregate rows reuse
   //     these labels with blank columns and must not overwrite the real values) ---
   if (key === 'Sortable Total' && sc.sortableUnits === undefined) { sc.sortableUnits = num(row[1]); sc.tph = num(row[4]); sortableTotal = num(row[1]); }
   if (key === 'Cross Dock Total' && sc.xdLoaded === undefined) { sc.xdLoaded = num(row[1]); sc.cph = num(row[4]); }
   if (key === 'Warehouse Total' && sc.warehouseHrs === undefined) sc.warehouseHrs = num(row[3]);
   if (key === 'Support Total' && sc.supportHrs === undefined) sc.supportHrs = num(row[3]);

   // --- MHE PPA (MHE_TYPE view) col A=type, B=units, F=hrs_total ---
   // Mapping: AMZL = MECHLITE, DDU = UNKNOWN.
   const type = key.toUpperCase().trim();
   if (type === 'LINEAR') { linearUnits += num(row[1]); linearHrs += num(row[5]); }
   if (type === 'MECHLITE') { amzlUnits += num(row[1]); amzlHrs += num(row[5]); }
   if (type === 'UNKNOWN') { dduUnits += num(row[1]); dduHrs += num(row[5]); }
   if (type === 'NONCONMANUAL') { nonconUnits += num(row[1]); }

   // --- Box mix (SC Inspector TABLE_3 Container Building rows) ---
   if (laborProc === 'Container Building - Automatic' || laborProc === 'Container Building') {
    if (BOX_MIX.includes(size)) boxMixNum += units;
    const k = size === 'Extra Large' ? 'LARGE+' : size === 'Large' ? 'LARGE' :
     size === 'Medium' ? 'MED' : size === 'Non-Conveyable Plus' ? 'NC+' :
     size === 'Non-Conveyable' ? 'NC' : size === 'Small' ? 'SMALL' :
     size === 'Extra Small' ? 'XS' : null;
    if (k) boxTypes[k] = (boxTypes[k] || 0) + units;
   }
  });

  sc.hc = Math.round((sc.warehouseHrs || 0) - (sc.supportHrs || 0));
  sc.boxMix = sortableTotal > 0 ? (boxMixNum / sortableTotal * 100) : 0;
  sc.boxTypes = boxTypes;

  // Mech = AMZL (UNKNOWN) + DDU (MECHLITE) + NONCONMANUAL units; Linear = LINEAR units.
  // Both are this-hour unit counts that live on the MHE page only.
  mhe.linearUnits = linearUnits;
  mhe.mech = (amzlUnits || 0) + (dduUnits || 0) + (nonconUnits || 0);
  mhe.linearUPH = linearHrs > 0 ? Math.round(linearUnits / linearHrs) : 0;
  mhe.amzlUPH = amzlHrs > 0 ? Math.round(amzlUnits / amzlHrs) : 0;
  mhe.dduUPH = dduHrs > 0 ? Math.round(dduUnits / dduHrs) : 0;
  mhe.hasData = (linearUnits + amzlUnits + dduUnits + nonconUnits) > 0;

  console.log('[MIA2] SC — Sortable:', sc.sortableUnits, 'HC:', sc.hc);
  console.log('[MIA2] MHE — LINEAR:', linearUnits, 'AMZL:', amzlUnits, 'DDU:', dduUnits, 'NONCON:', nonconUnits, 'Mech:', mhe.mech);

  return { sc, mhe };
 }

 function updateTotals(metrics, shiftInfo, pageType) {
  const sc = metrics.sc, mhe = metrics.mhe;
  const hour = shiftInfo.hour;
  sessionTotals.shift = shiftInfo.shift;
  if (pageType === 'SC') {
   if (!sessionTotals.hoursPosted.includes(hour)) {
    sessionTotals.sortable += sc.sortableUnits || 0;
    sessionTotals.xdLoaded += sc.xdLoaded || 0;
    sessionTotals.hoursPosted.push(hour);
   }
   if (sc.tph) sessionTotals.tphReadings.push(sc.tph);
   if (sc.cph) sessionTotals.cphReadings.push(sc.cph);
   if (sc.boxMix) sessionTotals.boxMixReadings.push(sc.boxMix);
   // This-hour Sortable Total (total volume) — the MHE message needs it to compute
   // Linear = total volume - mech (which includes automatic linear, absent on the MHE page).
   sessionSC = {
    sortable: sc.sortableUnits || 0, tph: sc.tph || 0, cph: sc.cph || 0, hc: sc.hc || 0,
    xdLoaded: sc.xdLoaded || 0, boxMix: sc.boxMix || 0, boxTypes: sc.boxTypes || {},
    shift: shiftInfo.shift, hour, ts: Date.now(),
   };
  }
  if (pageType === 'MHE' && mhe.hasData) {
   sessionMHE.exported = true;
   sessionMHE.mech = mhe.mech;
   sessionMHE.linearUPH = mhe.linearUPH;
   sessionMHE.amzlUPH = mhe.amzlUPH;
   sessionMHE.dduUPH = mhe.dduUPH;
   sessionMHE.shift = shiftInfo.shift;
   sessionMHE.hour = hour;
   sessionMHE.ts = Date.now();
   if (mhe.linearUPH) sessionTotals.linearUPH.push(mhe.linearUPH);
   if (mhe.amzlUPH) sessionTotals.amzlUPH.push(mhe.amzlUPH);
   if (mhe.dduUPH) sessionTotals.dduUPH.push(mhe.dduUPH);
  }
  persistAll();
 }

 // ---------- payloads ----------
 function signed(n, dec) { const v = +n; const s = v >= 0 ? '+' : '−'; return `${s}${Math.abs(v).toFixed(dec)}`; }

 // Box-size breakdown ordered smallest -> largest (NC/NC+ last as non-conveyables).
 const BOX_ORDER = ['XS', 'SMALL', 'MED', 'LARGE', 'LARGE+', 'NC', 'NC+'];
 function boxLineFrom(boxTypes) {
  const entries = Object.entries(boxTypes || {}).filter(([, v]) => v > 0);
  entries.sort((a, b) => {
   const ia = BOX_ORDER.indexOf(a[0]), ib = BOX_ORDER.indexOf(b[0]);
   return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  return oneLine(entries.map(([k, v]) => `${k}: ${fmt(v)}`).join(' | ')) || '—';
 }

 function buildSCPayload(metrics, shiftInfo) {
  const sc = metrics.sc;
  const tphGoal = tphGoalFor(shiftInfo.hour);
  const cphGoal = cphGoalFor(shiftInfo.hour);
  const tphEmoji = sc.tph >= tphGoal ? '🟢' : sc.tph >= tphGoal * 0.9 ? '🟡' : '🔴';
  const cphEmoji = sc.cph >= cphGoal ? '🟢' : sc.cph >= cphGoal * 0.9 ? '🟡' : '🔴';
  const hcEmoji = sc.hc <= 90 ? '🟢' : sc.hc <= 105 ? '🟡' : '🔴';
  const tphDev = Math.round(sc.tph || 0) - tphGoal;
  const cphDev = (sc.cph || 0) - cphGoal;

  // Processed (shift-to-date, includes this hour) vs remaining against the goal.
  const processed = sessionTotals.sortable || 0;
  const left = Math.max(0, (goals.sortable || 0) - processed);
  const pct = goals.sortable ? Math.round(processed / goals.sortable * 100) : 0;
  const volEmoji = pct >= 95 ? '🟢' : pct >= 80 ? '🟡' : '🔴';

  const boxLine = boxLineFrom(sc.boxTypes);

  return {
   shift: shiftInfo.shift,
   hour: `H${shiftInfo.hour}`,
   time: nowTime(),
   sortable: fmt(sc.sortableUnits || 0),
   tph: `${tphEmoji} ${Math.round(sc.tph || 0)}`,
   tph_goal: String(tphGoal),
   tph_dev: signed(tphDev, 0),
   cph: `${cphEmoji} ${(sc.cph || 0).toFixed(2)}`,
   cph_goal: String(cphGoal),
   cph_dev: signed(cphDev, 2),
   hc: `${hcEmoji} ${sc.hc || 0}`,
   xd_loaded: fmt(sc.xdLoaded || 0),
   box_mix: `${(sc.boxMix || 0).toFixed(1)}%`,
   box_types: boxLine,
   vol_processed: `${volEmoji} ${fmt(processed)}`,
   vol_left: fmt(left),
   vol_goal: fmt(goals.sortable || 0),
   vol_pct: `${pct}%`,
  };
 }

 function buildMHEPayload(metrics, shiftInfo) {
  const mhe = metrics.mhe;
  const mech = mhe.mech || 0;
  // Linear = total volume (SC Sortable Total) - mech. This captures automatic linear,
  // which isn't on the MHE page. Needs the SC export for this same hour.
  const haveSC = sessionSC.sortable > 0 && sessionSC.shift === shiftInfo.shift && sessionSC.hour === shiftInfo.hour;
  const linearUnits = haveSC ? Math.max(0, sessionSC.sortable - mech) : null;
  const linearDisplay = haveSC ? fmt(linearUnits) : '—';
  const lGoal = linearGoalFor(shiftInfo.hour);
  const mGoal = mechGoalFor(shiftInfo.hour);
  const linearDev = (haveSC && lGoal) ? signed(linearUnits - lGoal, 0) : '—';
  const mechDev = mGoal ? signed(mech - mGoal, 0) : '—';
  return {
   shift: shiftInfo.shift,
   hour: `H${shiftInfo.hour}`,
   time: nowTime(),
   linear: linearDisplay,
   linear_goal: lGoal ? fmt(lGoal) : '—',
   linear_dev: linearDev,
   mech: fmt(mech),
   mech_goal: mGoal ? fmt(mGoal) : '—',
   mech_dev: mechDev,
   linear_uph: String(mhe.linearUPH || 0),
   amzl_uph: String(mhe.amzlUPH || 0),
   ddu_uph: String(mhe.dduUPH || 0),
  };
 }

 // True once BOTH halves (SC + MHE) are stored for this shift+hour.
 function pairReady(shiftInfo) {
  const scOk = sessionSC.shift === shiftInfo.shift && sessionSC.hour === shiftInfo.hour && sessionSC.ts > 0;
  const mhOk = sessionMHE.exported && sessionMHE.shift === shiftInfo.shift && sessionMHE.hour === shiftInfo.hour;
  return scOk && mhOk;
 }

 // One message built entirely from the stored SC + MHE halves for the hour.
 function buildCombinedPayload(shiftInfo) {
  const h = shiftInfo.hour;
  const sc = sessionSC;
  const mech = sessionMHE.mech || 0;
  const sortable = sc.sortable || 0;
  const linear = Math.max(0, sortable - mech);

  const tphGoal = tphGoalFor(h), cphGoal = cphGoalFor(h);
  const lGoal = linearGoalFor(h), mGoal = mechGoalFor(h);
  const tphEmoji = sc.tph >= tphGoal ? '🟢' : sc.tph >= tphGoal * 0.9 ? '🟡' : '🔴';
  const cphEmoji = sc.cph >= cphGoal ? '🟢' : sc.cph >= cphGoal * 0.9 ? '🟡' : '🔴';
  const hcEmoji = sc.hc <= 90 ? '🟢' : sc.hc <= 105 ? '🟡' : '🔴';

  const processed = sessionTotals.sortable || 0;
  const left = Math.max(0, (goals.sortable || 0) - processed);
  const pct = goals.sortable ? Math.round(processed / goals.sortable * 100) : 0;
  const volEmoji = pct >= 95 ? '🟢' : pct >= 80 ? '🟡' : '🔴';

  const xdProc = sessionTotals.xdLoaded || 0;
  const xdLeft = Math.max(0, (goals.xd || 0) - xdProc);
  const xdPct = goals.xd ? Math.round(xdProc / goals.xd * 100) : 0;
  const xdEmoji = xdPct >= 95 ? '🟢' : xdPct >= 80 ? '🟡' : '🔴';

  const boxLine = boxLineFrom(sc.boxTypes);

  const xdHr = xdGoalFor(h);
  const tphR = Math.round(sc.tph || 0);
  const cphV = sc.cph || 0;
  const xdV = sc.xdLoaded || 0;

  return {
   shift: shiftInfo.shift,
   hour: `H${h}`,
   time: nowTime(),
   hc: `${hcEmoji} ${sc.hc || 0}`,
   sortable: (function () { const g = sortableGoalFor(h); return g ? `${fmt(sortable)} (goal ${fmt(g)}, ${signed(sortable - g, 0)})` : fmt(sortable); })(),
   // value (goal X, ±dev) — one variable per metric
   tph: `${tphEmoji} ${tphR} (goal ${tphGoal}, ${signed(tphR - tphGoal, 0)})`,
   cph: `${cphEmoji} ${cphV.toFixed(2)} (goal ${cphGoal}, ${signed(cphV - cphGoal, 2)})`,
   linear: lGoal ? `${fmt(linear)} (goal ${fmt(lGoal)}, ${signed(linear - lGoal, 0)})` : fmt(linear),
   mech: mGoal ? `${fmt(mech)} (goal ${fmt(mGoal)}, ${signed(mech - mGoal, 0)})` : fmt(mech),
   xd: xdHr ? `${fmt(xdV)} (goal ${fmt(xdHr)}, ${signed(xdV - xdHr, 0)})` : fmt(xdV),
   build_rates: `Linear CB ${sessionMHE.linearUPH || 0} | AMZL ${sessionMHE.amzlUPH || 0} | DDU ${sessionMHE.dduUPH || 0}`,
   volume: `${volEmoji} ${fmt(processed)} done | ${fmt(left)} left of ${fmt(goals.sortable || 0)} (${pct}%)`,
   crossdock: `${xdEmoji} ${fmt(xdProc)} done | ${fmt(xdLeft)} left of ${fmt(goals.xd || 0)} (${xdPct}%)`,
   box_mix: `${(sc.boxMix || 0).toFixed(1)}%`,
   box_types: boxLine,
  };
 }

 // Read every row currently visible on the page (same extraction the export uses).
 function collectVisibleRows() {
  const allRows = [];
  getVisibleTables().forEach(table => {
   Array.from(table.querySelectorAll('tr')).forEach(tr => {
    const r = Array.from(tr.querySelectorAll('th,td')).map(c => cleanText(c.innerText));
    if (r.length && r.some(c => c !== '')) allRows.push(r);
   });
  });
  return allRows;
 }

 function getRecapDefaults() {
  // Pull straight from whatever the SC Inspector is currently showing. Set the PPA
  // date/time range to span start-of-sort -> end-of-sort and the totals on the page
  // ARE the shift aggregates, so we read them live (always in sync with the page)
  // instead of summing hourly exports.
  const sc = parseMetrics(collectVisibleRows()).sc;
  const onSCPage = sc.sortableUnits !== undefined;
  return {
   onSCPage,
   shift: getReportShiftAndHour().shift,
   end_time: nowTime(),
   vol_planned: goals.sortable || 0,
   vol_processed: sc.sortableUnits || 0,
   tph_planned: goals.tphTarget || 75,
   tph_achieved: Math.round(sc.tph || 0),
   xd_planned: goals.xd || 0,
   xd_processed: sc.xdLoaded || 0,
   cph_planned: goals.cph || 12,
   cph_achieved: +((sc.cph || 0).toFixed(2)),
   box_mix: Math.round(sc.boxMix || 0),
   hours_sorted: sessionTotals.hoursPosted.length,
  };
 }

 // Builds the recap message from raw values (defaults or user-edited in the modal).
 function buildRecapPayload(v, shiftInfo) {
  const volPct = v.vol_planned ? Math.round(v.vol_processed / v.vol_planned * 100) : 0;
  const xdPct = v.xd_planned ? Math.round(v.xd_processed / v.xd_planned * 100) : 0;
  const volEmoji = volPct >= 95 ? '🟢' : volPct >= 85 ? '🟡' : '🔴';
  const xdEmoji = xdPct >= 95 ? '🟢' : xdPct >= 85 ? '🟡' : '🔴';
  const tphEmoji = v.tph_achieved >= v.tph_planned ? '🟢' : v.tph_achieved >= v.tph_planned * 0.9 ? '🟡' : '🔴';
  const cphEmoji = v.cph_achieved >= v.cph_planned ? '🟢' : v.cph_achieved >= v.cph_planned * 0.9 ? '🟡' : '🔴';
  return {
   shift: shiftInfo.shift,
   hour: `H1-H${v.hours_sorted || sessionTotals.hoursPosted.length}`,
   time: nowTime(),
   end_time: v.end_time || '',
   vol_planned: fmt(v.vol_planned),
   vol_processed: `${volEmoji} ${fmt(v.vol_processed)}`,
   tph_planned: String(v.tph_planned),
   tph_achieved: `${tphEmoji} ${v.tph_achieved}`,
   xd_planned: fmt(v.xd_planned),
   xd_processed: `${xdEmoji} ${fmt(v.xd_processed)}`,
   xd_achieved: `${xdEmoji} ${fmt(v.xd_processed)}`,
   cph_planned: String(v.cph_planned),
   cph_achieved: `${cphEmoji} ${(+v.cph_achieved).toFixed(2)}`,
   box_mix: `${Math.round(v.box_mix)}%`,
   hours_sorted: String(v.hours_sorted || sessionTotals.hoursPosted.length),
  };
 }

 // ---------- slack ----------
 async function sendToSlack(payload, label, webhook) {
  if (!isHook(webhook)) {
   lastFire = '⚠ no webhook set';
   updateStatus('⚠ No Slack webhook set for this message — click "⚙ Webhooks" to add it', true);
   refreshBox();
   return;
  }
  try {
   await fetch(webhook, {
    method: 'POST', mode: 'no-cors',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
   });
   lastFire = `✅ ${label}`;
   updateStatus(`✅ ${label} posted to Slack`);
   refreshBox();
  } catch (e) {
   lastFire = `❌ ${label} failed`;
   updateStatus(`❌ Slack failed: ${e.message}`, true);
   refreshBox();
  }
 }

 // ---------- webhooks modal ----------
 function showWebhookModal() {
  const existing = document.getElementById('mia2-webhook-modal');
  if (existing) { existing.remove(); return; }
  const modal = document.createElement('div');
  modal.id = 'mia2-webhook-modal';
  Object.assign(modal.style, {
   position: 'fixed', top: '50%', left: '50%', zIndex: '9999999',
   transform: 'translate(-50%,-50%)', background: '#1a1d27', color: 'white',
   padding: '24px 28px', borderRadius: '14px',
   boxShadow: '0 8px 40px rgba(0,0,0,0.7)', minWidth: '440px', maxWidth: '92vw',
   fontFamily: 'Arial,sans-serif', border: '1px solid #2a2d3a',
  });
  const rows = [
   ['SC — Sortable / TPH / CPH', 'wh_sc', webhooks.sc],
   ['MHE — Linear / Mech UPH', 'wh_mhe', webhooks.mhe],
   ['Recap — End of Sort', 'wh_recap', webhooks.recap],
   ['Combined — one-message mode (optional)', 'wh_combined', webhooks.combined],
  ];
  modal.innerHTML = `
   <div style="font-size:15px;font-weight:700;color:#ff9900;margin-bottom:6px;">⚙ Slack Webhooks</div>
   <div style="font-size:11px;color:#94a3b8;margin-bottom:14px;line-height:1.5;">
    Stored only in Tampermonkey on this machine — never committed to the repo. Paste the
    <b>hooks.slack.com</b> trigger URL for each message. Leave <b>Combined</b> blank to keep the
    separate SC + MHE messages.
   </div>
   <div style="display:flex;flex-direction:column;gap:10px;margin-bottom:16px;">
    ${rows.map(([label, id, val]) => `
     <div>
      <div style="font-size:10px;color:#94a3b8;margin-bottom:3px;">${label}</div>
      <input id="${id}" value="${attrEsc(val)}" type="text" spellcheck="false"
       placeholder="https://hooks.slack.com/triggers/..."
       style="width:100%;box-sizing:border-box;background:#0f1117;border:1px solid #2a2d3a;
       color:white;padding:7px 10px;border-radius:6px;font-size:12px;font-weight:600;">
     </div>`).join('')}
   </div>
   <div style="display:flex;gap:10px;">
    <button id="mia2-save-wh" style="flex:2;background:#ff9900;color:#000;border:none;
     padding:10px;border-radius:8px;font-weight:700;cursor:pointer;font-size:13px;">Save Webhooks</button>
    <button id="mia2-clear-wh" style="flex:1;background:#7f1d1d;color:#fff;border:none;
     padding:10px;border-radius:8px;font-weight:700;cursor:pointer;font-size:13px;">Clear</button>
    <button id="mia2-cancel-wh" style="flex:1;background:#374151;color:white;border:none;
     padding:10px;border-radius:8px;font-weight:700;cursor:pointer;font-size:13px;">Cancel</button>
   </div>`;
  document.body.appendChild(modal);
  document.getElementById('mia2-save-wh').addEventListener('click', () => {
   const vals = {
    sc: document.getElementById('wh_sc').value.trim(),
    mhe: document.getElementById('wh_mhe').value.trim(),
    recap: document.getElementById('wh_recap').value.trim(),
    combined: document.getElementById('wh_combined').value.trim(),
   };
   const bad = WEBHOOK_KEYS.filter(k => vals[k] && !isHook(vals[k]));
   if (bad.length) { updateStatus(`⚠ Not a hooks.slack.com URL: ${bad.join(', ')} — check and re-save`, true); return; }
   for (const k of WEBHOOK_KEYS) { webhooks[k] = vals[k]; store('mia2_webhook_' + k, vals[k]); }
   modal.remove();
   refreshBox();
   const setCount = WEBHOOK_KEYS.filter(k => isHook(webhooks[k])).length;
   updateStatus(`✅ Webhooks saved (${setCount}/4 set)`);
  });
  document.getElementById('mia2-clear-wh').addEventListener('click', () => {
   for (const k of WEBHOOK_KEYS) { webhooks[k] = ''; store('mia2_webhook_' + k, ''); }
   modal.remove(); refreshBox();
   updateStatus('🧹 Webhooks cleared from this machine');
  });
  document.getElementById('mia2-cancel-wh').addEventListener('click', () => modal.remove());
 }

 // ---------- goals modal ----------
 function showGoalsModal() {
  const existing = document.getElementById('mia2-goals-modal');
  if (existing) { existing.remove(); return; }
  const modal = document.createElement('div');
  modal.id = 'mia2-goals-modal';
  Object.assign(modal.style, {
   position: 'fixed', top: '50%', left: '50%', zIndex: '9999999',
   transform: 'translate(-50%,-50%)', background: '#1a1d27', color: 'white',
   padding: '24px 28px', borderRadius: '14px',
   boxShadow: '0 8px 40px rgba(0,0,0,0.7)', minWidth: '300px',
   fontFamily: 'Arial,sans-serif', border: '1px solid #2a2d3a',
  });
  modal.innerHTML = `
   <div style="font-size:15px;font-weight:700;color:#ff9900;margin-bottom:14px;">🎯 Set Shift Goals</div>
   <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px;">
    ${[['Sortable Plan', 'g_sortable', goals.sortable], ['XD Plan', 'g_xd', goals.xd],
       ['Linear Plan', 'g_linear', goals.linearPlan], ['Mech Plan', 'g_mech', goals.mechPlan],
       ['TPH Target', 'g_tph', goals.tphTarget], ['CPH Target', 'g_cph', goals.cph],
       ['Sort Length (hrs)', 'g_len', goals.sortLength], ['Break (hrs)', 'g_blen', goals.breakLength],
       ['Break Hour (0=none)', 'g_bhr', goals.breakHour]]
     .map(([label, id, val]) => `
      <div>
       <div style="font-size:10px;color:#94a3b8;margin-bottom:3px;">${label}</div>
       <input id="${id}" value="${val}" type="number" step="any"
        style="width:100%;background:#0f1117;border:1px solid #2a2d3a;
        color:white;padding:7px 10px;border-radius:6px;font-size:14px;font-weight:600;">
      </div>`).join('')}
   </div>
   <div id="g_preview" style="font-size:10px;color:#64748b;margin-bottom:14px;line-height:1.6;"></div>
   <div style="display:flex;gap:10px;">
    <button id="mia2-save-goals" style="flex:1;background:#ff9900;color:#000;border:none;
     padding:10px;border-radius:8px;font-weight:700;cursor:pointer;font-size:13px;">Save Goals</button>
    <button id="mia2-cancel-goals" style="flex:1;background:#374151;color:white;border:none;
     padding:10px;border-radius:8px;font-weight:700;cursor:pointer;font-size:13px;">Cancel</button>
   </div>`;
  document.body.appendChild(modal);
  const readForm = () => {
   goals.sortable = +document.getElementById('g_sortable').value || 21000;
   goals.xd = +document.getElementById('g_xd').value || 1300;
   goals.linearPlan = +document.getElementById('g_linear').value || 0;
   goals.mechPlan = +document.getElementById('g_mech').value || 0;
   goals.tphTarget = +document.getElementById('g_tph').value || 75;
   goals.cph = +document.getElementById('g_cph').value || 12;
   goals.sortLength = +document.getElementById('g_len').value || 5;
   goals.breakLength = +document.getElementById('g_blen').value || 0;
   goals.breakHour = +document.getElementById('g_bhr').value || 0;
  };
  const renderPreview = () => {
   readForm();
   const hrs = goals.sortLength > 4 ? 5 : goals.sortLength > 3 ? 4 : 3;
   const cells = [];
   for (let h = 1; h <= hrs; h++) {
    const tag = h === 1 ? ' (start-up)' : (h === goals.breakHour ? ' (break)' : '');
    cells.push(`H${h}: TPH ${tphGoalFor(h)}${tag}`);
   }
   document.getElementById('g_preview').innerHTML = 'Computed → ' + cells.join(' · ');
  };
  ['g_sortable', 'g_xd', 'g_linear', 'g_mech', 'g_tph', 'g_cph', 'g_len', 'g_blen', 'g_bhr']
   .forEach(id => document.getElementById(id).addEventListener('input', renderPreview));
  renderPreview();
  document.getElementById('mia2-save-goals').addEventListener('click', () => {
   readForm();
   goalsSet = true;
   const today = new Date().toISOString().slice(0, 10);
   saveJSON('mia2_goals', {
    sortable: goals.sortable, xd: goals.xd, cph: goals.cph, tphTarget: goals.tphTarget,
    linearPlan: goals.linearPlan, mechPlan: goals.mechPlan,
    sortLength: goals.sortLength, breakLength: goals.breakLength, breakHour: goals.breakHour, date: today,
   });
   modal.remove();
   refreshBox();
   updateStatus(`✅ Goals saved — Sort ${fmtK(goals.sortable)} | TPH tgt ${goals.tphTarget} | break H${goals.breakHour || '—'}`);
  });
  document.getElementById('mia2-cancel-goals').addEventListener('click', () => modal.remove());
 }

 // ---------- csv ----------
 function downloadCSV(filename, rows) {
  const csv = rows.map(r => r.map(csvEscape).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
 }

 function exportVisibleTables() {
  const tables = getVisibleTables();
  if (!tables.length) { alert('No visible tables found.'); return; }
  const allRows = [];
  const csvRows = [];
  const shiftInfo = getReportShiftAndHour();
  const pageType = detectPageType();
  csvRows.push(['Export Type', 'MIA2 PPA Visible Table Export']);
  csvRows.push(['Exported At', new Date().toISOString()]);
  csvRows.push(['Shift', shiftInfo.shift, 'Hour', shiftInfo.hour, 'Page', pageType]);
  csvRows.push([]);
  tables.forEach((table, idx) => {
   csvRows.push([`TABLE_${idx + 1}`]);
   const tableRows = Array.from(table.querySelectorAll('tr'))
    .map(tr => Array.from(tr.querySelectorAll('th,td')).map(c => cleanText(c.innerText)))
    .filter(r => r.length > 0 && r.some(c => c !== ''));
   csvRows.push(...tableRows);
   allRows.push(...tableRows);
   csvRows.push([]);
  });
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  downloadCSV(`MIA2_PPA_${pageType}_${stamp}.csv`, csvRows);

  const metrics = parseMetrics(allRows);
  updateTotals(metrics, shiftInfo, pageType);

  if (combinedMode()) {
   if (pairReady(shiftInfo)) {
    updateStatus(`📊⚡ H${shiftInfo.hour} — both pages in, posting combined...`);
    sendToSlack(buildCombinedPayload(shiftInfo), `H${shiftInfo.hour} combined → Combined webhook`, webhooks.combined);
   } else {
    const have = pageType, need = pageType === 'SC' ? 'MHE' : 'SC';
    lastFire = `⏳ H${shiftInfo.hour} ${have} stored — need ${need}`;
    updateStatus(`✅ ${have} H${shiftInfo.hour} stored — export the ${need} page to post`);
    refreshBox();
   }
   return;
  }

  if (pageType === 'MHE') {
   updateStatus(`⚡ MHE H${shiftInfo.hour} — posting UPH to Slack...`);
   sendToSlack(buildMHEPayload(metrics, shiftInfo), `H${shiftInfo.hour} MHE → MHE webhook`, webhooks.mhe);
  } else {
   updateStatus(`📊 SC H${shiftInfo.hour} — posting to Slack...`);
   sendToSlack(buildSCPayload(metrics, shiftInfo), `H${shiftInfo.hour} SC → SC webhook`, webhooks.sc);
  }
 }

 function exportPageText() {
  const rows = [['Export Type', 'MIA2 Full Page Text'], ['Exported At', new Date().toISOString()], []];
  const lines = cleanText(document.body.innerText)
   .split(/(?=Container Loading|Container Build|AMZL|DDU|Mechlite|UNKNOWN|Medium|Large|Non-Con)/g)
   .map(l => cleanText(l)).filter(l => l.length > 0);
  rows.push(['#', 'Text']);
  lines.forEach((l, i) => rows.push([i + 1, l]));
  downloadCSV(`MIA2_PAGE_TEXT_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`, rows);
 }

 function sendEndOfSort() {
  showRecapModal();
 }

 function showRecapModal() {
  const existing = document.getElementById('mia2-recap-modal');
  if (existing) { existing.remove(); return; }
  const d = getRecapDefaults();
  const fields = [
   ['Volume Planned', 'r_volp', d.vol_planned],
   ['Volume Processed', 'r_vola', d.vol_processed],
   ['TPH Planned', 'r_tphp', d.tph_planned],
   ['TPH Achieved', 'r_tpha', d.tph_achieved],
   ['XD Planned', 'r_xdp', d.xd_planned],
   ['XD Processed', 'r_xda', d.xd_processed],
   ['CPH Planned', 'r_cphp', d.cph_planned],
   ['CPH Achieved', 'r_cpha', d.cph_achieved],
   ['Box Mix %', 'r_bm', d.box_mix],
  ];
  const modal = document.createElement('div');
  modal.id = 'mia2-recap-modal';
  Object.assign(modal.style, {
   position: 'fixed', top: '50%', left: '50%', zIndex: '9999999',
   transform: 'translate(-50%,-50%)', background: '#1a1d27', color: 'white',
   padding: '22px 26px', borderRadius: '14px',
   boxShadow: '0 8px 40px rgba(0,0,0,0.7)', minWidth: '340px',
   fontFamily: 'Arial,sans-serif', border: '1px solid #2a2d3a',
  });
  modal.innerHTML = `
   <div style="font-size:15px;font-weight:700;color:#C00000;margin-bottom:4px;">🏁 End of Sort Recap</div>
   <div style="font-size:11px;color:${d.onSCPage ? '#22c55e' : '#f59e0b'};margin-bottom:14px;">
    ${d.onSCPage ? 'Auto-filled from the page (set range = full shift). Edit any value, then Send.' : '⚠ Open the SC Inspector with the full shift range to auto-fill — or type values below.'}
   </div>
   <div style="display:grid;grid-template-columns:1fr 1fr;gap:9px;margin-bottom:9px;">
    <div>
     <div style="font-size:10px;color:#94a3b8;margin-bottom:3px;">Shift</div>
     <input id="r_shift" value="${attrEsc(d.shift)}" type="text"
      style="width:100%;background:#0f1117;border:1px solid #2a2d3a;color:white;padding:7px 10px;border-radius:6px;font-size:14px;font-weight:600;">
    </div>
    <div>
     <div style="font-size:10px;color:#94a3b8;margin-bottom:3px;">End of Sort Time</div>
     <input id="r_end" value="${attrEsc(d.end_time)}" type="text"
      style="width:100%;background:#0f1117;border:1px solid #2a2d3a;color:white;padding:7px 10px;border-radius:6px;font-size:14px;font-weight:600;">
    </div>
   </div>
   <div style="display:grid;grid-template-columns:1fr 1fr;gap:9px;margin-bottom:16px;">
    ${fields.map(([label, id, val]) => `
     <div>
      <div style="font-size:10px;color:#94a3b8;margin-bottom:3px;">${label}</div>
      <input id="${id}" value="${val}" type="number" step="any"
       style="width:100%;background:#0f1117;border:1px solid #2a2d3a;
       color:white;padding:7px 10px;border-radius:6px;font-size:14px;font-weight:600;">
     </div>`).join('')}
   </div>
   <div style="display:flex;gap:10px;">
    <button id="mia2-send-recap" style="flex:1;background:#C00000;color:#fff;border:none;
     padding:10px;border-radius:8px;font-weight:700;cursor:pointer;font-size:13px;">Send Recap</button>
    <button id="mia2-cancel-recap" style="flex:1;background:#374151;color:white;border:none;
     padding:10px;border-radius:8px;font-weight:700;cursor:pointer;font-size:13px;">Cancel</button>
   </div>`;
  document.body.appendChild(modal);
  document.getElementById('mia2-cancel-recap').addEventListener('click', () => modal.remove());
  document.getElementById('mia2-send-recap').addEventListener('click', () => {
   const v = {
    end_time: document.getElementById('r_end').value.trim(),
    vol_planned: +document.getElementById('r_volp').value || 0,
    vol_processed: +document.getElementById('r_vola').value || 0,
    tph_planned: +document.getElementById('r_tphp').value || 0,
    tph_achieved: +document.getElementById('r_tpha').value || 0,
    xd_planned: +document.getElementById('r_xdp').value || 0,
    xd_processed: +document.getElementById('r_xda').value || 0,
    cph_planned: +document.getElementById('r_cphp').value || 0,
    cph_achieved: +document.getElementById('r_cpha').value || 0,
    box_mix: +document.getElementById('r_bm').value || 0,
    hours_sorted: d.hours_sorted,
   };
   const shiftInfo = { shift: document.getElementById('r_shift').value.trim() || d.shift };
   const recapHook = isHook(webhooks.recap) ? webhooks.recap : webhooks.sc;
   const recapLabel = recapHook === webhooks.recap
    ? '🏁 End of Sort recap → Recap webhook'
    : '🏁 End of Sort recap → SC webhook (set a Recap URL in ⚙ Webhooks)';
   modal.remove();
   sendToSlack(buildRecapPayload(v, shiftInfo), recapLabel, recapHook);
  });
 }

 // ---------- UI ----------
 function updateStatus(msg, isError) {
  const el = document.getElementById('mia2-status-msg');
  if (el) { el.textContent = msg; el.style.color = isError ? '#ef4444' : '#22c55e'; }
 }

 function refreshBox() {
  const box = document.getElementById('mia2-status-box');
  if (!box) return;
  const si = getReportShiftAndHour();
  const page = detectPageType();
  const pageColor = page === 'MHE' ? '#a78bfa' : '#38bdf8';
  const mheState = sessionMHE.exported ? `✅ mech ${fmt(sessionMHE.mech)}` : '⏳ not yet';
  const processed = sessionTotals.sortable || 0;
  const left = Math.max(0, (goals.sortable || 0) - processed);
  const pct = goals.sortable ? Math.round(processed / goals.sortable * 100) : 0;
  const hookCount = WEBHOOK_KEYS.filter(k => isHook(webhooks[k])).length;
  const hookColor = hookCount === 0 ? '#ef4444' : hookCount < 2 ? '#f59e0b' : '#22c55e';
  box.querySelector('#mia2-box-body').innerHTML = `
   <div>Reporting: <b>${si.shift}</b> — <b>H${si.hour}</b></div>
   <div>Detected page: <b style="color:${pageColor}">${page}</b></div>
   <div>Webhooks: <b style="color:${hookColor}">${hookCount}/4 set</b></div>
   <div>Next export: <b>${getNextExportTime()}</b></div>
   <div>Tables: <b>${getVisibleTables().length}</b></div>
   <div>MHE session: <b>${mheState}</b></div>
   <div>Goals: Sort <b>${fmtK(goals.sortable)}</b> | XD <b>${goals.xd}</b></div>
   <div>Volume: <b>${fmt(processed)}</b> done / <b>${fmt(left)}</b> left (<b>${pct}%</b>)</div>
   <div>Last fire: <b>${lastFire}</b></div>`;
 }

 function addButton(text, topPx, onClick, bg) {
  const btn = document.createElement('button');
  btn.textContent = text;
  Object.assign(btn.style, {
   position: 'fixed', top: `${topPx}px`, right: '20px', zIndex: '999999',
   padding: '10px 15px', background: bg || '#111827', color: 'white',
   border: 'none', borderRadius: '8px', cursor: 'pointer', fontSize: '12px',
   fontFamily: 'Arial,sans-serif', boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
   fontWeight: '700', minWidth: '170px', textAlign: 'center',
  });
  btn.addEventListener('click', onClick);
  document.body.appendChild(btn);
 }

 function addStatusBox() {
  const version = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '9.0.0';
  const box = document.createElement('div');
  box.id = 'mia2-status-box';
  Object.assign(box.style, {
   position: 'fixed', top: '260px', right: '20px', zIndex: '999998',
   padding: '12px 14px', background: '#1a1d27', color: 'white',
   border: '1px solid #2a2d3a', borderRadius: '10px', fontSize: '12px',
   fontFamily: 'Arial,sans-serif', boxShadow: '0 4px 16px rgba(0,0,0,0.5)',
   minWidth: '210px', lineHeight: '1.7',
  });
  box.innerHTML = `
   <div style="font-weight:700;color:#ff9900;margin-bottom:4px;">🟠 MIA2 Export v${version}</div>
   <div id="mia2-box-body"></div>
   <div id="mia2-status-msg" style="margin-top:5px;color:#94a3b8;font-size:11px;">Ready</div>`;
  document.body.appendChild(box);
  refreshBox();
 }

 function init() {
  addButton('Export MIA2 Tables', 20, exportVisibleTables, '#111827');
  addButton('Export Page Text', 60, exportPageText, '#374151');
  addButton('🎯 Set Shift Goals', 100, showGoalsModal, '#1d4ed8');
  addButton('⚙ Webhooks', 140, showWebhookModal, '#0f766e');
  addButton('🏁 End of Sort Recap', 180, sendEndOfSort, '#C00000');
  addStatusBox();
  setInterval(refreshBox, 30000);
  // First-run: make sure webhooks are set (nothing posts without them), then goals.
  const anyHook = WEBHOOK_KEYS.some(k => isHook(webhooks[k]));
  if (!anyHook) { setTimeout(showWebhookModal, 500); }
  else if (!goalsSet) { setTimeout(showGoalsModal, 500); }
  console.log('MIA2 Export Helper v9.0.0 loaded');
 }

 setTimeout(init, 3000);
})();
