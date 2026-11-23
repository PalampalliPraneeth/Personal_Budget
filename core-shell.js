const TABS = [
  {id:'overview', label:'Overview', icon:'🧭'},
  {id:'cashflow', label:'Cash Flow', icon:'💵'},
  {id:'income', label:'Income', icon:'💰'},
  {id:'expenses', label:'Expenses', icon:'🧾'},
  {id:'budget', label:'Budget', icon:'📋'},
  {id:'savings', label:'Savings', icon:'🏦'},
  {id:'assets', label:'Assets', icon:'🏡'},
  {id:'investments', label:'Investments', icon:'📈'},
  {id:'holdings', label:'Holdings', icon:'📦'},
  {id:'recurring', label:'Recurring', icon:'🔁'},
  {id:'debt', label:'Debt Payoff', icon:'🎯'},
  {id:'insurance', label:'Insurance', icon:'🛡️'},
  {id:'planner', label:'Financial Plan', icon:'🧮'},
  {id:'data', label:'Data & Import', icon:'📤'}
];

function guardAndSwitch(doSwitch){
  if(isDirty && storageMode!=='unavailable'){
    if(confirm('You have unsaved changes. Save them now before continuing?')){
      persistData(false).then(doSwitch);
      return;
    }
  }
  doSwitch();
}

const SIDEBAR_COLLAPSED_KEY = 'ledger:sidebarCollapsed';

/* ---- Simple / Advanced view (see initApp wiring below) ---- */
const SIMPLE_HIDDEN_TABS = ['budget', 'insurance', 'planner'];
const VIEW_PREFS_KEY = 'ledger:viewPrefs';
let viewMode = 'advanced';      // 'simple' | 'advanced'  (default: everything visible, as before)
let showAllTabs = false;        // in Simple mode: reveal the hidden tabs
let revealedTabs = new Set();   // tabs opened from a link while hidden (cleared when the mode changes)

function loadViewPrefs(){
  try{
    const p = JSON.parse(localStorage.getItem(VIEW_PREFS_KEY) || 'null');
    if(p && p.mode === 'simple') viewMode = 'simple';
    if(p && p.showAll === true) showAllTabs = true;
  }catch(e){ /* storage blocked: keep defaults */ }
}
function saveViewPrefs(){
  try{ localStorage.setItem(VIEW_PREFS_KEY, JSON.stringify({ mode: viewMode, showAll: showAllTabs })); }catch(e){}
}
function tabIsHiddenNow(id){
  return viewMode === 'simple' && SIMPLE_HIDDEN_TABS.includes(id) && !showAllTabs && !revealedTabs.has(id);
}
function activateTab(id){
  document.querySelectorAll('.tab-btn').forEach(x => x.classList.toggle('active', x.dataset.tab === id));
  document.querySelectorAll('.panel').forEach(x => x.classList.toggle('active', x.id === 'panel-' + id));
}
function applyViewMode(rerender){
  TABS.forEach(t => {
    const hide = tabIsHiddenNow(t.id);
    const btn = document.querySelector('.tab-btn[data-tab="' + t.id + '"]');
    const panel = document.getElementById('panel-' + t.id);
    if(btn) btn.classList.toggle('mode-hidden', hide);
    if(panel) panel.classList.toggle('mode-hidden', hide);
  });
  // If the open tab just got hidden, move to Overview.
  const cur = document.querySelector('.tab-btn.active');
  if(cur && cur.classList.contains('mode-hidden')){ activateTab('overview'); }
  // Toggle buttons
  document.querySelectorAll('#viewModeToggle [data-mode]').forEach(b => b.classList.toggle('active', b.dataset.mode === viewMode));
  const all = document.getElementById('showAllTabsBtn');
  if(all){
    all.style.display = viewMode === 'simple' ? '' : 'none';
    all.textContent = showAllTabs ? 'Hide extra tabs' : 'Show all tabs';
  }
  if(rerender !== false && typeof renderActive === 'function' && document.getElementById('tabs')){
    try{ renderActive(); }catch(e){ console.error('[view mode]', e); }
  }
}
function setViewMode(mode){
  viewMode = mode === 'simple' ? 'simple' : 'advanced';
  revealedTabs.clear();
  applyViewMode();
  // Ask before saving. Yes = remembered on reload. No = this session only.
  const name = viewMode === 'simple' ? 'Simple' : 'Advanced';
  if(window.confirm('Save "' + name + '" as your view?\n\nOK = remember it after reload.\nCancel = use it for now only.')){
    saveViewPrefs();
  }
}

