/* =========================================================================
   DIVIDENDS RECEIVED  —  a sub-view of the HOLDINGS tab (📈 Holdings · 🔁 Recurring · 💵 Dividends · 👀 Watchlist · 💰 Sold)
   Every dividend you received in the selected year, from every platform (or just the platform chosen in the pills at the
   top of Holdings).

   - Dividends imported from a broker file (Data & Import) show up here automatically — they are the same records
     that live on each holding, so there is nothing to copy over.
   - You can add one by hand, edit it, or delete it here. A manual one is stored on the holding it came from, so it
     also counts in that holding's returns (XIRR) and in the "Dividends received" line of the portfolio summary.
   - Amounts are kept in the platform's own currency (₹ on an Indian platform); the dollar value uses that month's rate.
   - Dividends are NOT added to Cash Flow or to a bank balance: this view records what a holding paid, not where
     the money was deposited.
   This file only builds the section; tab-holdings.js places it and calls dividendsSectionHtml() / wireDividendsSection().
   ========================================================================= */
const DIV_VIEW_KEY = 'ledger:ui:dividendsView:v1';
const DIV_SORTS = { dateDesc:'Newest first', dateAsc:'Oldest first', amountDesc:'Largest first', amountAsc:'Smallest first', name:'Holding A→Z' };
const DIV_PAGE = 200;
let _divViewLoaded = false;
let _divShown = DIV_PAGE;

/* A holding is shown by its NAME; the ticker only appears on hover. */
function divName(h){ return (h && (String(h.name||'').trim() || h.symbol)) || ''; }
function divTip(h){ return (h && h.name && h.symbol && String(h.name).trim() !== h.symbol) ? `${h.name} (${h.symbol})` : divName(h); }

function _divCleanView(v){
  const out = {};
  if(v && typeof v === 'object' && Object.prototype.hasOwnProperty.call(DIV_SORTS, v.sort)) out.sort = v.sort;
  return out;
}
function saveDividendsView(){
  let json; try{ json = JSON.stringify({ sort: state.dividendsSort }); }catch(e){ return; }
  try{ localStorage.setItem(DIV_VIEW_KEY, json); }catch(e){}
  try{ if(window.storage) Promise.resolve(window.storage.set(DIV_VIEW_KEY, json, false)).catch(()=>{}); }catch(e){}
}
function loadDividendsViewOnce(){
  if(_divViewLoaded) return;
  _divViewLoaded = true;
  try{ const v = _divCleanView(JSON.parse(localStorage.getItem(DIV_VIEW_KEY) || 'null')); if(v.sort) state.dividendsSort = v.sort; }catch(e){}
  try{
    if(window.storage && typeof window.storage.get === 'function'){
      Promise.resolve(window.storage.get(DIV_VIEW_KEY, false)).then(res => {
        if(!res || !res.value) return;
        let v = null; try{ v = _divCleanView(JSON.parse(res.value)); }catch(e){ return; }
        if(v.sort && v.sort !== state.dividendsSort){
          state.dividendsSort = v.sort;
          if(state.holdingsSubView === 'dividends'){ const p = document.getElementById('panel-holdings'); if(p && p.offsetParent !== null) renderHoldings(); }
        }
      }).catch(()=>{});
    }
  }catch(e){}
}

/* Every dividend in year y as one flat list. */
function collectDividendRows(y){
  const rows = [];
  ((yearData(y).investments) || []).forEach(inv => {
    (inv.holdings || []).forEach(h => {
      (h.dividends || []).forEach(d => {
        if(!d) return;
        const ds = String(d.date || '');
        const ok = /^\d{4}-\d{2}-\d{2}/.test(ds);
        const p = ok ? parseLocalDateParts(ds) : { year: y, monthIdx: 0, day: 1 };
        const monthIdx = (p.monthIdx >= 0 && p.monthIdx < 12) ? p.monthIdx : 0;
        const currency = d.currency || h.currency || inv.currency || 'USD';
        const amount = num(d.amount);
        const usd = nativeMonthToUsd(amount, currency, p.year || y, monthIdx);
        rows.push({
          d, h, inv, platformId: inv.id, platformName: inv.name, date: ok ? ds.slice(0,10) : '', monthIdx,
          amount, currency, usd: isFinite(usd) ? usd : 0,
          src: d.src === 'import' ? 'import' : 'manual', note: d.note || ''
        });
      });
    });
  });
  return rows;
}

