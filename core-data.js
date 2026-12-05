/* =========================================================================
   LIBRARY LOADER — load Chart.js and SheetJS ourselves and wait for them,
   rather than relying on <script src> parse-order (unreliable in sandboxed
   preview iframes).
   ========================================================================= */
function loadScript(src){
  return new Promise((resolve, reject)=>{
    const s = document.createElement('script');
    s.src = src;
    s.onload = ()=>resolve(src);
    s.onerror = ()=>reject(new Error('Failed to load '+src));
    document.head.appendChild(s);
  });
}
const CHART_SOURCES = [
  'https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.4/chart.umd.min.js',
  'https://cdn.jsdelivr.net/npm/chart.js@4.4.4/dist/chart.umd.min.js',
  'https://unpkg.com/chart.js@4.4.4/dist/chart.umd.min.js'
];
const XLSX_SOURCES = [
  'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js',
  'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js',
  'https://unpkg.com/xlsx@0.18.5/dist/xlsx.full.min.js'
];
async function loadFirstWorking(sources, checkFn){
  for(const src of sources){
    try{ await loadScript(src); if(checkFn()) return true; }catch(e){ /* try next */ }
  }
  return checkFn();
}

/* =========================================================================
   DATA MODEL
   ========================================================================= */
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const MONTH_ALIASES = {jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11};

function n12(){ return new Array(12).fill(null); }
function uid(){ return 'id'+Math.random().toString(36).slice(2,10); }

/* BUGFIX (#18 — security): user-entered text (holding/account/category
   names, notes, etc.) gets interpolated straight into template strings
   that are then assigned to innerHTML all over this app. Without
   escaping, typing something like <img src=x onerror=alert(1)> into any
   name field runs as real HTML/JS in the page. Combined with the public
   anon Supabase key + open "allow anon full access" RLS policy (see
   README), anyone who knows/guesses your LEDGER_ID could write a
   malicious name/note into your data and have it execute in your browser
   next time you open the app (stored XSS). escapeHtml() neutralizes the
   five characters that matter for that (& < > " '); every place that
   prints free-typed text as HTML (not as a contenteditable's live
   textContent, which was already safe) now routes through this first. */