function closeMobileSidebar(){
  const sidebar = document.getElementById('sidebar');
  const backdrop = document.getElementById('sidebarBackdrop');
  if(sidebar) sidebar.classList.remove('mobile-open');
  if(backdrop) backdrop.classList.remove('show');
}

function initSidebar(){
  const sidebar = document.getElementById('sidebar');
  const backdrop = document.getElementById('sidebarBackdrop');
  const mobileToggle = document.getElementById('sidebarToggleMobile');
  const collapseBtn = document.getElementById('sidebarCollapseBtn');
  if(!sidebar) return;

  // Desktop collapse — a plain UI preference (not ledger data), remembered
  // across reloads via ordinary localStorage. Wrapped in try/catch since
  // private-browsing modes can throw on access; falls back to expanded.
  let collapsed = false;
  try{ collapsed = localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1'; }catch(e){ /* default to expanded */ }
  sidebar.classList.toggle('collapsed', collapsed);

  if(collapseBtn){
    collapseBtn.addEventListener('click', ()=>{
      const nowCollapsed = !sidebar.classList.contains('collapsed');
      sidebar.classList.toggle('collapsed', nowCollapsed);
      try{ localStorage.setItem(SIDEBAR_COLLAPSED_KEY, nowCollapsed ? '1' : '0'); }catch(e){}
    });
  }

  // Mobile off-canvas drawer — hamburger opens it, tapping the backdrop,
  // pressing Escape, or picking a nav item (see the tab click handler above)
  // all close it.
  if(mobileToggle){
    mobileToggle.addEventListener('click', ()=>{
      sidebar.classList.add('mobile-open');
      if(backdrop) backdrop.classList.add('show');
    });
  }
  if(backdrop) backdrop.addEventListener('click', closeMobileSidebar);
  document.addEventListener('keydown', (e)=>{ if(e.key==='Escape') closeMobileSidebar(); });
}

async function renderActivityDropdown(){
  const container = document.getElementById('activityDropdownContent');
  if(!container) return;
  await loadLogs();

  const html = `
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
      <h4 style="margin:0;">Activity — last 15 days</h4>
      <span style="font-family:var(--font-mono); font-size:10px; color:var(--text-faint);">ID: ${escapeHtml(localStorage.getItem('ledger:supabase:user')?.slice(0,16)||'unknown')}…</span>
    </div>

    <div style="max-height:60vh; overflow-y:auto;">
      ${changeLog.length ? changeLog.map((e, i) => `
        <div style="padding:10px 0; border-bottom:1px solid var(--line-soft); ${i===0?'border-top:1px solid var(--line-soft);':''}">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
            <div style="font-family:var(--font-mono); font-size:10.5px; color:var(--gold-soft); font-weight:600; line-height:1.4;">${escapeHtml(e.summary)}</div>
            <div style="font-family:var(--font-mono); font-size:10px; color:var(--text-dim); white-space:nowrap; flex-shrink:0;">${new Date(e.ts).toLocaleString('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})}</div>
          </div>
          ${e.details && e.details.length ? `
            <div style="margin-top:6px; padding-left:10px; border-left:2px solid var(--line);">
              ${e.details.slice(0,5).map(d => `
                <div style="font-size:11px; color:var(--text-dim); margin:3px 0; display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                  <span style="color:var(--text); font-weight:500;">${escapeHtml(d.target)}</span>
                  ${d.field ? `<span style="color:var(--text-faint);">(${escapeHtml(d.field)})</span>` : ''}
                  ${d.action==='edit' && d.oldVal!==undefined ? `
                    <span style="font-family:var(--font-mono); font-size:11px;">
                      <span style="color:var(--text-faint); text-decoration:line-through;">${escapeHtml(d.oldVal)}</span>
                      <span style="color:var(--gold-soft); margin:0 4px;">→</span>
                      <span style="color:var(--good);">${escapeHtml(d.newVal)}</span>
                    </span>
                  ` : ''}
                  ${d.action==='add' ? '<span style="color:var(--good); font-size:10px;">[+ added]</span>' : ''}
                  ${d.action==='delete' ? '<span style="color:var(--danger); font-size:10px;">[✕ deleted]</span>' : ''}
                </div>
              `).join('')}
              ${e.details.length > 5 ? `<div style="font-size:10px; color:var(--text-faint); margin-top:4px;">+${e.details.length-5} more changes</div>` : ''}
            </div>
          ` : ''}
        </div>
      `).join('') : '<div style="color:var(--text-faint); padding:20px 0; text-align:center;">No activity recorded yet.</div>'}
    </div>

    <div style="margin-top:14px; padding-top:10px; border-top:1px solid var(--line); font-size:10.5px; color:var(--text-faint); text-align:center;">
      Location tracking is disabled.
    </div>
  `;
  container.innerHTML = html;
}

function initShell(){
  const today = new Date();
  document.getElementById('todayStr').textContent = today.toLocaleDateString('en-US',{weekday:'long', month:'long', day:'numeric', year:'numeric', hour:'numeric', minute:'2-digit'});

  const yearSel = document.getElementById('yearSelect');
  const ADD_YEAR_VALUE = '__add_year__';
  function rebuildYearOptions(){
    yearSel.innerHTML = '';
    Object.keys(DATA).filter(k=>/^\d+$/.test(k)).sort((a,b)=>b-a).forEach(y=>{
      const o = document.createElement('option'); o.value=y; o.textContent=y; yearSel.appendChild(o);
    });
    /* BUGFIX (#22): "add a year" now lives INSIDE the year dropdown itself
       (as its own option, always last/oldest-looking in the list) instead
       of a separate ＋ button next to it — selecting it runs the same
       add-year flow below, then the dropdown resets to a real year so
       this placeholder is never left "selected". */
    const addOpt = document.createElement('option');
    addOpt.value = ADD_YEAR_VALUE;
    addOpt.textContent = '＋ Add a new year';
    yearSel.appendChild(addOpt);
  }
  rebuildYearOptions();
  /* BUGFIX (#23): the #22 fix above ("default to the most recent year on
     file") broke as soon as you actually used the "add a new year" feature
     it introduced — add 2027 while it's still 2026 (e.g. to plan ahead),
     and Math.max() picks 2027 on every refresh from then on, even though
     today is still in 2026. Prefer the year matching today's real date
     when it exists; only fall back to the most recent year on file (the
     old #22 behavior) when today's year hasn't been created yet. */
  const yearKeysAtBoot = Object.keys(DATA).filter(k=>/^\d+$/.test(k)).map(Number);
  const realCurrentYear = new Date().getFullYear();
  state.year = DATA[realCurrentYear] ? realCurrentYear
    : (yearKeysAtBoot.length ? Math.max(...yearKeysAtBoot) : realCurrentYear);
  yearSel.value = state.year;
  updateBrandYear();

  /* BUGFIX (#22): adding the next year to the ledger — until now the only
     years that could ever exist were the two hardcoded in
     buildDefaultData() (2025/2026), so 2027 had no way to be added short
     of editing source. Admin-only (guarded the same way other structural
     edits are), inserts a properly-shaped empty year via emptyYearShape(),
     and switches straight to it. */
  function addNewYear(){
    if(currentRole === 'readonly'){ yearSel.value = state.year; return; }
    const existingYears = Object.keys(DATA).filter(k=>/^\d+$/.test(k)).map(Number);
    const nextYear = (existingYears.length ? Math.max(...existingYears) : new Date().getFullYear()-1) + 1;
    if(DATA[nextYear]){
      showToast(`${nextYear} already exists`);
      yearSel.value = state.year;
      return;
    }
    if(!confirm(`Add ${nextYear} to the ledger? Your accounts, cards, categories, savings, goals, assets, investments and holdings carry over from earlier years, with every prior-year total carried in.`)){
      yearSel.value = state.year;
      return;
    }
    if(window.YearSync){ YearSync.createYear(DATA, nextYear); } else { DATA[nextYear] = emptyYearShape(); }
    rebuildYearOptions();
    state.year = nextYear;
    yearSel.value = nextYear;
    state.month = 'ALL';
    refreshMonthOptions();
    updateBrandYear();
    markDirty('data', {tab:'data', action:'add-year', target:String(nextYear)});
    renderActive();
    showToast(`${nextYear} added — remember to Save`);
  }
  /* Delete the NEWEST year, and only if it is a FUTURE year (e.g. one added
     by mistake). Only the newest, so the years before it -- and every carried
     total that depends on them -- can never be broken by a deletion in the
     middle. */
  function yearHasOwnEntries(yd){
    let found = false;
    const NUM_ARRAYS = ['m','raw','mSelf','mEmployer'];
    (function walk(o, key){
      if(found || o===null || typeof o!=='object') return;
      if(Array.isArray(o)){
        if(NUM_ARRAYS.includes(key) && o.some(v=>v!==null && v!==undefined && v!=='' && Number(v)!==0)){ found = true; return; }
        if((key==='transactions' || key==='dividends' || key==='portfolioSnapshots') && o.length){ found = true; return; }
        if(key==='lots' && o.some(l=>l && !l.opening)){ found = true; return; }
        o.forEach(v=>walk(v, key));
        return;
      }
      Object.keys(o).forEach(k=>walk(o[k], k));
    })(yd, '');
    return found;
  }
  /* Only a FUTURE year (later than today's calendar year) can ever be deleted
     -- i.e. one added by mistake. The current year and every past year are
     permanent. Returns that year, or null when there is nothing deletable. */
  function deletableFutureYear(){
    const years = Object.keys(DATA).filter(k=>/^\d{4}$/.test(k)).map(Number).sort((a,b)=>a-b);
    if(years.length < 2) return null;
    const y = years[years.length-1];
    return y > new Date().getFullYear() ? y : null;
  }
  window.deletableFutureYear = deletableFutureYear;
  function deleteLatestYear(){
    if(currentRole === 'readonly'){ showToast('Read-only access: cannot delete a year'); return; }
    const years = Object.keys(DATA).filter(k=>/^\d{4}$/.test(k)).map(Number).sort((a,b)=>a-b);
    const y = deletableFutureYear();
    if(y === null){ showToast('Only a future year added by mistake can be deleted. The current year and past years are permanent.'); return; }
    if(yearHasOwnEntries(DATA[y])){
      const typed = prompt(`${y} contains numbers, transactions or holdings you entered. Deleting it removes ALL of that (earlier years are not touched).\n\nType ${y} to confirm deleting it:`);
      if(typed === null || typed.trim() !== String(y)) { showToast('Delete cancelled'); return; }
    } else if(!confirm(`Delete ${y}? It is empty -- nothing was entered in it. Earlier years are not touched.`)){
      return;
    }
    delete DATA[y];
    if(DATA.yearSyncSeeded) delete DATA.yearSyncSeeded[y];
    try{ if(window.YearSync) YearSync.rebaseline(DATA); }catch(e){ console.error('[YearSync]', e); }
    if(state.year === y){ state.year = years[years.length-2]; state.month = 'ALL'; }
    rebuildYearOptions();
    yearSel.value = state.year;
    refreshMonthOptions();
    updateBrandYear();
    markDirty('data', {tab:'data', action:'delete-year', target:String(y)});
    renderActive();
    showToast(`${y} deleted -- remember to Save`);
  }
  window.deleteLatestYear = deleteLatestYear;
  yearSel.addEventListener('change', ()=>{
    if(yearSel.value === ADD_YEAR_VALUE){
      guardAndSwitch(addNewYear);
      return;
    }
    guardAndSwitch(()=>{ state.year = Number(yearSel.value); state.month='ALL'; refreshMonthOptions(); updateBrandYear(); renderActive(); });
  });

  refreshMonthOptions();
  document.getElementById('monthSelect').addEventListener('change', (e)=>{ guardAndSwitch(()=>{ state.month = e.target.value; renderActive(); }); });

  const tabsEl = document.getElementById('tabs');
  const panelsEl = document.getElementById('panels');
  TABS.forEach((t,i)=>{
    const b = document.createElement('button');
    b.className='tab-btn'+(i===0?' active':'');
    b.dataset.tab=t.id;
    b.title = t.label;
    b.innerHTML = `<span class="tab-icon">${t.icon}</span><span class="tab-label">${t.label}</span>`;
    b.addEventListener('click', ()=>{
      closeMobileSidebar(); // tapping any item closes the off-canvas drawer, regardless of the guard outcome below
      guardAndSwitch(()=>{
        document.querySelectorAll('.tab-btn').forEach(x=>x.classList.remove('active'));
        document.querySelectorAll('.panel').forEach(x=>x.classList.remove('active'));
        b.classList.add('active');
        document.getElementById('panel-'+t.id).classList.add('active');
        renderActive();
      });
    });
    tabsEl.appendChild(b);
    const p = document.createElement('div');
    p.className='panel'+(i===0?' active':'');
    p.id='panel-'+t.id;
    panelsEl.appendChild(p);
  });

  /* ---- Simple / Advanced view --------------------------------------------
     Simple hides the tabs in SIMPLE_HIDDEN_TABS. They are only hidden, not
     deleted: their code and data stay exactly as they were. "Show all tabs"
     reveals them. Advanced shows every tab. Choice is remembered in this browser. */
  loadViewPrefs();
  document.querySelectorAll('#viewModeToggle [data-mode]').forEach(b => b.addEventListener('click', () => setViewMode(b.dataset.mode)));
  document.getElementById('showAllTabsBtn').addEventListener('click', () => { showAllTabs = !showAllTabs; applyViewMode(); });
  applyViewMode(false);   // at startup data is not loaded yet, so don't render panels here

  initSidebar();

  document.getElementById('exportBtn').addEventListener('click', ()=>{
    const blob = new Blob([JSON.stringify(DATA,null,2)], {type:'application/json'});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href=url; a.download='budget-ledger-data.json'; a.click();
    URL.revokeObjectURL(url);
  });

  document.getElementById('headerSaveBtn').addEventListener('click', ()=>persistData(false));
  document.getElementById('saveBarSaveBtn').addEventListener('click', ()=>persistData(false));
  document.getElementById('saveBarDiscardBtn').addEventListener('click', ()=>{
    if(confirm('This throws away every change since your last save. Continue?')) discardChanges();
  });
  document.getElementById('lockBtn').addEventListener('click', ()=>{
    guardAndSwitch(async ()=>{
      currentRole = null;
      await forgetSession();
      showPinOverlay((role)=>{ currentRole=role; logAccess(role); initShellReadonlyRefresh(); renderActive(); });
    });
  });

  /* ---- Activity bell (admin only) ---- */
  const bell = document.getElementById('activityBell');
  const dropdown = document.getElementById('activityDropdown');
  if(bell){
    bell.style.display = currentRole==='admin' ? '' : 'none';
    bell.addEventListener('click', async (e)=>{
      e.stopPropagation();
      /* BUGFIX (#19b): this handler used to open the dropdown
         unconditionally — it only ever ran for admin because the whole
         addEventListener call was inside `if(currentRole==='admin')`,
         but that check happened once at bind time, not at click time. If
         you locked and re-entered as readonly later, the *same* listener
         (bound back when you were admin) was still attached and the bell
         was still visible (see initShellReadonlyRefresh()), so readonly
         could open it. Checking currentRole here too closes that gap even
         if the bell's display style is ever left stale. */
      if(currentRole !== 'admin') return;
      const isOpen = dropdown.style.display === 'block';
      if(!isOpen){
        await renderActivityDropdown(); // fresh fetch every open
        dropdown.style.display = 'block';
      } else {
        dropdown.style.display = 'none';
      }
    });
    document.addEventListener('click', (e)=>{
      if(dropdown.style.display==='block' && !dropdown.contains(e.target) && e.target!==bell){
        dropdown.style.display = 'none';
      }
    });
  }

  window.addEventListener('beforeunload', (e)=>{
    if(isDirty){ e.preventDefault(); e.returnValue=''; }
  });

  const tipEl = document.getElementById('cellTooltip');
  document.addEventListener('mouseover', (e)=>{
    const td = e.target.closest('[data-tip]');
    if(!td) return;
    tipEl.textContent = td.getAttribute('data-tip');
    const rect = td.getBoundingClientRect();
    tipEl.style.left = (rect.left + rect.width/2) + 'px';
    tipEl.style.top = (rect.top - 8) + 'px';
    tipEl.style.transform = 'translate(-50%, -100%)';
    tipEl.classList.add('show');
  });
  document.addEventListener('mouseout', (e)=>{
    if(e.target.closest('[data-tip]')) tipEl.classList.remove('show');
  });

  initShellReadonlyRefresh();
}

function initShellReadonlyRefresh(){
  if(currentRole==='readonly'){
    document.querySelector('.footer-note').textContent = 'You are in read-only mode — editing is turned off. Use the 🔒 button and the admin PIN to make changes.';
  } else {
    document.querySelector('.footer-note').textContent = "Every figure here lives in your browser's private storage for this ledger — edit a cell, add a category, or drop in a new spreadsheet any time.";
  }
  /* BUGFIX (#19b): re-sync the bell's visibility on every role switch
     (this runs right after re-entering a PIN), not just at initShell()'s
     original one-time bind — see the comment on the bell's click handler
     in initShell() for the full story. */
  const bell = document.getElementById('activityBell');
  const dropdown = document.getElementById('activityDropdown');
  if(bell) bell.style.display = currentRole==='admin' ? '' : 'none';
  if(dropdown && currentRole!=='admin') dropdown.style.display = 'none';
}

function updateBrandYear(){
  const em = document.getElementById('brandYearEm');
  if(em) em.textContent = state.year;
}

function refreshMonthOptions(){
  const sel = document.getElementById('monthSelect');
  sel.innerHTML='';
  const optAll = document.createElement('option'); optAll.value='ALL'; optAll.textContent='Full Year';
  sel.appendChild(optAll);
  MONTHS.forEach((m,i)=>{ const o=document.createElement('option'); o.value=i; o.textContent=m+' '+state.year; sel.appendChild(o); });
  state.month = String(currentSnapshotMonth(state.year));
  sel.value = state.month;
  document.getElementById('scopeStr').textContent = state.year + ' · ' + MONTHS[Number(state.month)];
}
function updateScopeStr(){
  document.getElementById('scopeStr').textContent = state.year + ' · ' + (state.month==='ALL' ? 'Full Year' : MONTHS[Number(state.month)]);
}

function renderActive(){
  updateScopeStr();
  const active = document.querySelector('.tab-btn.active').dataset.tab;
  if(active==='overview') renderOverview();
  if(active==='cashflow') renderCashFlow();
  if(active==='income') renderIncome();
  if(active==='expenses') renderExpenses();
  if(active==='budget') renderBudget();
  if(active==='savings') renderSavings(); 
  if(active==='assets') renderAssets();
  if(active==='investments') renderInvestments();
  if(active==='holdings') renderHoldings();
  if(active==='recurring') renderRecurring();
  if(active==='debt') renderDebt();
  if(active==='planner') renderPlanner();
  if(active==='data') renderDataTab();
  if(active==='insurance') renderInsurance();
  applyReadOnlyGuard();
}

function destroyChart(key){ if(charts[key]){ charts[key].destroy(); delete charts[key]; } }
function safeChart(canvasEl, config){
  if(typeof Chart==='undefined' || !canvasEl){
    if(canvasEl && canvasEl.parentElement){
      canvasEl.parentElement.innerHTML = '<div class="section-sub" style="padding:20px 0;">Chart unavailable — charting library failed to load.</div>';
    }
    return null;
  }
  return new Chart(canvasEl, config);
}

const chartFont = { family:"'IBM Plex Mono', monospace", size:11 };
/* Chart.defaults are applied inside boot(), once Chart.js is confirmed loaded */

/* =========================================================================
   OVERVIEW TAB
   ========================================================================= */