/* The HTML of the Dividends sub-view. platformId = null for "All platforms", else that platform's id. */
function dividendsSectionHtml(y, platformId){
  loadDividendsViewOnce();
  if(!state.dividendsSort || !Object.prototype.hasOwnProperty.call(DIV_SORTS, state.dividendsSort)) state.dividendsSort = 'dateDesc';
  const investments = yearData(y).investments || [];
  const isAll = !platformId;
  const everything = collectDividendRows(y);
  const platRows = isAll ? everything : everything.filter(r => r.platformId === platformId);
  const isMonthScope = state.month !== 'ALL' && state.month !== undefined && state.month !== null;
  const scopeIdx = isMonthScope ? Number(state.month) : null;
  const rows = isMonthScope ? platRows.filter(r => r.monthIdx === scopeIdx) : platRows;

  const sorted = [...rows].sort((a,b) => {
    switch(state.dividendsSort){
      case 'dateAsc': return String(a.date).localeCompare(String(b.date));
      case 'amountDesc': return b.usd - a.usd || String(b.date).localeCompare(String(a.date));
      case 'amountAsc': return a.usd - b.usd || String(b.date).localeCompare(String(a.date));
      case 'name': return divName(a.h).localeCompare(divName(b.h), undefined, {sensitivity:'base'}) || String(b.date).localeCompare(String(a.date));
      default: return String(b.date).localeCompare(String(a.date));
    }
  });
  _divRowsShown = sorted.slice(0, _divShown);

  const totalUsd = sumArr(rows.map(r => r.usd));
  const allTime = (typeof dividendsAllYears === 'function') ? dividendsAllYears(y) : { totalUsd: 0 };
  const byHolding = new Map();
  rows.forEach(r => {
    const key = r.platformId + '|' + r.h.id;
    const e = byHolding.get(key) || { name: divName(r.h), tip: divTip(r.h), platform: r.platformName, usd: 0, count: 0 };
    e.usd += r.usd; e.count++; byHolding.set(key, e);
  });
  const payers = [...byHolding.values()].sort((a,b) => b.usd - a.usd);
  const top = payers[0] || null;
  const monthly = n12().map((_,i) => sumArr(platRows.filter(r => r.monthIdx === i).map(r => r.usd)));
  _divMonthly = { monthly, isMonthScope, scopeIdx };
  const scopeLabel = isMonthScope ? `${MONTHS[scopeIdx]} ${y}` : String(y);
  const platName = isAll ? '' : ((investments.find(i => i.id === platformId) || {}).name || '');
  const hasAnyHolding = investments.some(i => (i.holdings || []).length);

  const tableRows = _divRowsShown.map((r, i) => `
    <tr>
      <td style="font-family:var(--font-mono);">${escapeHtml(r.date || '—')}</td>
      <td style="font-weight:600;" title="${escapeHtml(divTip(r.h))}">${escapeHtml(divName(r.h))}</td>
      ${isAll ? `<td><span class="debt-tag" style="font-size:10px;">${escapeHtml(r.platformName)}</span></td>` : ''}
      <td style="text-align:right; font-family:var(--font-mono);"><b style="color:var(--good);">${fmtNative(r.amount, r.currency)}</b>${r.currency !== 'USD' ? `<div style="font-size:10.5px; color:var(--text-dim);">≈ ${fmt$(r.usd,2)}</div>` : ''}</td>
      <td style="color:var(--text-dim); font-size:12px;">${r.src === 'import' ? '<span class="debt-tag" style="font-size:10px;">imported</span>' : '<span class="debt-tag" style="font-size:10px;">manual</span>'}${r.note ? ' ' + escapeHtml(r.note) : ''}</td>
      <td style="white-space:nowrap;"><span class="row-del" data-divedit="${i}" title="edit" style="opacity:.8;">✎</span> <span class="row-del" data-divdel="${i}" title="delete this dividend">✕</span></td>
    </tr>`).join('');

  return `<div id="divSection">
    <div class="card" style="margin-bottom:16px;">
      <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
        <div>
          <h3 style="margin:0 0 4px;">💵 Dividends received · ${escapeHtml(scopeLabel)}${platName ? ' · ' + escapeHtml(platName) : ''}</h3>
          <div class="section-sub" style="margin:0;">Every dividend your holdings paid. Ones you import from a broker file show up here by themselves; use <b>➕ Add dividend</b> for anything else. They also count in each holding's returns. This view records what was paid — it doesn't change Cash Flow or a bank balance.</div>
        </div>
        <button class="btn small primary" id="divAddBtn">➕ Add dividend</button>
      </div>
    </div>
    <div class="kpi-grid" style="grid-template-columns:repeat(4,1fr);">
      <div class="kpi-card c-teal"><div class="kpi-label">Received · ${escapeHtml(scopeLabel)}</div><div class="kpi-value">${fmt$(totalUsd, 2)}</div></div>
      <div class="kpi-card c-gold"><div class="kpi-label">All years together</div><div class="kpi-value">${fmt$(allTime.totalUsd, 2)}</div></div>
      <div class="kpi-card c-gold"><div class="kpi-label">Payments</div><div class="kpi-value">${rows.length}</div></div>
      <div class="kpi-card c-teal"><div class="kpi-label">Top payer</div><div class="kpi-value" style="font-size:18px;" title="${top ? escapeHtml(top.tip) : ''}">${top ? escapeHtml(top.name) : '—'}</div>${top ? `<div class="kpi-delta flat">${fmt$(top.usd,2)}</div>` : ''}</div>
    </div>

    <div class="card">
      <div class="card-head"><h3>By month · ${y}${platName ? ' · ' + escapeHtml(platName) : ''}</h3></div>
      <div class="chart-box"><canvas id="chartDividendsMonthly"></canvas></div>
    </div>

    ${payers.length ? `
    <div class="card">
      <div class="card-head"><h3>Who paid you</h3></div>
      ${payers.slice(0, 12).map(p => { const pct = totalUsd > 0 ? (p.usd / totalUsd) * 100 : 0; return `
        <div style="display:flex; align-items:center; gap:10px; margin:7px 0;" title="${escapeHtml(p.tip)}">
          <div style="flex:0 0 190px; font-size:13px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(p.name)}</div>
          <div style="flex:1; height:8px; background:var(--bg-card-hi); border-radius:4px; overflow:hidden;"><div style="width:${pct.toFixed(1)}%; height:100%; background:var(--teal-soft, #6FA491);"></div></div>
          <div style="flex:0 0 150px; text-align:right; font-family:var(--font-mono); font-size:12px;">${fmt$(p.usd,2)} <span style="color:var(--text-dim);">· ${p.count}×</span></div>
        </div>`; }).join('')}
      ${payers.length > 12 ? `<div class="section-sub" style="margin:6px 0 0;">…and ${payers.length - 12} more holdings.</div>` : ''}
    </div>` : ''}

    <div class="card">
      <div class="card-head" style="flex-wrap:wrap; gap:8px;"><h3>All dividends</h3>
        <select id="divSort" title="Sort by" class="input" style="font-size:11.5px;">
          ${Object.entries(DIV_SORTS).map(([k,l]) => `<option value="${k}" ${state.dividendsSort===k?'selected':''}>Sort: ${l}</option>`).join('')}
        </select>
      </div>
      ${!sorted.length ? `
        <div class="section-sub" style="padding:24px 0; text-align:center;">
          ${!hasAnyHolding ? 'Add a holding first — a dividend belongs to a holding.' :
            (isMonthScope ? `No dividends in ${escapeHtml(scopeLabel)}.` : `No dividends recorded for ${y} yet.`) + ' Click <b style="color:var(--gold-soft);">➕ Add dividend</b>, or import a dividend file from <b>Data &amp; Import</b>.'}
        </div>` : `
        <div class="table-scroll">
          <table class="ledger" style="min-width:560px;">
            <thead><tr><th>Date</th><th>Holding</th>${isAll?'<th>Platform</th>':''}<th style="text-align:right;">Received</th><th>Source</th><th></th></tr></thead>
            <tbody>${tableRows}
              <tr class="total-row"><td>Total</td><td></td>${isAll?'<td></td>':''}<td style="text-align:right;">${fmt$(totalUsd,2)}</td><td></td><td></td></tr>
            </tbody>
          </table>
        </div>
        ${sorted.length > _divRowsShown.length ? `<div style="text-align:center; margin-top:10px;"><button class="btn small" id="divMore">Show ${Math.min(DIV_PAGE, sorted.length - _divRowsShown.length)} more (${sorted.length - _divRowsShown.length} left)</button></div>` : ''}`}
    </div>
  </div>`;
}
let _divRowsShown = [];
let _divMonthly = { monthly: [], isMonthScope: false, scopeIdx: null };