function escapeHtml(str){
  if(str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ---- category color palette (used across groups/investment types) ----
const PALETTE = ['#C9A961','#6FA491','#C06A46','#8FC0AC','#D98C64','#7FAE79','#9BB6C9','#B98BC9','#E4CE94','#5F8C7A'];

/* BUGFIX (#22): factored out of buildDefaultData() so the new "add a
   year" button can create a properly-shaped empty year too, instead of
   the year rollover being hardcoded to only ever know about 2025/2026. */
function emptyYearShape(){
  return { income: [], expenseGroups: [], investments: [], debts: [], savingsAccounts: [], retirementAccounts: [], savingsGoals: [], assets: [] };
}
function buildDefaultData(){
  return {
    2026: emptyYearShape(),
    2025: emptyYearShape()
  };
}

function buildDefaultPaymentPlan(){
  return { columns: [], rows: [] };
}

/* =========================================================================
   STATE + PERSISTENCE
   ========================================================================= */
let DATA = null;
let state = { year: 2026, month: 'ALL' };
let charts = {};
const STORAGE_KEY = 'ledger:data:v1';
/* BUGFIX (data loss risk): true only when the load itself genuinely
   failed (network/storage error) — NOT when the ledger is simply empty
   for a brand-new setup. auth.js checks this after loadData() and, if
   true, shows a retry screen instead of opening the app, so a network
   hiccup can never look like "no data" and get an empty ledger saved
   back over the real cloud copy. See the storage-bridge.js get() comment
   for the other half of this fix. */
let dataLoadFailed = false;

/* SAVE-CONFLICT GUARD. Every browser save stamps DATA.__save = {rev, by, at}. The price-refresh cron never touches
   that stamp, so it can't be mistaken for "someone else edited". Before saving we compare the cloud copy's stamp with
   the one we last loaded/wrote: if another device or tab saved in between, we stop instead of silently overwriting
   its edits. DEVICE_ID is new on every page load, so a second tab counts as "another device" too. */
const DEVICE_ID = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
let cloudRev = null;           // the revision this page last loaded or wrote (null = nothing known yet)
let saveConflictNotified = false;
function saveStampOf(obj){ return (obj && obj.__save && typeof obj.__save === 'object') ? obj.__save : null; }

async function loadData(){
  let res;
  try{
    res = await window.storage.get(STORAGE_KEY, false);
  }catch(e){
    console.error('[Ledger] Could not load your data (network or storage error) — refusing to open an empty ledger:', e);
    DATA = null;
    dataLoadFailed = true;
    return;
  }
  try{
    if(res && res.value){
      DATA = JSON.parse(res.value);
      // Migrate investments to have holdings arrays
      Object.keys(DATA).filter(k=>/^\d+$/.test(k)).forEach(y=>{
        if(DATA[y].investments){
          DATA[y].investments.forEach(inv=>{
            if(!inv.holdings) inv.holdings = [];
          });
        }
        // Migrate debts to have an explicit currency (defaults to USD so
        // existing data's math/formatting doesn't change).
        if(DATA[y].debts){
          DATA[y].debts.forEach(d=>{
            if(!d.currency) d.currency = 'USD';
          });
        }
        // Same migration for income sources and expense categories — these
        // never had a currency field at all before, so every entry was
        // silently treated as USD even when it was really an INR figure
        // (e.g. an INR paycheck typed as "10000" got counted as $10,000).
        // Defaulting missing currency to USD preserves existing totals
        // exactly; going forward, new entries can be tagged INR.
        if(DATA[y].income){
          DATA[y].income.forEach(it=>{ if(!it.currency) it.currency = 'USD'; });
        }
        if(DATA[y].expenseGroups){
          DATA[y].expenseGroups.forEach(g=>{
            (g.categories||[]).forEach(c=>{ if(!c.currency) c.currency = 'USD'; });
          });
        }
        // Older saved data won't have these arrays yet at all.
        if(!DATA[y].savingsAccounts) DATA[y].savingsAccounts = [];
        if(!DATA[y].retirementAccounts) DATA[y].retirementAccounts = [];
        if(!DATA[y].savingsGoals) DATA[y].savingsGoals = [];
      });
      if(!DATA.paymentPlan) DATA.paymentPlan = buildDefaultPaymentPlan();
      if(!DATA.fxRateHistory) DATA.fxRateHistory = {};
      let ysSeeded = 0;
      try{ if(window.YearSync) ysSeeded = YearSync.init(DATA) || 0; }catch(e){ console.error('[YearSync]', e); }
      try{ seedManualFxRates(); }catch(e){ console.error('[FX seed]', e); }
      cloudRev = (saveStampOf(DATA) && Number(saveStampOf(DATA).rev)) || 0;
      lastSavedSnapshot = JSON.stringify(DATA);
      /* a blank year was just filled in: flag it as an unsaved change so the
         "Save changes" button lights up and the filled year gets stored */
      if(ysSeeded){ try{ isDirty = true; }catch(e){} }
      dataLoadFailed = false;
      return;
    }
  }catch(e){
    // The row came back but wasn't valid JSON we could parse — treat this
    // as a load failure too, not as "no data", for the same reason as the
    // network-error case above: we don't want to silently open (and later
    // save over the cloud copy with) an empty ledger when real data is
    // actually sitting there, just currently unreadable.
    console.error('[Ledger] Loaded data but could not parse it — refusing to open an empty ledger:', e);
    DATA = null;
    dataLoadFailed = true;
    return;
  }
  // res was a clean, error-free response with genuinely no row for this
  // key — a real brand-new ledger, safe to start empty.
  DATA = buildDefaultData();
  DATA.paymentPlan = buildDefaultPaymentPlan();
  DATA.fxRateHistory = {};
  lastSavedSnapshot = JSON.stringify(DATA);
}

let isDirty = false;
let lastSavedSnapshot = null;
let dirtyTabs = new Set();
let pendingChanges = [];
let storageMode = 'unknown'; // 'connected' | 'unavailable' (API missing entirely) | 'failing' (API present but calls erroring)

function markDirty(tabId, changeDetail){
  /* LIVE YEAR SYNC (year-sync.js): whatever was just added / renamed /
     removed in one year flows to the other years. Wrapped so a sync problem
     can never stop a save. */
  try{ if(window.YearSync && DATA) YearSync.reconcile(DATA); }catch(e){ console.error('[YearSync]', e); }
  isDirty = true;
  if(tabId) dirtyTabs.add(tabId);
  if(changeDetail){
    const last = pendingChanges[pendingChanges.length-1];
    if(!last || last.target !== changeDetail.target || last.tab !== changeDetail.tab || last.field !== changeDetail.field){
      pendingChanges.push(changeDetail);
    } else {
      last.newVal = changeDetail.newVal;
      last.detail = changeDetail.detail || `${last.oldVal} → ${changeDetail.newVal}`;
    }
  }
  updateSaveUI();
}

async function probeStorage(){
  if(typeof window.storage === 'undefined'){
    storageMode = 'unavailable';
    updateSaveUI();
    return;
  }
  try{
    const res = await window.storage.set('ledger:probe', String(Date.now()), false);
    storageMode = res ? 'connected' : 'failing';
  }catch(e){ storageMode = 'failing'; }
  updateSaveUI();
}

/* Copies over only the fields the price-refresh cron ever writes (see
   Daily_Price_refresh.ts applyPrices()/recordSnapshotsForAllYears()),
   matched by stable `.id` (not array index, since you may have added or
   removed a holding locally in the meantime). Everything else in `mine`
   — every field you actually edited — is left exactly as you left it.
   Portfolio snapshots are treated as an append-only history the cron/any
   client can extend, so the cloud's array (a superset once cron has run)
   wins outright rather than being field-merged. */
function mergeCronOwnedFields(mine, cloud){
  if(!cloud || typeof cloud !== 'object') return;
  /* BUGFIX (blank table after "Record snapshot"): this used to copy the cloud's price fields over yours
     UNCONDITIONALLY, and to replace your snapshot list with the cloud's. So if you added a stock (saved with no
     price), clicked "Fetch live prices", then clicked "Record snapshot", the save that followed overwrote your
     fresh prices with the cloud's empty ones and threw away the snapshot you had just taken.
     Now: a price/day-change is taken from the cloud ONLY when the cloud's copy is newer (lastFetched), and
     snapshots are merged by date (newest wins per date) instead of replaced. */
  const ts = v => { const n = Number(v); return isFinite(n) ? n : 0; };
  const takeIfCloudNewer = (m, c, extraFields) => {
    if(ts(c.lastFetched) > ts(m.lastFetched)){
      m.currentPrice = c.currentPrice;
      m.dayChangePct = c.dayChangePct;
      m.lastFetched = c.lastFetched;
      m.priceFetchFailed = c.priceFetchFailed;
      (extraFields || []).forEach(f => { m[f] = c[f]; });
    }
  };
  const snapTime = s => { const t = Date.parse(s && s.at); return isFinite(t) ? t : 0; };
  Object.keys(cloud).filter(k=>/^\d+$/.test(k)).forEach(y=>{
    const cloudYd = cloud[y], mineYd = mine[y];
    if(!mineYd || !cloudYd) return; // a year we don't have locally, or the cloud doesn't have — nothing to merge
    if(Array.isArray(cloudYd.portfolioSnapshots)){
      const byDate = new Map();
      cloudYd.portfolioSnapshots.forEach(s => { if(s && s.date) byDate.set(s.date, s); });
      (mineYd.portfolioSnapshots || []).forEach(s => {
        if(!s || !s.date) return;
        const c = byDate.get(s.date);
        if(!c || snapTime(s) > snapTime(c)) byDate.set(s.date, s);   // only on this device, or taken more recently here
      });
      mineYd.portfolioSnapshots = Array.from(byDate.values()).sort((a,b)=> String(a.date).localeCompare(String(b.date))).slice(-365);
    }
    (cloudYd.investments||[]).forEach(cInv=>{
      const mInv = (mineYd.investments||[]).find(i=>i.id===cInv.id);
      if(!mInv) return;
      (cInv.holdings||[]).forEach(cH=>{
        const mH = (mInv.holdings||[]).find(h=>h.id===cH.id);
        if(!mH) return;
        takeIfCloudNewer(mH, cH);
      });
    });
  });
  if(Array.isArray(cloud.watchlist)){
    cloud.watchlist.forEach(cW=>{
      const mW = (mine.watchlist||[]).find(w=>w.id===cW.id);
      if(!mW) return;
      takeIfCloudNewer(mW, cW, ['prevClose','fiftyTwoWeekHigh','fiftyTwoWeekLow','volume']);
    });
  }
  if(cloud.fxRateHistory && typeof cloud.fxRateHistory === 'object'){
    // keep any month this device recorded that the cloud doesn't have yet; the cloud wins where both exist
    const merged = Object.assign({}, mine.fxRateHistory || {}, cloud.fxRateHistory);
    Object.keys(mine.fxRateHistory || {}).forEach(k => {          // a manual rate typed (or cleared) here wins over the cloud copy
      const m = mine.fxRateHistory[k];
      if(m && Object.prototype.hasOwnProperty.call(m, 'manual')) merged[k] = Object.assign({}, m, cloud.fxRateHistory[k] || {}, { manual: m.manual });
    });
    mine.fxRateHistory = merged;
  }
}

async function persistData(silent, attempt){
  attempt = attempt || 1;
  if(typeof window.storage === 'undefined'){
    storageMode = 'unavailable';
    updateSaveUI();
    if(!silent) showToast("This page has no connection to Claude's storage right now, so nothing outside this tab will remember your edits. Export data regularly to keep a real backup.");
    return;
  }
  /* BUGFIX (#7 — cron clobber): the daily-price-refresh cron job writes
     fresh prices/day-change/portfolio-snapshots straight to Supabase with
     its own compare-and-swap (see Daily_Price_refresh.ts), so IT can't
     clobber a browser save. But the reverse wasn't protected: this
     function used to blindly overwrite the whole row with whatever was in
     memory, which could easily be OLDER than what cron just wrote (e.g.
     you had a tab open since this morning, cron ran at 1pm, then you edit
     one field and hit Save at 2pm — your save would stomp the 1pm prices
     back to this morning's numbers).
     Fix: right before writing, pull the current cloud copy and copy over
     just the fields cron ever touches (current price, day-change,
     portfolio snapshots, FX rate history, watchlist quotes) — never
     anything you edited yourself. If that check fails (offline, etc.) we
     proceed with the save anyway rather than blocking it outright. */
  if(DATA === null){
    console.error('[Ledger] persistData called with no data loaded — refusing to save (would overwrite the cloud copy with nothing).');
    return;
  }
  let remoteRev = cloudRev || 0;
  try{
    const fresh = await window.storage.get(STORAGE_KEY, false);
    if(fresh && fresh.value){
      const cloud = JSON.parse(fresh.value);
      const stamp = saveStampOf(cloud);
      remoteRev = (stamp && Number(stamp.rev)) || 0;
      const writtenByThisPage = !!(stamp && stamp.by === DEVICE_ID);   // e.g. our own earlier try whose reply got lost
      if(cloudRev !== null && remoteRev !== cloudRev && !writtenByThisPage){
        // Another device/tab saved since this page loaded. Never overwrite it silently.
        if(silent){
          if(!saveConflictNotified){
            saveConflictNotified = true;
            showToast('Your ledger was changed on another device or tab, so this page stopped auto-saving to avoid overwriting it. Reload to get the latest.');
          }
          return;
        }
        const overwrite = confirm('Your ledger was saved from another device or tab after you opened this page.\n\n'
          + 'OK = save THIS page anyway (the other changes will be lost)\n'
          + 'Cancel = do not save (reload the page to get the latest, then redo your edit)');
        if(!overwrite){ showToast('Not saved — reload to get the latest version.'); return; }
      }
      mergeCronOwnedFields(DATA, cloud);
    }
  }catch(e){ /* couldn't check for newer cron data — proceed with what we have rather than blocking the save */ }
  DATA.__save = { rev: remoteRev + 1, by: DEVICE_ID, at: new Date().toISOString() };
  try{
    const res = await window.storage.set(STORAGE_KEY, JSON.stringify(DATA), false);
    if(!res) throw new Error('empty response from storage');
    cloudRev = DATA.__save.rev;
    saveConflictNotified = false;
    lastSavedSnapshot = JSON.stringify(DATA);
    isDirty = false;
    dirtyTabs.clear();
    storageMode = 'connected';
    updateSaveUI();
    let summary = 'Saved changes';
    let detailsToSave = [];
    if(pendingChanges.length > 0){
      detailsToSave = pendingChanges.slice();
      const byTab = {};
      pendingChanges.forEach(c => {
        if(!byTab[c.tab]) byTab[c.tab] = {edit:0, add:0, delete:0, items:new Set()};
        byTab[c.tab][c.action] = (byTab[c.tab][c.action] || 0) + 1;
        byTab[c.tab].items.add(c.target);
      });
      const parts = Object.entries(byTab).map(([tab, info]) => {
        const pieces = [];
        if(info.edit) pieces.push(`${info.edit} edit${info.edit>1?'s':''}`);
        if(info.add) pieces.push(`${info.add} added`);
        if(info.delete) pieces.push(`${info.delete} deleted`);
        const itemList = Array.from(info.items).slice(0,2).join(', ') + (info.items.size>2 ? ` +${info.items.size-2} more` : '');
        return `${tab.charAt(0).toUpperCase()+tab.slice(1)}: ${pieces.join(', ')} (${itemList})`;
      });
      summary = parts.join(' | ');
      pendingChanges = [];
    }
    logChange(summary + (silent ? ' (auto)' : ''), detailsToSave);
    if(!silent) showToast('Saved');
  }catch(e){
    if(attempt < 3){
      await new Promise(r=>setTimeout(r, attempt*800));
      return persistData(silent, attempt+1);
    }
    storageMode = 'failing';
    updateSaveUI();
    if(!silent) showToast('Still could not save after a few tries. Your changes are safe in this tab for now — try again shortly, or click Export data to keep a backup you can reload later.');
  }
}

function discardChanges(){
  if(!lastSavedSnapshot) return;
  DATA = JSON.parse(lastSavedSnapshot);
  try{ if(window.YearSync) YearSync.rebaseline(DATA); }catch(e){}
  isDirty = false;
  dirtyTabs.clear();
  updateSaveUI();
  renderActive();
  showToast('Changes discarded');
}

function updateSaveUI(){
  const bar = document.getElementById('saveBar');
  const discardBtn = document.getElementById('saveBarDiscardBtn');
  const saveBtn = document.getElementById('saveBarSaveBtn');
  if(bar){
    const msgEl = bar.querySelector('.save-bar-msg');
    if(storageMode==='unavailable'){
      bar.classList.add('show');
      if(msgEl) msgEl.innerHTML = "No connection to persistent storage in this view — changes stay in this tab only. <b>Export data</b> now and then to keep a real backup.";
      if(discardBtn) discardBtn.style.display='none';
      if(saveBtn) saveBtn.style.display='none';
    } else if(storageMode==='failing'){
      bar.classList.add('show');
      if(msgEl) msgEl.textContent = "Couldn't reach storage on the last attempt — your edits are still here. Try Save again, or Export data as a backup.";
      if(discardBtn) discardBtn.style.display='';
      if(saveBtn) saveBtn.style.display='';
    } else {
      bar.classList.toggle('show', isDirty);
      if(msgEl) msgEl.textContent = 'You have unsaved changes.';
      if(discardBtn) discardBtn.style.display='';
      if(saveBtn) saveBtn.style.display='';
    }
  }
  const headerBtn = document.getElementById('headerSaveBtn');
  if(headerBtn){
    headerBtn.classList.toggle('primary', isDirty && storageMode!=='unavailable');
    if(storageMode==='unavailable'){
      headerBtn.textContent = '⚠ No storage'; headerBtn.title = "This view has no connection to persistent storage — use Export data instead.";
      headerBtn.disabled = true; headerBtn.style.opacity='0.5';
    } else {
      headerBtn.disabled = false; headerBtn.style.opacity='1';
      headerBtn.title = storageMode==='failing' ? 'Last save failed — click to retry' : 'Save all changes now';
      headerBtn.textContent = storageMode==='failing' ? '⚠ Retry save' : (isDirty ? '● Save changes' : 'Save');
    }
  }
}

function showToast(msg){
  const t = document.getElementById('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(t._h); t._h = setTimeout(()=>t.classList.remove('show'), 2600);
}

/* =========================================================================
   CHANGE / ACCESS LOGS — kept for the last 15 days, shown on the Data tab
   ========================================================================= */
const CHANGELOG_KEY = 'ledger:changelog:v1';
const ACCESSLOG_KEY = 'ledger:accesslog:v1';
let changeLog = [];
let accessLog = [];
function pruneOld(list){
  const cutoff = Date.now() - 15*24*60*60*1000;
  return list.filter(e=>e.ts>=cutoff);
}
async function loadLogs(){
  try{ const r = await window.storage.get(CHANGELOG_KEY, false); changeLog = r&&r.value ? JSON.parse(r.value) : []; }catch(e){ changeLog=[]; }
  try{ const r = await window.storage.get(ACCESSLOG_KEY, false); accessLog = r&&r.value ? JSON.parse(r.value) : []; }catch(e){ accessLog=[]; }
  changeLog = pruneOld(changeLog);
  accessLog = pruneOld(accessLog);
}
async function logChange(summary, details){
  changeLog.unshift({ts:Date.now(), summary, details: details || []});
  changeLog = pruneOld(changeLog).slice(0,200);
  try{ await window.storage.set(CHANGELOG_KEY, JSON.stringify(changeLog), false); }catch(e){}
}
async function logAccess(role){
  let locationText = 'location unavailable';
  // try{
  //   const pos = await new Promise((res,rej)=>{
  //     if(!navigator.geolocation) return rej();
  //     navigator.geolocation.getCurrentPosition(res, rej, {timeout:2500});
  //   });
  //   locationText = pos.coords.latitude.toFixed(2)+', '+pos.coords.longitude.toFixed(2);
  // }catch(e){ /* denied, unavailable, or timed out — logged without location */ }
  accessLog.unshift({ts:Date.now(), role, locationText});
  accessLog = pruneOld(accessLog).slice(0,200);
  try{ await window.storage.set(ACCESSLOG_KEY, JSON.stringify(accessLog), false); }catch(e){}
}

/* =========================================================================
   HELPERS: numbers, sums, formatting
   ========================================================================= */
function num(v){ return (typeof v === 'number' && !isNaN(v)) ? v : 0; }

/* BUGFIX (#21): this used to be declared as its own `const FX_FALLBACK_INR
   = 84.0` inside tab-investments.js, but several OTHER files (tab-holdings,
   tab-overview, tab-recurring) each hardcoded their own literal fallback
   (mostly 95.0, one spot 84.0) instead of referencing it — so when the
   live rate fetch failed, different tabs silently used different USD/INR
   rates for the same conversion, producing inconsistent totals across the
   app. Declared once here, in the first file every tab depends on, and
   every other fallback site below now references this instead of its own
   literal. */
const FX_FALLBACK_INR = 95.0;

/* BUGFIX (#16 — DST): counting days between two local-midnight Date
   objects by subtracting raw milliseconds and dividing by 86400000 is
   wrong whenever a DST transition falls between them — the "spring
   forward" day is only 23 hours and the "fall back" day is 25, so the
   ms-based day count comes out fractional and Math.floor/Math.ceil then
   round it to the wrong integer, shifting a daily/weekly/biweekly
   recurring plan's computed next-due-date by a day right around the
   change. Comparing the UTC-labeled *calendar* dates (year/month/day)
   instead sidesteps DST entirely, since Date.UTC never observes it. */
function calendarDaysBetween(a, b){
  const utcA = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  const utcB = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((utcB - utcA) / 86400000);
}
/* Display-time safety net for binary floating-point artifacts (590+69.82
   style additions can land on 659.8199999999999) — these are always
   currency amounts, so round to the cent before showing raw values in
   editable cells that don't go through fmt$. */
function roundCents(v){
  if(v===null || v===undefined || v==='') return v;
  const n = Number(v);
  return isNaN(n) ? v : Math.round((n + Number.EPSILON) * 100) / 100;
}
function sumArr(arr){ return arr.reduce((a,b)=>a+num(b),0); }

/* =========================================================================
   FX RATE HISTORY — locks each closed calendar month's own USD/INR rate so
   an INR entry doesn't silently reprice in USD every time the live rate
   drifts. No new external API call: this just remembers the rate that
   ensureFxRates() (tab-investments.js) already fetches, whether that
   fetch happened because you opened the app or a background refresh ran.

   Stored at DATA.fxRateHistory["YYYY-MM"] = { start, end, lastUpdatedDay }
   - start: the rate the FIRST time this month was seen.
   - end:   the rate the MOST RECENT time this month was seen — this gets
            overwritten every new day while the month is still open (today
            → tomorrow → the day after, etc.), and simply stops being
            touched once the month has passed, so it freezes into that
            month's real closing sample automatically — no extra step.
   ========================================================================= */
function ensureFxRateHistory(){
  if(DATA && !DATA.fxRateHistory) DATA.fxRateHistory = {};
}
function fxMonthKey(year, monthIdx){
  return year + '-' + String(monthIdx+1).padStart(2,'0');
}
/* ---------- Timezone-safe date helpers (used app-wide) ----------
   new Date("YYYY-MM-DD") parses as UTC midnight; calling .getMonth()/
   .getDate()/.getFullYear() on it then reads it back in the browser's
   LOCAL time. For anyone west of Greenwich that can roll the 1st of the
   month back into the previous month; .toISOString() on a locally-built
   midnight Date has the mirror problem east of Greenwich (e.g. India),
   silently shifting a date back by one day. These avoid any UTC
   conversion at all, so what you typed/see is exactly what gets stored. */
function parseLocalDateParts(dateStr){
  const [yy, mm, dd] = dateStr.split('-').map(Number);
  return { year: yy, monthIdx: mm-1, day: dd };
}
function toLocalISODate(d){
  const yy = d.getFullYear();
  const mm = String(d.getMonth()+1).padStart(2,'0');
  const dd = String(d.getDate()).padStart(2,'0');
  return yy+'-'+mm+'-'+dd;
}
function todayDateStr(){
  return toLocalISODate(new Date());
}
/* BUGFIX (#15): a <input type="datetime-local"> value has no timezone of
   its own — the browser treats whatever string you set as plain local
   wall-clock time. expensesLastUpdated is stored as a UTC ISO string
   (new Date().toISOString()), so displaying it via lastUpdated.slice(0,16)
   handed the input a UTC clock-face reading while labeling it local. Any
   edit that round-tripped through the field (even changing just the
   minute) then got reinterpreted as local time and re-converted to UTC,
   shifting the stored instant by your timezone offset. This converts a
   Date to the local-wall-clock string the input actually expects. */
function toLocalDateTimeInputValue(d){
  const pad = n => String(n).padStart(2,'0');
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
/* Call this whenever a fresh LIVE rate comes back from the FX API (not on
   a fallback/failure — we don't want an outage's placeholder rate getting
   written into history as if it were real). */
function recordFxRateSample(rate){
  if(!rate || !isFinite(rate) || !DATA) return;
  ensureFxRateHistory();
  const now = new Date();
  const key = fxMonthKey(now.getFullYear(), now.getMonth());
  const today = todayDateStr();
  const existing = DATA.fxRateHistory[key];
  let changed = false;
  if(!existing){
    DATA.fxRateHistory[key] = { start: rate, end: rate, lastUpdatedDay: today };
    changed = true;
  } else if(existing.lastUpdatedDay !== today){
    if(!(Number(existing.start) > 0)) existing.start = rate;       // month had only a manual rate so far
    existing.end = rate;
    existing.lastUpdatedDay = today;
    changed = true;
  }
  // Same day, already sampled today — leave it alone so the day's locked
  // rate stays stable instead of jittering with every extra refresh.
  if(changed && typeof persistData === 'function'){
    // This is something the APP did, not something YOU did — save it
    // quietly in the background instead of marking the app "dirty" (which
    // would otherwise prompt a save/discard dialog the next time you
    // switch tabs, just for visiting a page that happened to refresh
    // the exchange rate).
    persistData(true).catch(()=>{});
  }
}
/* The rate to use for a specific calendar month's INR entries:
   - the month we're currently in (no "end" sample yet, still moving)
     or a future month → live rate, exactly as before this feature existed
   - a closed past month we have a history record for → midpoint of that
     month's start/end samples
   - a closed past month with NO history record (predates this feature,
     or the app simply wasn't opened that month) → live rate, same
     graceful fallback as today */
/* ---- Manual monthly rates -------------------------------------------------
   A month can have a rate YOU typed (e.g. the month's average from your bank). It is stored as
   DATA.fxRateHistory['YYYY-MM'].manual and always wins for that month and ONLY that month: every INR <-> USD
   conversion for that month (Cash Flow, debts, savings...) uses it. manual = 0 / missing means "no manual rate". */
function fxManualRate(year, monthIdx){
  const rec = DATA && DATA.fxRateHistory && DATA.fxRateHistory[fxMonthKey(year, monthIdx)];
  return (rec && Number(rec.manual) > 0) ? Number(rec.manual) : null;
}
function setManualFxRate(year, monthIdx, rate){
  ensureFxRateHistory();
  const key = fxMonthKey(year, monthIdx);
  const r = Number(rate);
  if(r > 0 && isFinite(r)){
    const rec = DATA.fxRateHistory[key] || (DATA.fxRateHistory[key] = {});
    rec.manual = Math.round(r * 1e6) / 1e6;
  } else if(DATA.fxRateHistory[key]){
    DATA.fxRateHistory[key].manual = 0;      // explicit "none" (a 0 survives the cloud merge, a deleted key wouldn't)
  }
}
/* The month averages you gave for 2026, applied ONCE to any of those months that has no manual setting yet.
   After that you can change or clear them any time on the Debt page (they won't be re-applied over your edits). */
const FX_SEED_MANUAL = { year: 2026, tag: 'manual-2026-v1', rates: { 0: 90.8791, 1: 90.7654, 2: 92.8745, 3: 93.5238, 4: 95.5518, 5: 94.9317, 6: 95.8321 } };
function seedManualFxRates(){
  if(!DATA) return false;
  ensureFxRateHistory();
  if(DATA.fxSeed && DATA.fxSeed[FX_SEED_MANUAL.tag]) return false;
  let changed = false;
  Object.keys(FX_SEED_MANUAL.rates).forEach(i => {
    const key = fxMonthKey(FX_SEED_MANUAL.year, Number(i));
    const rec = DATA.fxRateHistory[key];
    if(rec && Object.prototype.hasOwnProperty.call(rec, 'manual')) return;       // you already decided for this month
    DATA.fxRateHistory[key] = Object.assign({}, rec || {}, { manual: FX_SEED_MANUAL.rates[i] });
    changed = true;
  });
  DATA.fxSeed = Object.assign({}, DATA.fxSeed || {}, { [FX_SEED_MANUAL.tag]: true });
  return changed;
}
function fxRateForMonth(year, monthIdx){
  const liveRate = (typeof fxRates !== 'undefined' && fxRates && fxRates.INR) ? fxRates.INR : (typeof FX_FALLBACK_INR !== 'undefined' ? FX_FALLBACK_INR : 95.0);
  if(year===undefined || year===null || monthIdx===undefined || monthIdx===null) return liveRate;
  const manual = fxManualRate(year, monthIdx);
  if(manual) return manual;
  const now = new Date();
  const curKey = fxMonthKey(now.getFullYear(), now.getMonth());
  const key = fxMonthKey(year, monthIdx);
  if(key >= curKey) return liveRate;
  const rec = DATA && DATA.fxRateHistory && DATA.fxRateHistory[key];
  if(!rec || !(Number(rec.start) > 0) || !(Number(rec.end) > 0)) return liveRate;
  return (rec.start + rec.end) / 2;
}
/* Convert one month's native-currency figure to USD, locked to that
   month's own rate instead of today's live rate. Non-INR passes through
   unchanged, same as every other *ToUsd helper in this file. */
/* ---------- Bank / credit-card running balance (carry-forward) ----------
   A bank's monthly array only has an entry in the months you actually typed
   or logged a transaction — every other month is blank by default. Reading
   that cell literally would make a bank's balance look empty/zero in any
   month you didn't touch it, even though the money obviously didn't
   disappear. These walk backward to the last month that actually has a
   value, so "this month's balance" means the real running balance, not
   "whatever happens to be typed in this exact cell." */
/* INTERNAL ONLY — carries a balance forward from the last month that has an
   explicit value. Do NOT use this for anything the user sees: a blank month
   showing an old month's number (with no visible transaction to explain it)
   is exactly the confusing behavior we removed. This is kept only for
   openAddMoneyModal(), and even there it's gated behind
   bankHasTransactionLog() — see that call site for why. */
function bankNativeValueAt(bank, monthIdx){
  const arr = bank && bank.m;
  if(!arr) return null;
  for(let i=monthIdx; i>=0; i--){
    if(arr[i]!==null && arr[i]!==undefined) return arr[i];
  }
  /* Nothing typed yet this year: an account carried in from earlier years
     (year-sync.js) starts from where the previous year ended. */
  if(bank.carryFromPrior && num(bank.openingBalance)!==0) return bank.openingBalance;
  return null;
}
function bankBalanceUsdAt(bank, year, monthIdx){
  const native = bankNativeValueAt(bank, monthIdx);
  if(native===null) return null;
  return nativeMonthToUsd(native, bank.currency, year, monthIdx);
}
/* Used ONLY by openAddMoneyModal() to decide what "already there" means for
   the month being edited. An explicit value already sitting in that exact
   month (e.g. typed straight into the Advanced table) always wins. Only when
   that month is genuinely blank do we consider borrowing an earlier month's
   balance — and only if bankHasTransactionLog() says this account actually
   has real transaction history to justify it; otherwise the month starts
   from $0, matching what's displayed everywhere. */
function bankCarryValueAt(bank, monthIdx){
  const arr = bank && bank.m;
  if(!arr) return 0;
  if(arr[monthIdx]!==null && arr[monthIdx]!==undefined) return arr[monthIdx];
  if(!bankHasTransactionLog(bank)) return 0;
  return bankNativeValueAt(bank, monthIdx) ?? 0;
}
/* Does this account have any logged transaction, ever (any month)? Used to
   decide whether "+ Add money" is allowed to carry forward a real balance,
   or must start from $0 — see openAddMoneyModal(). */
function bankHasTransactionLog(bank){
  return !!(bank && ((bank.transactions && bank.transactions.length) || (bank.carryFromPrior && num(bank.openingBalance)!==0)));
}
/* DISPLAY VALUE — what every card, table, modal, and reconciliation row
   should show. A month with nothing explicitly entered carries forward the
   last real balance (same as a bank statement would) IF this account has
   ever had a logged transaction (bankHasTransactionLog) — otherwise it's a
   genuine $0 (a brand-new account with nothing typed in yet has no balance
   to carry). This always returns a number (never null) so callers don't
   need a `|| 0` fallback. Currency-agnostic — applies the same to INR and
   USD accounts alike. */
function bankDisplayValueAt(bank, monthIdx){
  return bankCarryValueAt(bank, monthIdx);
}
function bankDisplayUsdAt(bank, year, monthIdx){
  return nativeMonthToUsd(bankDisplayValueAt(bank, monthIdx), bank.currency, year, monthIdx);
}

/* ---------------------------------------------------------------------
   Cash accounts and credit cards both carry forward for a blank month —
   every shared render path (summary cards, Advanced table, detail modal,
   Add money) should go through THESE dispatchers rather than picking a
   bank-only or credit-only helper directly:
     - Cash (checking/savings/other): a blank month carries the last real
       balance forward, same as a bank statement, as long as the account
       has at least one logged transaction to justify it (bankCarryValueAt);
       a fresh account with nothing entered yet is a genuine $0.
     - Credit card: debt doesn't reset itself. A blank month carries the
       real owed balance forward from the last month you logged a charge
       or payment — exactly like a bank statement would.
   --------------------------------------------------------------------- */
function accountDisplayValueAt(bank, monthIdx){
  if(bank && bank.type==='credit') return bankNativeValueAt(bank, monthIdx) ?? 0;
  return bankDisplayValueAt(bank, monthIdx);
}
/* ---- Closing a bank account / credit card (nothing is deleted) ----
   bank.closed = true + bank.closedAt = 'YYYY-MM-DD' (the day you closed it). A closed account:
   - keeps every balance and transaction it ever had, and stays fully visible in the months BEFORE the month you closed it
   - stops counting (totals, lists) from the month you closed it onward
   - is hidden from every account dropdown (unless it is already the saved choice on something, so nothing silently changes)
   - can be reopened any time (closed=false), which brings it back everywhere. */
function bankClosedFor(bank, year, monthIdx){
  if(!bank || !bank.closed) return false;
  const m = /^(\d{4})-(\d{2})/.exec(String(bank.closedAt || ''));
  if(!m) return true;                                   // closed but no date recorded -> closed everywhere
  const cy = Number(m[1]), cm = Number(m[2]) - 1;
  return Number(year) > cy || (Number(year) === cy && Number(monthIdx) >= cm);
}
/* Accounts a dropdown may offer: open ones, plus the account that is already selected (even if closed) */
function selectableBanks(banks, keepId){
  return (banks || []).filter(b => b && (!b.closed || (keepId && b.id === keepId)));
}
function accountDisplayUsdAt(bank, year, monthIdx){
  return nativeMonthToUsd(accountDisplayValueAt(bank, monthIdx), bank.currency, year, monthIdx);
}
function accountCarryValueAt(bank, monthIdx){
  // Add Money / Add Charge base for "what's already there this month".
  // Credit cards always carry the real owed balance in (debt persists
  // regardless of whether it was set via a logged transaction or typed
  // straight into the Advanced table); cash only carries when there's a
  // real transaction log to justify it — see bankCarryValueAt().
  if(bank && bank.type==='credit') return bankNativeValueAt(bank, monthIdx) ?? 0;
  return bankCarryValueAt(bank, monthIdx);
}

function nativeMonthToUsd(v, currency, year, monthIdx){
  const n = num(v);
  if(currency !== 'INR') return n;
  return n / fxRateForMonth(year, monthIdx);
}
/* General native-currency-to-native-currency conversion, routed through USD
   as the common unit (same rate fxRateForMonth already uses everywhere
   else). Needed anywhere a figure moves from ONE account's currency into
   a DIFFERENT record that has its own (possibly different) currency — e.g.
   an "Add money" transaction on an INR bank that's linked to an Income-tab
   source, which might itself be USD or INR. Without this, linking always
   copied the raw number across untouched, so ₹10,000 tagged as income
   landed in the Income tab as a flat $10,000. */
/* ---- Debt payments logged from Cash Flow in the WRONG currency ------------------
   Older Cash Flow payments (or a loan whose currency was switched afterwards) can have the bank's amount stored as-is
   in the loan: $1,300 paid toward a ₹ loan sat in the loan as ₹1,300. This finds those and repairs them. It only flags
   a payment when the stored number is more than 25% away from the correct conversion - a real conversion mistake is
   a factor of ~80-100x - so ordinary exchange-rate drift is never touched. */
function findDebtPaymentCurrencyMismatches(){
  const found = [];
  Object.keys(DATA || {}).filter(k => /^\d+$/.test(k)).forEach(yk => {
    const yd = DATA[yk]; if(!yd) return;
    (yd.banks || []).forEach(bank => {
      (bank.transactions || []).forEach(t => {
        if(!t || t.category !== 'debt' || t.refType !== 'debt' || !t.refId) return;
        const debt = (yd.debts || []).find(d => d.id === t.refId); if(!debt) return;
        const bankCur = bank.currency || 'USD', debtCur = debt.currency || 'USD';
        if(bankCur === debtCur) return;
        const idx = Number(t.monthIdx); if(!(idx >= 0 && idx < 12)) return;
        const amount = num(t.amount); if(!amount) return;
        const stored = t.refDelta != null ? num(t.refDelta) : (amount < 0 ? Math.abs(amount) : -Math.abs(amount));
        const conv = Math.abs(convertCurrency(Math.abs(amount), bankCur, debtCur, Number(yk), idx));
        const expected = amount < 0 ? conv : -conv;
        const ratio = stored === 0 ? Infinity : expected / stored;
        if(ratio > 1.25 || ratio < 0.8) found.push({ year: Number(yk), monthIdx: idx, bank, txn: t, debt, bankCur, debtCur, amount, stored, expected });
      });
    });
  });
  return found;
}
function fixDebtPaymentCurrencyMismatches(list){
  let n = 0;
  (list || findDebtPaymentCurrencyMismatches()).forEach(f => {
    if(!f.debt.m) f.debt.m = n12();
    f.debt.m[f.monthIdx] = roundCents(num(f.debt.m[f.monthIdx]) + (f.expected - f.stored));
    f.txn.refDelta = f.expected;
    n++;
  });
  return n;
}
function convertCurrency(v, fromCurrency, toCurrency, year, monthIdx){
  const from = fromCurrency || 'USD', to = toCurrency || 'USD';
  const n = num(v);
  if(from === to) return n;
  const usd = nativeMonthToUsd(n, from, year, monthIdx);
  if(to === 'USD') return roundCents(usd);
  const rate = fxRateForMonth(year, monthIdx);
  return roundCents(usd * rate);
}
/* Same idea for a full 12-slot monthly array — sums each month's own USD
   conversion rather than summing native values first and applying one
   blanket rate to the total. */
function monthlyArrToUsd(arr, currency, year){
  return sumArr((arr||[]).map((v,i)=> nativeMonthToUsd(v, currency, year, i)));
}
/* Shared hover-tooltip text for any monthly INR cell (Savings, Goals,
   Retirement, Debt — Investments has its own richer version in
   tab-investments.js since it also needs to show math breakdowns).
   Returns null for USD/empty cells (nothing worth showing). */
function monthCellFxTip(nativeValue, currency, year, monthIdx){
  if(currency !== 'INR' || nativeValue===null || nativeValue===undefined || nativeValue==='') return null;
  const usd = nativeMonthToUsd(nativeValue, currency, year, monthIdx);
  const rate = fxRateForMonth(year, monthIdx);
  const curKey = fxMonthKey(new Date().getFullYear(), new Date().getMonth());
  const key = fxMonthKey(year, monthIdx);
  const isLocked = key < curKey && DATA && DATA.fxRateHistory && DATA.fxRateHistory[key];
  const rateLabel = isLocked
    ? `at ${MONTHS[monthIdx]} ${year}'s locked rate (₹${rate.toFixed(2)}/$)`
    : `at current rate (₹${rate.toFixed(2)}/$)`;
  return (typeof fmtInr === 'function' ? fmtInr(nativeValue) : ('₹'+nativeValue)) + '\n≈ ' + fmt$(usd,2) + ' ' + rateLabel;
}

/* Debts (like investments) can be entered in native currency (USD/INR).
   d.total / d.cleared / d.emi / d.m[] are always stored in that native
   currency — this converts to USD wherever a figure is combined with USD
   totals (Overview, KPIs, charts), so an INR debt is never added straight
   into a USD sum. */
function debtToUsd(v, d){
  const n = num(v);
  return (d && d.currency === 'INR') ? inrToUsd(n) : n;
}
/* ---- Debts: INR debts are worked out in RUPEES ----
   A rupee loan is owed in rupees, so "cleared" and "pending" are rupee numbers.
   - PENDING in dollars = rupees still owed / TODAY'S live rate -> it moves by itself whenever the rate moves.
   - CLEARED in dollars is LOCKED to the rate from when each payment was made (that month's rate), so money you
     already paid never changes value later. Payments made in the CURRENT month use today's rate until the month
     closes, then freeze. A starting "already cleared" amount you type is locked at the rate of the day you typed it.
   - Per loan you can switch cleared to "Today's live rate" instead (d.rateMode = 'live').
   Cash Flow is separate: it always counts money at the rate of the month it left your pocket. */
function liveInrRate(){
  return (typeof fxRates !== 'undefined' && fxRates && fxRates.INR) ? fxRates.INR : (typeof FX_FALLBACK_INR !== 'undefined' ? FX_FALLBACK_INR : 95.0);
}
function debtRateMode(d){ return (d && d.rateMode === 'live') ? 'live' : 'locked'; }
function debtClearedNative(d){ return num(d.cleared) + sumArr((d && d.m) || []); }          // in the debt's own currency
function debtPendingNative(d){ return Math.max(num(d.total) - debtClearedNative(d), 0); }   // in the debt's own currency
function _debtInYear(y, sid){
  const yd = DATA && DATA[y]; if(!yd || !sid) return null;
  return (yd.debts || []).find(x => x && x.sid === sid) || null;
}
/* Dollars already cleared, each payment frozen at its own rate. Follows the automatic year-to-year carry so earlier
   years' rates stay frozen too. */
function debtClearedUsdLocked(d, y, depth){
  depth = depth || 0;
  let openingUsd;
  const prev = (d.carryFromPrior && !d.clearedManual && depth < 40) ? _debtInYear(y - 1, d.sid) : null;
  if(prev) openingUsd = debtClearedUsdLocked(prev, y - 1, depth + 1);
  else {
    const rate = num(d.clearedRate) > 0 ? num(d.clearedRate) : liveInrRate();   // typed amounts remember the rate of the day
    openingUsd = num(d.cleared) / rate;
  }
  return openingUsd + monthlyArrToUsd(d.m || [], d.currency, y);
}
function debtClearedToDate(d){
  if(d && d.currency === 'INR'){
    return debtRateMode(d) === 'live' ? debtToUsd(debtClearedNative(d), d) : debtClearedUsdLocked(d, state.year);
  }
  const y = state.year;
  return debtToUsd(num(d.cleared), d) + monthlyArrToUsd(d.m||[], d.currency, y);
}
/* Remember today's rate for a starting "already cleared" amount that has never been given one (older data), so it
   stops drifting from now on. Returns true if anything was stamped. */
function lockLegacyClearedRates(debts){
  let changed = false;
  (debts || []).forEach(d => {
    if(!d || d.currency !== 'INR' || !(num(d.cleared) > 0) || num(d.clearedRate) > 0) return;
    if(d.carryFromPrior && !d.clearedManual && _debtInYear(state.year - 1, d.sid)) return;   // frozen via the earlier year instead
    d.clearedRate = liveInrRate(); changed = true;
  });
  return changed;
}
/* How much the rupee moving since the start of this month changed what you still owe, in dollars. */
function debtRateEffect(d){
  if(!d || d.currency !== 'INR') return null;
  const pendingInr = debtPendingNative(d); if(!(pendingInr > 0)) return null;
  const live = liveInrRate(), now = new Date();
  const cur = fxMonthKey(now.getFullYear(), now.getMonth());
  const prevKey = fxMonthKey(now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear(), (now.getMonth() + 11) % 12);
  const hist = (DATA && DATA.fxRateHistory) || {};
  let ref = null, refLabel = '';
  if(hist[cur] && num(hist[cur].start) > 0 && Math.abs(hist[cur].start - live) > 0.005){ ref = hist[cur].start; refLabel = 'the start of ' + MONTHS[now.getMonth()]; }
  else if(hist[prevKey] && num(hist[prevKey].end) > 0){ ref = hist[prevKey].end; refLabel = 'the end of ' + MONTHS[(now.getMonth() + 11) % 12]; }
  if(!ref || Math.abs(ref - live) < 0.005) return null;
  const effect = pendingInr / live - pendingInr / ref;       // negative = you owe fewer dollars now
  if(Math.abs(effect) < 0.5) return null;
  return { effectUsd: effect, ref, live, refLabel, stronger: live < ref };
}
/* Hover text for one monthly debt payment cell. */
function debtCellFxTip(nativeValue, currency, year, monthIdx, d){
  if(currency !== 'INR' || nativeValue===null || nativeValue===undefined || nativeValue==='') return null;
  const live = liveInrRate(), n = num(nativeValue);
  const inr = (typeof fmtInr === 'function') ? fmtInr(n) : ('₹' + n);
  const rate = fxRateForMonth(year, monthIdx);
  const key = fxMonthKey(year, monthIdx), curKey = fxMonthKey(new Date().getFullYear(), new Date().getMonth());
  const manual = fxManualRate(year, monthIdx);
  const frozen = manual || (key < curKey && DATA && DATA.fxRateHistory && DATA.fxRateHistory[key]);
  const lines = [inr + '  ≈  ' + fmt$(n/live, 2) + ' at today\'s live rate (₹' + live.toFixed(2) + ' = $1)'];
  if(d && debtRateMode(d) === 'live') lines.push('This loan is set to count cleared amounts at today\'s live rate.');
  else lines.push(frozen
    ? 'Counted as ' + fmt$(n/rate, 2) + ' cleared — locked at ' + MONTHS[monthIdx] + ' ' + year + '\'s ' + (manual ? 'rate you set' : 'rate') + ' (₹' + rate.toFixed(4).replace(/0+$/,'').replace(/\.$/,'') + ' = $1).'
    : 'Counted at today\'s rate for now; it locks when ' + MONTHS[monthIdx] + ' ends.');
  lines.push('Still-pending balance always uses the live rate.');
  return lines.join('\n');
}
function debtPendingCalc(d){
  if(d && d.currency === 'INR') return debtToUsd(debtPendingNative(d), d);     // rupees left / live rate
  return Math.max(debtToUsd(d.total, d) - debtClearedToDate(d), 0);
}
function debtOriginalUsd(d){
  if(d && d.currency === 'INR') return debtClearedToDate(d) + debtPendingCalc(d);   // locked cleared + live pending
  return debtToUsd(d.total, d);
}
function fmt$(v, decimals){
  decimals = decimals===undefined? 0 : decimals;
  const neg = v<0;
  const s = Math.abs(v).toLocaleString('en-US',{minimumFractionDigits:decimals, maximumFractionDigits:decimals});
  return (neg? '-$':'$')+s;
}
/* Format a value in ITS OWN native currency with the correct symbol (₹ for
   INR, $ for everything else) — for anywhere we're showing an account's own
   number (bank balance, credit limit, a logged transaction amount) rather
   than a cross-currency total. Using fmt$() on a native INR figure was
   showing "$1,149.87" for an INR account — right number, wrong symbol,
   and misleading since it looked like (but wasn't) a USD amount. */
function fmtNative(v, currency){
  if(v===null || v===undefined) v = 0;
  if(currency === 'INR'){
    const neg = v<0;
    const s = Math.abs(v).toLocaleString('en-IN',{minimumFractionDigits:2, maximumFractionDigits:2});
    return (neg? '-₹':'₹')+s;
  }
  return fmt$(v, 2);
}
function pct(v){ return (v*100).toFixed(1)+'%'; }
function monthRange(){
  return state.month==='ALL' ? [0,1,2,3,4,5,6,7,8,9,10,11] : [Number(state.month)];
}
function yearData(y){ return DATA[y] || DATA[state.year]; }

function groupTotals(group, y){ // sum across categories per month -> array[12], converted to USD
  const out = n12().map(()=>0);
  group.categories.forEach(c=>{
    if(!c.currency) c.currency = 'USD';
    c.m.forEach((v,i)=> out[i]+=nativeMonthToUsd(v, c.currency, y, i));
  });
  return out;
}
function incomeTotals(y){
  const out = n12().map(()=>0);
  yearData(y).income.forEach(c=>{
    if(!c.currency) c.currency = 'USD';
    c.m.forEach((v,i)=> out[i]+=nativeMonthToUsd(v, c.currency, y, i));
  });
  return out;
}
function expenseTotalsAllGroups(y){
  const out = n12().map(()=>0);
  yearData(y).expenseGroups.forEach(g=>{
    const gt = groupTotals(g, y);
    gt.forEach((v,i)=> out[i]+=v);
  });
  return out;
}
function expenseTotalsCounted(y){
  const out = n12().map(()=>0);
  yearData(y).expenseGroups.forEach(g=>{
    if(g.excludeFromTotal) return;
    const gt = groupTotals(g, y);
    gt.forEach((v,i)=> out[i]+=v);
  });
  return out;
}
function expenseTotalsExcluded(y){
  const out = n12().map(()=>0);
  yearData(y).expenseGroups.forEach(g=>{
    if(!g.excludeFromTotal) return;
    const gt = groupTotals(g, y);
    gt.forEach((v,i)=> out[i]+=v);
  });
  return out;
}
function investContribTotals(y){
  const out = n12().map(()=>0);
  yearData(y).investments.forEach(inv=> inv.m.forEach((v,i)=> {
    out[i] += nativeMonthToUsd(v, inv.currency, y, i);
  }));
  return out;
}

/* =========================================================================
   RETIREMENT ACCOUNTS (401k / IRA / etc.) — lives inside the Savings tab.
   Two parallel monthly streams per account: what YOU put in (mSelf) and what
   your employer matched (mEmployer) — kept separate everywhere since the
   employer portion never passed through your income/cash flow, so it must
   never get counted as "your money" in Sankey/cash-flow math, only as an
   asset once it's actually in the account.
   priorSelf/priorEmployer hold everything contributed before you started
   tracking here (same pattern as a debt's `cleared` field), so switching
   years or starting mid-year doesn't lose your real total.
   ========================================================================= */
function ensureRetirementMigration(){
  const y = state.year;
  if(!yearData(y).retirementAccounts) yearData(y).retirementAccounts = [];
  yearData(y).retirementAccounts.forEach(r=>{
    if(!r.mSelf) r.mSelf = n12();
    if(!r.mEmployer) r.mEmployer = n12();
    if(r.priorSelf===undefined || r.priorSelf===null) r.priorSelf = 0;
    if(r.priorEmployer===undefined || r.priorEmployer===null) r.priorEmployer = 0;
    if(!r.currency) r.currency = 'USD';
    if(r.returnRate===undefined || r.returnRate===null) r.returnRate = 0;
  });
}
function retirementToUsd(v, r){
  const n = num(v);
  return (r && r.currency === 'INR') ? inrToUsd(n) : n;
}
/* Simple estimate: this year's expected growth if the current balance
   compounds at the account's stated annual return/interest rate — same
   "estimate off today's balance" approach the Savings tab uses for its
   interest column. */
function retirementProjectedAnnualGrowth(r){
  return retirementAccountTotalBalance(r) * (num(r.returnRate)/100);
}
/* This YEAR's self-contribution only, per month, in USD — used by the
   Overview Sankey ("where money went") and matches how investContribTotals
   already works. Employer match is intentionally excluded here. */
function retirementSelfContribTotals(y){
  const out = n12().map(()=>0);
  (yearData(y).retirementAccounts||[]).forEach(r=> (r.mSelf||[]).forEach((v,i)=> out[i]+=nativeMonthToUsd(v, r.currency, y, i)));
  return out;
}
function retirementAccountTotalSelf(r){
  const y = state.year;
  return retirementToUsd(num(r.priorSelf), r) + monthlyArrToUsd(r.mSelf||[], r.currency, y);
}
function retirementAccountTotalEmployer(r){
  const y = state.year;
  return retirementToUsd(num(r.priorEmployer), r) + monthlyArrToUsd(r.mEmployer||[], r.currency, y);
}
function retirementAccountTotalBalance(r){ return retirementAccountTotalSelf(r) + retirementAccountTotalEmployer(r); }

/* Savings balance (native currency) for a month. Accounts carried in from
   earlier years (year-sync.js) fall back to the last balance on record --
   earlier months of this year, else the previous year's -- instead of 0, so
   Net Worth, Cash Flow and the Savings tab all agree. Accounts that were never
   linked across years keep behaving exactly as before (the typed cell). */
function savingsBalanceNativeAt(acc, monthIdx){
  if(acc && acc.carryFromPrior && window.YearSync) return YearSync.savingsBalanceAt(acc, monthIdx);
  return num(((acc && acc.m) || [])[monthIdx]);
}

/* =========================================================================
   SAVINGS GOALS — a goal can either LINK to an existing savings account
   (progress auto-tracks that account's balance) or track contributions on
   its own monthly grid when it isn't tied to one real account.
   ========================================================================= */
function ensureGoalsMigration(){
  const y = state.year;
  if(!yearData(y).savingsGoals) yearData(y).savingsGoals = [];
  yearData(y).savingsGoals.forEach(g=>{
    if(!g.m) g.m = n12();
    if(g.targetAmount===undefined || g.targetAmount===null) g.targetAmount = 0;
    if(!g.currency) g.currency = 'USD';
    if(g.linkedAccountId===undefined) g.linkedAccountId = null;
    if(!g.icon) g.icon = '🎯';
    if(g.endDate===undefined) g.endDate = null;
  });
}
function goalLinkedAccount(goal, accounts){
  return goal.linkedAccountId ? (accounts||[]).find(a=>a.id===goal.linkedAccountId) || null : null;
}
// A linked goal is denominated in whatever currency the linked account uses
// (it IS that account's balance) — only an unlinked goal uses its own field.
function goalEffectiveCurrency(goal, accounts){
  const acc = goalLinkedAccount(goal, accounts);
  return acc ? (acc.currency||'USD') : (goal.currency||'USD');
}
function goalTargetUsd(goal, accounts){
  const cur = goalEffectiveCurrency(goal, accounts);
  return cur==='INR' ? inrToUsd(num(goal.targetAmount)) : num(goal.targetAmount);
}
function goalContributedUsd(goal, accounts, monthIdx){
  const cur = goalEffectiveCurrency(goal, accounts);
  const acc = goalLinkedAccount(goal, accounts);
  const y = state.year;
  if(acc){
    const i = monthIdx>=0 ? monthIdx : 0;
    /* accounts carried in from earlier years (year-sync.js) count the balance
       brought over until you enter this year's own figure */
    const native = (acc.carryFromPrior && window.YearSync) ? YearSync.savingsBalanceAt(acc, i) : num((acc.m||[])[i]);
    return cur==='INR' ? nativeMonthToUsd(native, cur, y, i) : native;
  }
  const carriedIn = goal.carryFromPrior ? num(goal.openingSaved) : 0;   // saved in earlier years
  return monthlyArrToUsd(goal.m||[], cur, y) + (cur==='INR' ? nativeMonthToUsd(carriedIn, cur, y, 0) : carriedIn);
}

function sumRange(arr, months){ return months.reduce((a,i)=>a+num(arr[i]),0); }

function findLatestMonthWithData(y){
  const inc = incomeTotals(y), exp = expenseTotalsAllGroups(y);
  let last = 0;
  for(let i=0;i<12;i++){ if(inc[i]>0 || exp[i]>0) last=i; }
  return last;
}
/* Highest month index (0-11) that has an explicit, real value logged —
   i.e. not the initial "nothing entered yet" placeholder. -1 if the array
   is empty/all-null. */
function latestNonNullMonthIndex(arr){
  if(!arr) return -1;
  for(let i=11;i>=0;i--){ if(arr[i]!==null && arr[i]!==undefined) return i; }
  return -1;
}
/* BUGFIX: a credit card charge logged into a later calendar month — e.g.
   because it falls inside the current, still-open billing cycle that
   spans into next month (cycle "Sep 28 – Oct 27" logged under October
   while it's still September) — used to sit invisible on every dashboard
   total and on the card's own summary row until the calendar actually
   reached that month, because they all read the balance at
   currentSnapshotMonth() (today's real month, deliberately capped so
   pre-filled future placeholders in Income/Expenses don't jump the gun —
   see currentSnapshotMonth's own comment). A real charge you just logged
   isn't a placeholder, though: debt doesn't wait for the calendar. This
   returns whichever is later — today's real month, or the latest month
   this specific card actually has a logged value in — so "owed" updates
   the moment you log the charge, matching what the card's own month-by-
   month detail view already showed all along. Only used for credit cards;
   cash/income/expense snapshots keep the original "never the future"
   behavior on purpose. */
function creditSnapshotMonth(bank, y){
  return Math.max(currentSnapshotMonth(y), latestNonNullMonthIndex(bank.m));
}
/* "What month should count as 'right now' for a snapshot figure?" — Cash on
   Hand, Net Worth, latest Savings/Goals balance, etc. all need to answer
   this. For the CURRENT calendar year this is always today's actual
   month — never a future month, even if it already has data entered (e.g.
   pre-filling December while it's still August). For a past year there's
   no "today" inside it, so it falls back to the latest month that
   actually has data. findLatestMonthWithData() itself stays a plain
   data-scanner; this is the "don't jump into the future" wrapper around it.
*/
function currentSnapshotMonth(y){
  const today = new Date();
  if(y === today.getFullYear()) return today.getMonth();
  const latest = findLatestMonthWithData(y);
  return latest>=0 ? latest : today.getMonth();
}

/* =========================================================================
   BUDGET: a target per category, per month — separate from (and never
   overwriting) the actual amounts Income/Expenses already track. Adds
   `budget:[12]` to every income/expense category the first time it's touched,
   and `budgetType` ('fixed'|'flexible'|'nonmonthly') to every expense group
   so the Budget tab can roll spending up the same way Monarch-style budget
   views do. Existing data is never modified beyond adding these new fields.
   ========================================================================= */
function ensureBudgetMigration(y){
  const yd = yearData(y);
  (yd.income||[]).forEach(c=>{ if(!Array.isArray(c.budget)) c.budget = n12(); });
  (yd.expenseGroups||[]).forEach(g=>{
    if(g.budgetType !== 'fixed' && g.budgetType !== 'flexible' && g.budgetType !== 'nonmonthly'){
      g.budgetType = 'flexible';
    }
    (g.categories||[]).forEach(c=>{ if(!Array.isArray(c.budget)) c.budget = n12(); });
  });
}

/* =========================================================================
   CASH FLOW: income minus categorized spend minus card bill payments minus
   debt payments, carried month to month (and year to year). Every figure
   can be overridden per month directly in the Cash Flow table.
   ========================================================================= */
function debtPaymentTotals(y){
  const out = n12().map(()=>0);
  yearData(y).debts.forEach(d=> d.m.forEach((v,i)=> out[i]+=nativeMonthToUsd(v, d.currency, y, i)));
  return out;
}
/* Money paid from your bank accounts toward assets (a house, a car...), logged from Cash Flow -> + Add money ->
   "Asset payment". asset.pm[i] is that month's payment in the ASSET'S own currency (like a debt's monthly array).
   It leaves your pocket the moment it's paid, so Cash Flow subtracts it too (see computeCashFlow). */
function assetPaymentTotals(y){
  const out = n12().map(()=>0);
  (yearData(y).assets||[]).forEach(a => (a.pm||[]).forEach((v,i)=>{ if(i<12) out[i] += nativeMonthToUsd(v, a.currency, y, i); }));
  return out;
}
/* Everything paid toward one asset, across ALL years (an asset is the same asset every year; matched by sid).
   Totals come from the monthly amounts; the list comes from the bank transactions that made them. */
function assetPaymentsAllYears(asset){
  const out = { native: 0, usd: 0, count: 0, list: [] };
  if(!asset) return out;
  Object.keys(DATA || {}).filter(k => /^\d{4}$/.test(k)).sort().forEach(yk => {
    const yd = DATA[yk]; if(!yd) return;
    const a = (yd.assets || []).find(x => x && ((asset.sid && x.sid === asset.sid) || x.id === asset.id));
    if(!a) return;
    (a.pm || []).forEach((v,i)=>{ if(i<12){ out.native += num(v); out.usd += nativeMonthToUsd(v, a.currency, Number(yk), i); } });
    (yd.banks || []).forEach(b => (b.transactions || []).forEach(t => {
      if(!t || t.refType !== 'asset' || t.refId !== a.id) return;
      out.list.push({ year: Number(yk), date: t.date || '', bankName: b.name, bankCurrency: b.currency || 'USD',
        bankAmount: Math.abs(num(t.amount)), refund: num(t.amount) > 0,
        amount: t.refDelta != null ? num(t.refDelta) : Math.abs(num(t.amount)), currency: a.currency || 'USD', note: t.userNote || '' });
    }));
  });
  out.list.sort((p,q) => String(q.date).localeCompare(String(p.date)));
  out.count = out.list.length;
  return out;
}
/* Investment contributions, mirroring retirementSelfContribTotals below —
   both represent money that left your pocket the moment it was diverted,
   so both need to reduce Cash Flow's Net Flow the same way. inv.m[i] is
   already a per-month CONTRIBUTION amount (additive, like Income/Expenses),
   not a carried balance — see the "Contribution-only" comment where it's
   written in tab-cashflow.js's Add Money flow. */
/* Money moved from a bank into a savings account (Cash Flow > Add money > Savings account) leaves the bank balance the
   moment it is moved, so Cash on hand must drop by the same amount or the Reconciliation row drifts. Positive = moved
   into savings, negative = taken back out. Read from the bank transaction log, in USD. */
function savingsMovedTotals(y){
  const out = n12().map(()=>0);
  (yearData(y).banks||[]).forEach(b => {
    if(!b || b.type==='credit') return;
    (b.transactions||[]).forEach(t => {
      if(!t || t.category!=='savings') return;
      const i = Number(t.monthIdx);
      if(!(i>=0 && i<12)) return;
      out[i] += nativeMonthToUsd(-num(t.amount), b.currency, y, i);
    });
  });
  return out.map(v => roundCents(v));
}
function investmentContribTotals(y){
  const out = n12().map(()=>0);
  (yearData(y).investments||[]).forEach(inv => (inv.m||[]).forEach((v,i)=> out[i]+=nativeMonthToUsd(v, inv.currency, y, i)));
  return out;
}
/* BUGFIX: real money paid toward a credit card balance — logged, exactly as
   the Cash Flow page itself instructs, as a Transfer from a bank to the
   card — never reduced "Card Paid" here. That field only ever read
   expenseTotalsExcluded() (expense groups you've flagged "excluded from
   totals" — a workaround some users set up manually), so a card payment
   made the *documented* way silently vanished from Computed Cash while
   still real-and-gone from the actual bank balance. That's a standing
   source of the drift the Reconciliation table below shows — and unlike
   "you forgot to log something", it happens even when you log everything
   exactly as instructed. This sums the real payments (the card's own
   incoming-transfer transactions) per month, in USD. Added to, not instead
   of, expenseTotalsExcluded() — so an existing manual workaround still
   counts too, on top of this. */
function creditCardPaymentTotals(y){
  const out = n12().map(()=>0);
  (yearData(y).banks||[]).filter(b=>b.type==='credit').forEach(b=>{
    const byMonth = n12().map(()=>0);
    (b.transactions||[]).forEach(t=>{
      if(t.category==='transfer' && num(t.amount)>0 && t.monthIdx!=null && t.monthIdx>=0 && t.monthIdx<12){
        byMonth[t.monthIdx] += num(t.amount);
      }
    });
    byMonth.forEach((v,i)=>{ if(v>0.005) out[i] += nativeMonthToUsd(v, b.currency, y, i); });
  });
  return out;
}
function cfOverride(y, i, field){
  const yd = yearData(y);
  const o = yd.cashFlowOverrides && yd.cashFlowOverrides[i];
  return (o && o[field]!==undefined && o[field]!==null) ? o[field] : undefined;
}
function setCfOverride(y, i, field, value){
  const yd = yearData(y);
  if(!yd.cashFlowOverrides) yd.cashFlowOverrides = {};
  if(!yd.cashFlowOverrides[i]) yd.cashFlowOverrides[i] = {};
  if(value===null || value===undefined){ delete yd.cashFlowOverrides[i][field]; }
  else { yd.cashFlowOverrides[i][field] = value; }
}
function getAutoYearStart(y){
  const prevY = y-1;
  if(DATA[prevY]) return computeCashFlow(prevY)[11].carryOut;
  return 0;
}
function computeCashFlow(y){
  const incBase = incomeTotals(y), expBase = expenseTotalsCounted(y), debtBase = debtPaymentTotals(y);
  // BUGFIX: cardBase used to be ONLY expenseTotalsExcluded() (an indirect
  // proxy — expense groups manually flagged "excluded from totals" — that
  // stays $0 for anyone just doing what the Credit Cards section itself
  // instructs: logging a real Transfer to pay the statement). Now also
  // includes the card's own actual incoming-payment transactions, so a
  // payment made the documented way is finally counted. See
  // creditCardPaymentTotals()'s comment for the full story.
  const cardPaidActual = creditCardPaymentTotals(y);
  const cardBase = expenseTotalsExcluded(y).map((v,i)=> roundCents(v + cardPaidActual[i]));
  // Your own retirement contribution already leaves your pocket the moment
  // it's diverted — the Sankey ("Where it went") already treats it as an
  // outflow of your income, so Cash Flow needs to agree, or that same
  // dollar amount silently double-counts into Net Worth (once as if it's
  // still cash, again as your retirement balance). Employer match is
  // deliberately excluded: it never passed through your income, so it
  // can't be a cash outflow of yours.
  const retBase = retirementSelfContribTotals(y);
  // Payments from your bank toward assets (house, car...) also left your pocket the moment they were paid.
  const assetBase = assetPaymentTotals(y);
  // BUGFIX: an investment contribution has the exact same "leaves your
  // pocket the moment it's diverted" property as a retirement contribution
  // above — the Sankey ("Where it went") already treats it as an outflow
  // and always draws it FROM a bank (see the "Contribution-only" comment
  // where it's logged) — but Cash Flow never subtracted it, so "Net Flow"
  // here and "Net Savings" on the Sankey disagreed by exactly your
  // investment total every month, and Computed Cash overstated real cash
  // by the same amount, compounding every month you invested.
  const investBase = investmentContribTotals(y);
  const savingsMovedBase = savingsMovedTotals(y);
  let running = getAutoYearStart(y);
  const rows = [];
  for(let i=0;i<12;i++){
    const income = cfOverride(y,i,'income') ?? incBase[i];
    const expenses = cfOverride(y,i,'expenses') ?? expBase[i];
    const card = cfOverride(y,i,'card') ?? cardBase[i];
    const debtPaid = cfOverride(y,i,'debtPaid') ?? debtBase[i];
    const retirement = cfOverride(y,i,'retirement') ?? retBase[i];
    const invest = cfOverride(y,i,'invest') ?? investBase[i];
    const assetPaid = cfOverride(y,i,'assetPaid') ?? assetBase[i];
    const savingsMoved = cfOverride(y,i,'savingsMoved') ?? savingsMovedBase[i];
    const carryInOverride = cfOverride(y,i,'carryIn');
    const carryIn = carryInOverride!==undefined ? carryInOverride : running;
    const netFlow = income - expenses - card - debtPaid - retirement - invest - assetPaid - savingsMoved;
    const carryOut = carryIn + netFlow;
    rows.push({
      income, expenses, card, debtPaid, retirement, invest, assetPaid, savingsMoved, netFlow, carryIn, carryOut,
      incomeOverridden: cfOverride(y,i,'income')!==undefined,
      expensesOverridden: cfOverride(y,i,'expenses')!==undefined,
      cardOverridden: cfOverride(y,i,'card')!==undefined,
      debtPaidOverridden: cfOverride(y,i,'debtPaid')!==undefined,
      retirementOverridden: cfOverride(y,i,'retirement')!==undefined,
      investOverridden: cfOverride(y,i,'invest')!==undefined,
      assetPaidOverridden: cfOverride(y,i,'assetPaid')!==undefined,
      savingsMovedOverridden: cfOverride(y,i,'savingsMoved')!==undefined,
      carryInOverridden: carryInOverride!==undefined
    });
    running = carryOut;
  }
  return rows;
}

/* =========================================================================
   INIT / SHELL
   ========================================================================= */