/* Number shown on the sub-view button */
function dividendsCount(y, platformId){
  const all = collectDividendRows(y);
  return platformId ? all.filter(r => r.platformId === platformId).length : all.length;
}

/* Draw the chart and attach the click handlers. Call right after the section's HTML is in the page. */
function wireDividendsSection(y, platformId){
  const refresh = () => renderHoldings();
  destroyChart('divMonthly');
  const { monthly, isMonthScope, scopeIdx } = _divMonthly;
  const canvas = document.getElementById('chartDividendsMonthly');
  if(canvas){
    charts.divMonthly = safeChart(canvas, {
      type: 'bar',
      data: { labels: MONTHS, datasets: [{ label: 'Dividends (USD)', data: monthly.map(v => Math.round(v*100)/100),
        backgroundColor: monthly.map((_,i) => (isMonthScope && i === scopeIdx) ? '#E4CE94' : '#6FA491'), borderRadius: 4 }] },
      options: { responsive:true, maintainAspectRatio:false, plugins:{ legend:{ display:false } },
        scales:{ y:{ grid:{color:'#26332F'}, ticks:{ callback:v=>'$'+v } }, x:{ grid:{display:false} } } }
    });
  }
  const sortSel = document.getElementById('divSort');
  if(sortSel) sortSel.addEventListener('change', ()=>{
    state.dividendsSort = Object.prototype.hasOwnProperty.call(DIV_SORTS, sortSel.value) ? sortSel.value : 'dateDesc';
    saveDividendsView(); refresh();
  });
  const more = document.getElementById('divMore');
  if(more) more.addEventListener('click', ()=>{ _divShown += DIV_PAGE; refresh(); });
  const addBtn = document.getElementById('divAddBtn');
  if(addBtn) addBtn.addEventListener('click', ()=> openDividendModal(y, null, platformId || null));
  document.querySelectorAll('[data-divedit]').forEach(el => el.addEventListener('click', ()=>{
    const r = _divRowsShown[Number(el.dataset.divedit)]; if(r) openDividendModal(y, r, null);
  }));
  document.querySelectorAll('[data-divdel]').forEach(el => el.addEventListener('click', ()=>{
    const r = _divRowsShown[Number(el.dataset.divdel)]; if(!r) return;
    if(!confirm(`Delete this dividend?\n\n${divName(r.h)} · ${r.date || 'no date'} · ${fmtNative(r.amount, r.currency)}\n\nIt will also be removed from that holding's returns.`)) return;
    const list = r.h.dividends || [];
    const idx = list.indexOf(r.d);
    if(idx > -1) list.splice(idx, 1);
    markDirty('holdings', {tab:'holdings', action:'delete', target:'Dividend ' + divName(r.h), field:'dividend', oldVal:fmtNative(r.amount, r.currency), newVal:''});
    showToast('Dividend deleted — press Save to keep it');
    refresh();
  }));
}

/* Add / edit window. `row` = an existing dividend (from collectDividendRows) or null for a new one. */
function openDividendModal(y, row, preferPlatformId){
  const old = document.getElementById('divModalOverlay'); if(old) old.remove();
  const investments = (yearData(y).investments || []).filter(i => (i.holdings || []).length);
  const overlay = document.createElement('div');
  overlay.id = 'divModalOverlay'; overlay.className = 'modal-overlay';
  if(!investments.length){
    overlay.innerHTML = `<div class="modal-card" style="width:380px;"><h3>➕ Add dividend</h3>
      <p class="modal-sub">A dividend belongs to a holding, and you have none yet. Add the stock in the Holdings tab first, then come back.</p>
      <div class="modal-actions"><button class="btn small" id="divModalClose">Close</button></div></div>`;
    document.body.appendChild(overlay);
    overlay.querySelector('#divModalClose').addEventListener('click', ()=>overlay.remove());
    overlay.addEventListener('click', e => { if(e.target === overlay) overlay.remove(); });
    return;
  }
  const isEdit = !!row;
  const startPlat = isEdit ? row.platformId : (investments.some(i => i.id === preferPlatformId) ? preferPlatformId : investments[0].id);
  const today = todayDateStr();
  const inYear = /^(\d{4})/.exec(today) && Number(today.slice(0,4)) === Number(y);
  const defDate = isEdit ? (row.date || `${y}-01-01`) : (inYear ? today : `${y}-01-01`);
  overlay.innerHTML = `<div class="modal-card" style="width:430px;">
    <h3>${isEdit ? '✎ Edit dividend' : '➕ Add dividend'}</h3>
    <p class="modal-sub">Dividends are kept in the year they were received — this is <b>${y}</b>. Switch the year at the top to add one for another year.</p>
    <div class="modal-field"><label>Platform</label>
      <select id="divPlatform" class="input" style="width:100%;">${investments.map(i => `<option value="${escapeHtml(i.id)}" ${i.id===startPlat?'selected':''}>${escapeHtml(i.name)}${i.currency==='INR'?' (₹)':''}</option>`).join('')}</select></div>
    <div class="modal-field"><label>Holding</label><select id="divHolding" class="input" style="width:100%;"></select></div>
    <div class="modal-field"><label>Date received</label>
      <input type="date" id="divDate" class="input" style="width:100%;" value="${escapeHtml(defDate)}" min="${y}-01-01" max="${y}-12-31"></div>
    <div class="modal-field"><label>Amount received <span id="divCurLabel" class="hint"></span></label>
      <input type="text" inputmode="decimal" id="divAmount" class="input" style="width:100%;" placeholder="e.g. 42.50" value="${isEdit ? String(row.amount) : ''}">
      <div id="divPreview" style="font-size:11.5px; color:var(--text-dim); min-height:16px; margin-top:4px;"></div></div>
    <div class="modal-field"><label>Note <span class="hint">optional</span></label>
      <input type="text" id="divNote" class="input" style="width:100%;" maxlength="120" value="${isEdit ? escapeHtml(row.note) : ''}"></div>
    <div class="modal-actions"><button class="btn small" id="divCancel">Cancel</button><button class="btn small primary" id="divSave">${isEdit ? 'Save changes' : 'Add dividend'}</button></div>
  </div>`;
  document.body.appendChild(overlay);
  const $ = id => overlay.querySelector('#' + id);
  const platSel = $('divPlatform'), holdSel = $('divHolding'), amtEl = $('divAmount'), dateEl = $('divDate'), prev = $('divPreview');
  const curPlat = () => investments.find(i => i.id === platSel.value);
  const fillHoldings = (selectId) => {
    const inv = curPlat();
    const list = (inv && inv.holdings) || [];
    const cnt = {}; list.forEach(h => { const n = divName(h); cnt[n] = (cnt[n]||0) + 1; });
    holdSel.innerHTML = list.map(h => {
      const n = divName(h);
      const label = (cnt[n] > 1 && h.symbol ? `${n} (${h.symbol})` : n) + (h.status === 'closed' ? ' — sold' : '');
      return `<option value="${escapeHtml(h.id)}" ${h.id===selectId?'selected':''}>${escapeHtml(label)}</option>`;
    }).join('');
    const cur = (inv && inv.currency) || 'USD';
    $('divCurLabel').textContent = cur === 'INR' ? '(in ₹, rupees)' : '(in $, dollars)';
    updatePreview();
  };
  const parseAmt = () => { const raw = amtEl.value.trim().replace(/[$₹,\s]/g,''); if(raw === '') return null; const v = evalExpr(raw); return (v === null || !isFinite(v)) ? null : v; };
  function updatePreview(){
    const inv = curPlat(); const v = parseAmt();
    if(!inv || v === null || !(v > 0)){ prev.textContent = amtEl.value.trim() === '' ? '' : 'Type a positive number, like 42.50'; return; }
    const cur = inv.currency || 'USD';
    const m = /^(\d{4})-(\d{2})/.exec(dateEl.value || '');
    const mi = m ? Number(m[2]) - 1 : 0, yr = m ? Number(m[1]) : y;
    prev.innerHTML = cur === 'INR' ? `${fmtInr(v)} ≈ <b>${fmt$(nativeMonthToUsd(v, 'INR', yr, mi), 2)}</b> at ${MONTHS[mi]}'s rate` : `${fmt$(v, 2)}`;
  }
  platSel.addEventListener('change', ()=>fillHoldings(null));
  amtEl.addEventListener('input', updatePreview); dateEl.addEventListener('change', updatePreview);
  fillHoldings(isEdit ? row.h.id : null);
  const close = () => overlay.remove();
  $('divCancel').addEventListener('click', close);
  overlay.addEventListener('click', e => { if(e.target === overlay) close(); });
  amtEl.addEventListener('keydown', e => { if(e.key === 'Enter'){ e.preventDefault(); $('divSave').click(); } });
  $('divSave').addEventListener('click', ()=>{
    const inv = curPlat(); const h = inv && (inv.holdings || []).find(x => x.id === holdSel.value);
    if(!inv || !h){ showToast('Pick a holding first'); return; }
    const amount = parseAmt();
    if(amount === null || !(amount > 0)){ showToast('Enter the amount received (a number above 0)'); amtEl.focus(); return; }
    const date = dateEl.value;
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number(date.slice(0,4)) !== Number(y)){ showToast(`The date must be in ${y} — switch the year at the top to add one for another year`); dateEl.focus(); return; }
    const amt = roundCents(amount), note = $('divNote').value.trim();
    const dupe = (h.dividends || []).some(d => d && d !== (row && row.d) && d.date === date && Math.abs(num(d.amount) - amt) < 0.005);
    if(dupe && !confirm(`${divName(h)} already has a dividend of ${fmtNative(amt, inv.currency)} on ${date}.\n\nAdd it again anyway?`)) return;
    const currency = inv.currency || 'USD';
    if(isEdit){
      const d = row.d;
      d.date = date; d.amount = amt; d.currency = currency;
      if(note) d.note = note; else delete d.note;
      if(row.h !== h){                                   // moved to a different holding
        const oldList = row.h.dividends || []; const i = oldList.indexOf(d); if(i > -1) oldList.splice(i, 1);
        if(!h.dividends) h.dividends = [];
        h.dividends.push(d);
      }
    } else {
      if(!h.dividends) h.dividends = [];
      const rec = { id: uid(), date, amount: amt, currency, src: 'manual' };
      if(note) rec.note = note;
      h.dividends.push(rec);
    }
    markDirty('holdings', {tab:'holdings', action: isEdit ? 'edit' : 'add', target:'Dividend ' + divName(h), field:'dividend', oldVal: isEdit ? fmtNative(row.amount, row.currency) : '', newVal: fmtNative(amt, currency)});
    close();
    showToast(`${isEdit ? 'Dividend updated' : 'Dividend added'} — ${divName(h)} ${fmtNative(amt, currency)}. Press Save to keep it.`);
    renderHoldings();
  });
}