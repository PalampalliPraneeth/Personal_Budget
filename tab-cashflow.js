/* =========================================================================
   CASH FLOW TAB
   ========================================================================= */
/* Timezone-safe date parsing (parseLocalDateParts, toLocalISODate) now lives
   in core-data.js, shared by every tab — see that file for why it matters. */

function ensureBanksMigration(){
  const y = state.year;
  if(!yearData(y).banks) yearData(y).banks = [];
  // Migrate old banks (balance/lastUpdated) to new format (m array)
  yearData(y).banks.forEach(b => {
    if(!b.m) b.m = n12();
    // If old single balance exists, stuff it into current month as a starting
    // point — but only if it's a REAL balance. A legacy `balance: 0` on an
    // account that simply never had data yet must NOT become an explicit
    // override, or it silently blocks carry-forward forever (the exact bug
    // that caused a brand-new-looking account to show $0 instead of carrying
    // its most recent real balance).
    if(b.balance !== undefined && b.balance !== null && b.m.every(v => v === null)){
      const today = new Date();
      const cm = today.getMonth();
      const legacyBal = num(b.balance);
      if(legacyBal !== 0) b.m[cm] = legacyBal;
      delete b.balance;
      delete b.lastUpdated;
    }
    if(!b.type) b.type = 'checking';
    if(b.type==='credit' && b.creditLimit===undefined) b.creditLimit = null;
    if(b.type==='credit' && b.billingCycleDay===undefined) b.billingCycleDay = null;
    if(b.type==='credit' && b.paymentDueDay===undefined) b.paymentDueDay = null;
    if(!b.transactions) b.transactions = [];
    if(b.lastUpdatedAt===undefined) b.lastUpdatedAt = null;
    repairBankBalancesFromTransactions(b);
  });
}

/* One-time, ongoing self-heal for data written before the carry-forward fix.
   Any month that has logged transactions gets recomputed as
   (correct running balance carried in) + (that month's own transaction total) —
   rather than trusting whatever number is currently sitting in that cell, which
   for months touched by the old bug is simply that month's own delta with no
   carry-in at all. Months with NO transactions (including any you set purely by
   typing a number into the Advanced table) are left completely untouched, since
   there's no transaction log to verify them against and they may be intentional. */
function repairBankBalancesFromTransactions(bank){
  const deltaByMonth = new Array(12).fill(0);
  const touched = new Array(12).fill(false);
  (bank.transactions||[]).forEach(t=>{
    const i = t.monthIdx;
    if(i==null || i<0 || i>11) return;
    deltaByMonth[i] += num(t.amount);
    touched[i] = true;
  });
  if(!touched.some(Boolean)) return; // no transaction log to reconcile against

  let carry = null; // the correct running balance as we sweep forward through the year
  let changed = false;
  for(let i=0;i<12;i++){
    if(touched[i]){
      const correct = roundCents((carry ?? (bank.carryFromPrior ? num(bank.openingBalance) : 0)) + deltaByMonth[i]);
      if(bank.m[i] !== correct){ bank.m[i] = correct; changed = true; }
      carry = correct;
    } else if(bank.m[i]!=null){
      // A manual entry with no transactions this month — trust it as the new baseline.
      carry = bank.m[i];
    }
    // else: blank month, nothing to reconcile, carry stays what it was.
  }
  if(changed){
    // Not the user's own edit, but it does need to actually reach storage —
    // otherwise this "fix" only lasts until the page reloads and the old
    // wrong numbers come back down from Supabase again.
    markDirty('cashflow', {tab:'cashflow', action:'edit', target:'Bank '+bank.name+' (auto-corrected)', field:'monthly balances', newVal:'recalculated from transaction history'});
  }
}
const BANK_TYPE_LABELS = { checking:'Checking', savings:'Savings', credit:'Credit Card', other:'Other' };
function timeAgo(ts){
  if(!ts) return 'no updates yet';
  const diffMs = Date.now() - ts;
  const mins = Math.floor(diffMs/60000);
  if(mins < 1) return 'just now';
  if(mins < 60) return mins+' minute'+(mins===1?'':'s')+' ago';
  const hrs = Math.floor(mins/60);
  if(hrs < 24) return hrs+' hour'+(hrs===1?'':'s')+' ago';
  const days = Math.floor(hrs/24);
  if(days < 30) return days+' day'+(days===1?'':'s')+' ago';
  const months = Math.floor(days/30);
  return months+' month'+(months===1?'':'s')+' ago';
}

/* ---------- Expense-category lookup (used by Add Money's "Expense" option) ---------- */
function flattenExpenseCategories(y){
  const groups = yearData(y).expenseGroups || [];
  const list = [];
  groups.forEach(g=>{
    (g.categories||[]).forEach(c=>{
      list.push({ id:c.id, name:c.name, groupId:g.id, groupName:g.name });
    });
  });
  return list;
}
function findExpenseCategoryById(y, catId){
  const groups = yearData(y).expenseGroups || [];
  for(const g of groups){
    const c = (g.categories||[]).find(x=>x.id===catId);
    if(c) return { cat:c, group:g };
  }
  return null;
}

/* ---------- Additive breakdown chain (so hover/edit shows the running composition, e.g. "1000+200+1000") ---------- */
/* Breakdown strings ("100+200") power the hover tooltip. Terms are SIGNED: a refund is appended as "-50", not "+-50"
   and not by wiping the string (that used to make the hover vanish as soon as a refund was logged). */
function signedTermStr(term){
  const t = Number(term) || 0;
  return (t < 0 ? '-' : '+') + String(Math.abs(t));
}
function appendAdditiveTerm(raw, prevVal, term){
  const base = raw!=null ? raw : (prevVal ? String(prevVal) : null);
  return base!=null ? (base + signedTermStr(term)) : String(roundCents(prevVal + term));
}
function stripAdditiveTerm(raw, term){
  if(raw==null) return null;
  const suffix = signedTermStr(term);
  if(raw.endsWith(suffix)) return raw.slice(0, -suffix.length) || null;
  if(raw === String(term)) return null;
  return null; // chain doesn't match exactly (e.g. hand-edited since) — safest fallback is to clear it
}
/* Savings-tab balances are a month-by-month BALANCE (not deposits): the latest month with a value > 0 wins, and a blank month
   carries the previous one. These mirror that rule so "send money to savings" adds to the real current balance. */
function savingsCarryValueAt(acc, monthIdx){
  const m = (acc && acc.m) || [];
  for(let i=monthIdx; i>=0; i--){ if(num(m[i])>0) return num(m[i]); }
  return (acc && acc.carryFromPrior) ? num(acc.openingBalance) : 0;
}
function shiftLaterSavings(acc, monthIdx, delta){
  if(!acc || !Array.isArray(acc.m) || !delta) return;
  for(let j=monthIdx+1; j<12; j++){ if(num(acc.m[j])>0) acc.m[j] = roundCents(num(acc.m[j]) + delta); }
}
function linkDescription(category, name){
  if(category==='savings') return 'in '+name+' savings';
  if(category==='income') return 'to '+name+' income';
  if(category==='expense') return 'under '+name;
  if(category==='debt') return 'toward '+name;
  if(category==='investment') return 'into '+name;
  if(category==='asset') return 'toward '+name;
  return 'under '+name;
}

/* ---- Account / card DELETE buttons are switched OFF ----
   The red ✕ on bank accounts and credit cards (which wipes the account AND its whole history) is hidden so it can't be
   clicked by accident. Use the ⊘ "close account" button instead: it keeps everything and can be reopened.
   To bring the ✕ back, change false to true. */
const ALLOW_ACCOUNT_DELETE = false;

let cashflowFullYearView = false;
let cashflowShowClosed = false;   // "Show closed accounts" toggle (like Show paid-off on the Debt page)

/* Given a day-of-month (1-31) that a card's cycle closes on, find the actual
   calendar dates of the CURRENT, in-progress cycle — e.g. if it closes on
   the 27th and today is Sep 15, that's "Aug 28 – Sep 27": started the day
   after the last close, runs through the upcoming one. Clamps to the real
   last day of shorter months (day 31 in a 30-day month closes on the 30th)
   instead of overflowing into the next month. */
function dayInMonthClamped(year, month, day){ // month is 0-indexed
  const lastDay = new Date(year, month+1, 0).getDate();
  return new Date(year, month, Math.min(day, lastDay));
}
function currentBillingCycleRange(billingCycleDay, refDate){
  const day = Number(billingCycleDay);
  if(!day || day<1 || day>31) return null;
  refDate = refDate || new Date();
  const y = refDate.getFullYear(), m = refDate.getMonth();
  let close = dayInMonthClamped(y, m, day);
  if(close < refDate){
    // Already closed this month — the ACTIVE cycle is this close through next month's.
    const nm = m===11?0:m+1, ny = m===11?y+1:y;
    const nextClose = dayInMonthClamped(ny, nm, day);
    const start = new Date(close); start.setDate(start.getDate()+1);
    return {start, end: nextClose};
  }
  // Hasn't closed yet this month — the ACTIVE cycle started at last month's close.
  const pm = m===0?11:m-1, py = m===0?y-1:y;
  const prevClose = dayInMonthClamped(py, pm, day);
  const start = new Date(prevClose); start.setDate(start.getDate()+1);
  return {start, end: close};
}
/* Next upcoming due date on/after a given date (usually the cycle's end). */
function nextDueDateOnOrAfter(dueDay, onOrAfter){
  const day = Number(dueDay);
  if(!day || day<1 || day>31) return null;
  let y = onOrAfter.getFullYear(), m = onOrAfter.getMonth();
  let candidate = dayInMonthClamped(y, m, day);
  if(candidate < onOrAfter){
    m = m===11?0:m+1; y = m===0?y+1:y;
    candidate = dayInMonthClamped(y, m, day);
  }
  return candidate;
}
function fmtShortDate(d){ return d.toLocaleDateString('en-US',{month:'short', day:'numeric'}); }
/* Splits a credit card's total owed into what a real statement would show:
     - priorBalance: what was already owed before the CURRENTLY open cycle
       started. This is the amount actually due, by priorDueDate.
     - cycleSpend: net charges/payments logged since the current cycle
       opened. This doesn't come due yet — it accrues until the cycle
       closes and becomes NEXT statement's priorBalance.
   Returns null when there's no billing cycle configured (nothing to
   measure the split against) — callers should fall back to showing plain
   total owed, same as before this existed. */
/* A card's activity can straddle New Year (cycle Dec 28 - Jan 27): the late-
   December charges live in the old year's copy of the card and the January
   payment in the new year's. Statement math needs both, so gather the copies
   of this card from the other years too -- LATER years always; EARLIER years
   only back through a chain of carried-over copies, so years that were never
   linked (older manual data) keep behaving exactly as before. */
function cardHistoryTransactions(bank){
  const own = bank.transactions || [];
  try{
    if(!bank.sid || typeof DATA==='undefined' || !DATA) return own;
    const years = Object.keys(DATA).filter(k=>/^\d{4}$/.test(k)).map(Number).sort((a,b)=>a-b);
    const copies = years.map(yy=>({yy, b:(DATA[yy].banks||[]).find(x=>x && x.sid===bank.sid)})).filter(c=>c.b);
    const at = copies.findIndex(c=>c.b===bank);
    if(at<0) return own;
    let lo = at;
    while(lo>0 && copies[lo].b.carryFromPrior) lo--;      // include the copy the carry started from
    const out = [];
    for(let i=lo;i<copies.length;i++) (copies[i].b.transactions||[]).forEach(t=>out.push(t));
    return out;
  }catch(e){ return own; }
}
function creditCycleSplit(bank, y, today){
  if(!bank.billingCycleDay) return null;
  today = today || new Date();
  const cycleRange = currentBillingCycleRange(bank.billingCycleDay, today);
  if(!cycleRange) return null;
  const totalOwed = Math.max(0, -(accountDisplayValueAt(bank, creditSnapshotMonth(bank, y)) || 0));
  /* BUGFIX: this used to net ALL of this cycle's activity (charges minus
     payments) against totalOwed in one shot — `priorBalance = totalOwed -
     cycleSpend`. That silently breaks the moment a payment made mid-cycle
     is bigger than this cycle's own new charges (e.g. you pay off last
     month's statement plus a bit extra): the net goes negative, and
     subtracting a negative INFLATES priorBalance past what's actually
     owed — a real card showed "$84.87 due" while only $26.13 was owed in
     total. A real statement applies payments to the OLDER balance first,
     so: work out what was owed right at the previous cycle's close, sub-
     tract any payments made since (floored at 0 — you can't un-owe money
     you don't owe), and only apply whatever payment is left over against
     this cycle's own new charges. */
  let priorBalanceAtClose = 0, paymentsSinceClose = 0, chargesSinceClose = 0;
  cardHistoryTransactions(bank).forEach(t=>{
    if(!t.date) return;
    const p = parseLocalDateParts(t.date);
    const d = new Date(p.year, p.monthIdx, p.day);
    const amt = num(t.amount);
    if(d < cycleRange.start){
      priorBalanceAtClose += -amt; // amount<0 raises what's owed
    } else if(amt > 0){
      paymentsSinceClose += amt;
    } else {
      chargesSinceClose += -amt;
    }
  });
  priorBalanceAtClose = Math.max(0, roundCents(priorBalanceAtClose));
  const priorBalance = Math.max(0, roundCents(priorBalanceAtClose - paymentsSinceClose));
  const leftoverPayment = Math.max(0, roundCents(paymentsSinceClose - priorBalanceAtClose));
  const cycleSpend = Math.max(0, roundCents(chargesSinceClose - leftoverPayment));
  const priorClose = new Date(cycleRange.start); priorClose.setDate(priorClose.getDate()-1);
  const priorDueDate = bank.paymentDueDay ? nextDueDateOnOrAfter(bank.paymentDueDay, priorClose) : null;
  // The date THIS cycle's own spend will become due, once it closes —
  // same calc billingCycleLabel() already shows as "due Nov 8". Exposed
  // here too so a balance with no priorBalance (nothing already billed)
  // still gets a due date attached to what you do owe.
  const currentDueDate = bank.paymentDueDay ? nextDueDateOnOrAfter(bank.paymentDueDay, cycleRange.end) : null;
  return { totalOwed, cycleSpend, priorBalance, priorDueDate, currentDueDate, cycleStart: cycleRange.start, cycleEnd: cycleRange.end };
}
/* Single source of truth for the "Due ..." line shown under both the
   card row and the card detail modal — centralized after the two copies
   of this logic drifted (the row/modal version only handled priorBalance,
   so a balance that was ENTIRELY this-cycle spend with no prior statement
   showed no due date at all, even though real money was owed). Covers all
   three states: something already billed and due, nothing billed yet but
   still owed (due once this cycle closes), or genuinely paid off. */
function creditDueSubline(split, currency){
  if(!split) return '';
  if(split.priorBalance > 0.005){
    return `Due ${fmtShortDate(split.priorDueDate)}: <b style="color:var(--rust-soft);">${fmtNative(split.priorBalance,currency)}</b>${split.cycleSpend>0.005 ? ` · ${fmtNative(split.cycleSpend,currency)} not due yet` : ''}`;
  }
  if(split.cycleSpend > 0.005 && split.currentDueDate){
    return `Due ${fmtShortDate(split.currentDueDate)}: <b style="color:var(--rust-soft);">${fmtNative(split.cycleSpend,currency)}</b> <span style="color:var(--text-faint);">(this cycle, once it closes)</span>`;
  }
  return '';
}
/* The display line used in both the row list and the bank detail modal —
   real calculated dates, not just "bills on the 12th". */
function billingCycleLabel(b, refDate){
  refDate = refDate || new Date();
  if(!b.billingCycleDay && !b.paymentDueDay) return null;
  const parts = [];
  if(b.billingCycleDay){
    const range = currentBillingCycleRange(b.billingCycleDay, refDate);
    if(range) parts.push(`Cycle ${fmtShortDate(range.start)} – ${fmtShortDate(range.end)}`);
  } else {
    parts.push('Billing date not set');
  }
  if(b.paymentDueDay){
    const anchor = b.billingCycleDay ? currentBillingCycleRange(b.billingCycleDay, refDate).end : refDate;
    const due = nextDueDateOnOrAfter(b.paymentDueDay, anchor);
    if(due) parts.push(`due ${fmtShortDate(due)}`);
  } else {
    parts.push('due date not set');
  }
  return parts.join(' · ');
}

function renderCashFlow(){
  const y = state.year;
  const rows = computeCashFlow(y);
  const isFullYear = state.month==='ALL';
  const mi = isFullYear ? currentSnapshotMonth(y) : Number(state.month);
  const thisRow = rows[mi];
  const prevRow = mi>0 ? rows[mi-1] : null;

  const isMonthScope = state.month !== 'ALL';
  const showFullYear = cashflowFullYearView || !isMonthScope;
  const monthsToShow = showFullYear ? [0,1,2,3,4,5,6,7,8,9,10,11] : [mi];

  /* ---- Banks & credit cards ---- */
  ensureBanksMigration();
  const allAccounts = yearData(y).banks;
  const cashSnapIdx = currentSnapshotMonth(y);
  const bankUsdAt = (b, i) => accountDisplayUsdAt(b, y, i); // cash: carries last real balance forward (once it has any transaction) · credit: carries real owed balance
  // Sorted by how much money is actually involved (converted to USD so INR
  // and USD accounts compare on equal footing) — biggest balance first for
  // cash accounts, biggest amount owed first for credit cards — rather than
  // creation order, so the accounts that matter most surface automatically.
  // A closed account stops counting (and drops off the list) from the month it was closed; earlier months still show it.
  const isClosedNow = b => bankClosedFor(b, y, b.type==='credit' ? creditSnapshotMonth(b,y) : cashSnapIdx);
  const closedAccounts = allAccounts.filter(isClosedNow);
  const banks = allAccounts.filter(b=>b.type!=='credit' && !isClosedNow(b))
    .sort((a,b)=> (bankUsdAt(b, cashSnapIdx)||0) - (bankUsdAt(a, cashSnapIdx)||0));
  const creditCards = allAccounts.filter(b=>b.type==='credit' && !isClosedNow(b))
    .sort((a,b)=> Math.max(0,-(bankUsdAt(b, creditSnapshotMonth(b,y))||0)) - Math.max(0,-(bankUsdAt(a, creditSnapshotMonth(a,y))||0)));

  /* ---- Cash summary card + clickable bank list (Monarch-style) ---- */
  const cashTotal = sumArr(banks.map(b => bankUsdAt(b, cashSnapIdx) || 0));
  const cashPrevTotal = cashSnapIdx>0 ? sumArr(banks.map(b => bankUsdAt(b, cashSnapIdx-1) || 0)) : null;
  const cashDelta = cashPrevTotal===null ? null : cashTotal - cashPrevTotal;
  const cashDeltaPct = (cashPrevTotal && cashPrevTotal!==0) ? (cashDelta/Math.abs(cashPrevTotal))*100 : null;

  const creditOwedTotal = sumArr(creditCards.map(b => -(bankUsdAt(b, creditSnapshotMonth(b,y)) || 0)));

  // Same components Net Worth uses, so "% of assets" lines up with Overview.
  const invCurrentForAssets = sumArr(yearData(y).investments.map(it => {
    const platRows = (it.holdings && it.holdings.length && typeof platformHoldings === 'function') ? platformHoldings(y, it.id) : [];
    if(platRows.length) return sumArr(platRows.map(r=>r.currentValueUSD));
    return nativeMonthToUsd(num(it.currentValue), it.currency, y, cashSnapIdx);
  }));
  const savingsForAssets = sumArr((yearData(y).savingsAccounts||[]).map(acc=>nativeMonthToUsd(savingsBalanceNativeAt(acc, cashSnapIdx), acc.currency, y, cashSnapIdx)));
  const retirementForAssets = sumArr((yearData(y).retirementAccounts||[]).map(r=>retirementAccountTotalBalance(r)));
  const totalAssets = cashTotal + invCurrentForAssets + savingsForAssets + retirementForAssets;
  const cashPctOfAssets = totalAssets>0 ? (cashTotal/totalAssets)*100 : null;

  const bankRows = banks.map(b=>{
    const bal = accountDisplayValueAt(b, cashSnapIdx); // native currency, carried forward
    const initial = (b.name||'?').trim().charAt(0).toUpperCase() || '?';
    return `
    <div class="bank-row" data-bank-open="${b.id}">
      <div class="bank-row-icon">${initial}</div>
      <div class="bank-row-main">
        <div class="bank-row-name editable-inline" contenteditable="true" data-renamebank="${b.id}">${escapeHtml(b.name)}</div>
        <div class="bank-row-sub">${BANK_TYPE_LABELS[b.type]||'Checking'}</div>
      </div>
      <div class="bank-row-right">
        <div class="bank-row-balance">${bal===null?'—':fmtNative(bal,b.currency)} <span class="row-del" data-closebank="${b.id}" title="close account (keeps all history, you can reopen it)">⊘</span>${ALLOW_ACCOUNT_DELETE ? `<span class="row-del" data-delbank="${b.id}" title="delete account and its whole history">✕</span>` : ''}</div>
        <div class="bank-row-sub">${timeAgo(b.lastUpdatedAt)}</div>
      </div>
    </div>`;
  }).join('');

  const creditRows = creditCards.map(b=>{
    const bal = accountDisplayValueAt(b, creditSnapshotMonth(b,y)); // native currency, carried forward — see creditSnapshotMonth()
    const owed = bal===null ? 0 : Math.max(0,-bal);
    const hasLimit = b.creditLimit!=null && b.creditLimit>0;
    const pctUsed = hasLimit ? (owed/b.creditLimit)*100 : null;
    const pctColor = pctUsed===null ? 'var(--text-dim)' : pctUsed>=70 ? 'var(--rust-soft)' : pctUsed>=30 ? 'var(--gold-soft)' : 'var(--good)';
    const initial = (b.name||'?').trim().charAt(0).toUpperCase() || '?';
    const cycleLabel = billingCycleLabel(b);
    // Real-credit-card-app framing: what's actually due now (priorBalance,
    // frozen since before this cycle opened) vs what's still accruing in
    // the currently open cycle (cycleSpend, not due until next statement).
    const split = creditCycleSplit(b, y);
    const dueSublineText = creditDueSubline(split, b.currency);
    const dueSubline = dueSublineText ? `<div class="bank-row-sub">${dueSublineText}</div>` : '';
    return `
    <div class="bank-row" data-bank-open="${b.id}">
      <div class="bank-row-icon">${initial}</div>
      <div class="bank-row-main">
        <div class="bank-row-name editable-inline" contenteditable="true" data-renamebank="${b.id}">${escapeHtml(b.name)}</div>
        <div class="bank-row-sub">${hasLimit ? `${fmtNative(b.creditLimit,b.currency)} limit · <span style="color:${pctColor};">${pctUsed.toFixed(0)}% used</span>` : 'No preset limit'} <span class="row-del" data-editlimit="${b.id}" title="edit credit limit">✎</span></div>
        <div class="bank-row-sub">${cycleLabel ? cycleLabel : 'Billing cycle not set'} <span class="row-del" data-editcycle="${b.id}" title="edit billing cycle & due date">✎</span></div>
        ${dueSubline}
      </div>
      <div class="bank-row-right">
        <div class="bank-row-balance" style="color:${owed>0?'var(--rust-soft)':'var(--good)'}">${bal===null?'—':(owed>0?fmtNative(owed,b.currency)+' owed':'Paid off')} <span class="row-del" data-closebank="${b.id}" title="close card (keeps all history, you can reopen it)">⊘</span>${ALLOW_ACCOUNT_DELETE ? `<span class="row-del" data-delbank="${b.id}" title="delete card and its whole history">✕</span>` : ''}</div>
        <div class="bank-row-sub">${hasLimit ? fmtNative(Math.max(0,b.creditLimit-owed),b.currency)+' available' : timeAgo(b.lastUpdatedAt)}</div>
      </div>
    </div>`;
  }).join('');

  const closedRows = closedAccounts.map(b => {
    const initial = (b.name||'?').trim().charAt(0).toUpperCase() || '?';
    const when = /^\d{4}-\d{2}-\d{2}/.test(String(b.closedAt||'')) ? 'Closed ' + b.closedAt : 'Closed';
    return `
    <div class="bank-row" data-bank-open="${b.id}" style="opacity:.75;">
      <div class="bank-row-icon">${initial}</div>
      <div class="bank-row-main">
        <div class="bank-row-name">${escapeHtml(b.name)} <span class="debt-tag" style="font-size:10px;">closed</span></div>
        <div class="bank-row-sub">${b.type==='credit'?'Credit card':(BANK_TYPE_LABELS[b.type]||'Checking')} · ${when} · history kept</div>
      </div>
      <div class="bank-row-right"><div class="bank-row-balance"><button class="btn small" data-reopenbank="${b.id}">↺ Reopen</button></div></div>
    </div>`;
  }).join('');
  const closedSectionHtml = !closedAccounts.length ? '' : `
      <div style="text-align:center; margin:12px 0 4px;">
        <button class="btn small" id="toggleClosedAccounts">${cashflowShowClosed ? '▲ Hide closed accounts' : `▼ Show ${closedAccounts.length} closed account${closedAccounts.length===1?'':'s'}`}</button>
      </div>
      ${cashflowShowClosed ? `<div class="bank-row-list">${closedRows}</div>` : ''}`;

  const cashCard = `
    <div class="card cash-summary-card">
      <div class="cash-summary-head">
        <div class="cash-summary-title">Cash</div>
        <div class="cash-summary-value">${fmt$(cashTotal,2)}</div>
      </div>
      <div class="cash-summary-sub">
        ${cashDelta===null ? `<span class="section-sub" style="margin:0;">no prior month in ${y}</span>` : `
          <span class="cash-delta ${cashDelta>=0?'up':'down'}">${cashDelta>=0?'↑':'↓'} ${fmt$(Math.abs(cashDelta),2)}${cashDeltaPct===null?'':' ('+(cashDelta>=0?'+':'-')+Math.abs(cashDeltaPct).toFixed(1)+'%)'}</span>
          <span class="cash-delta-period">${MONTHS[cashSnapIdx-1]||'prior'} → ${MONTHS[cashSnapIdx]}</span>
        `}
        ${cashPctOfAssets===null?'':`<span class="cash-pct-assets">${cashPctOfAssets.toFixed(0)}% of assets</span>`}
      </div>
      <div class="bank-row-list">
        ${bankRows || '<div class="section-sub" style="padding:14px 0; text-align:center; margin:0;">No bank accounts yet — add one below.</div>'}
      </div>
      ${closedSectionHtml}
      <div class="addcat-row" style="margin-top:14px;">
        <input type="text" id="newBankName" placeholder="New bank name, e.g. HDFC, Schwab, Chase…" style="min-width:200px;">
        <select id="newBankType" style="background:var(--bg);border:1px solid var(--line);color:var(--text);border-radius:7px;padding:7px 10px;font-size:12.5px;">
          <option value="checking">Checking</option>
          <option value="savings">Savings</option>
          <option value="other">Other</option>
        </select>
        <select id="newBankCurrency" style="background:var(--bg);border:1px solid var(--line);color:var(--text);border-radius:7px;padding:7px 10px;font-size:12.5px;">
          <option value="USD">USD</option>
          <option value="INR">INR</option>
        </select>
        <button class="btn primary small" id="addBankBtn">+ Add bank</button>
      </div>
    </div>
  `;

  const cardsWithLimit = creditCards.filter(b=>b.creditLimit!=null && b.creditLimit>0);
  const totalLimit = sumArr(cardsWithLimit.map(b=>b.creditLimit));
  const totalOwedWithLimit = sumArr(cardsWithLimit.map(b=>Math.max(0,-(bankUsdAt(b, creditSnapshotMonth(b,y))||0))));
  const overallPct = totalLimit>0 ? (totalOwedWithLimit/totalLimit)*100 : null;

  const creditCard = `
    <div class="card cash-summary-card">
      <div class="cash-summary-head">
        <div class="cash-summary-title">Credit Cards</div>
        <div class="cash-summary-value" style="color:${creditOwedTotal>0?'var(--rust-soft)':'var(--good)'}">${fmt$(creditOwedTotal,2)} owed</div>
      </div>
      <p class="section-sub" style="margin-top:0;">A credit card is a liability, not income — it isn't added here. Log each purchase as an <b>Expense</b> from "+ Add money" below (it raises what's owed); when you pay the statement, log a <b>Transfer</b> from the paying bank to the card (it clears what's owed and lowers that bank's balance) — by month end the two match up automatically. This total is excluded from "Cash" above and from the reconciliation table, since it's debt, not cash on hand.
      ${overallPct===null ? '' : ` Across cards with a set limit, you're using <b>${overallPct.toFixed(0)}%</b> of ${fmt$(totalLimit,0)} available (cards with no preset limit, like an Amex with no fixed cap, aren't counted here).`}</p>
      <div class="bank-row-list">
        ${creditRows || '<div class="section-sub" style="padding:14px 0; text-align:center; margin:0;">No credit cards yet — add one below.</div>'}
      </div>
      <div class="addcat-row" style="margin-top:14px; flex-wrap:wrap;">
        <input type="text" id="newCreditName" placeholder="New card name, e.g. Amex Blue Cash…" style="min-width:180px;">
        <input type="number" id="newCreditLimit" min="0" step="any" placeholder="Credit limit (blank = no preset limit)" style="min-width:220px; background:var(--bg);border:1px solid var(--line);color:var(--text);border-radius:7px;padding:7px 10px;font-size:12.5px;">
        <select id="newCreditCurrency" style="background:var(--bg);border:1px solid var(--line);color:var(--text);border-radius:7px;padding:7px 10px;font-size:12.5px;">
          <option value="USD">USD</option>
          <option value="INR">INR</option>
        </select>
        <button class="btn primary small" id="addCreditBtn">+ Add credit card</button>
      </div>
    </div>
  `;

  const deltaHtml = (curr, prev)=>{
    if(prev===null) return `<div class="kpi-delta flat">no prior month in ${y}</div>`;
    const d = curr - prev.carryOut;
    return `<div class="kpi-delta ${d>=0?'up':'down'}">${d>=0?'▲':'▼'} ${fmt$(Math.abs(d))} vs ${MONTHS[mi-1]}</div>`;
  };

  const editCell = (i, field, value, extraClass)=>{
    const overridden = cfOverride(y,i,field)!==undefined;
    return `<td class="editable cf-cell ${extraClass||''} ${overridden?'overridden':''}" contenteditable="true" data-cfcell="${i}" data-cffield="${field}" title="${overridden?'Manually overridden — clear the cell to go back to the calculated value':''}">${fmt$(value,2)}</td>`;
  };

  /* ---- Cash Flow Month-by-Month Table (respects the month picker up top; toggle to see the full year) ---- */
  const tableRows = monthsToShow.map(i=>{
    const r = rows[i];
    return `
    <tr>
      <td>${MONTHS[i]}</td>
      ${editCell(i,'carryIn', r.carryIn)}
      ${editCell(i,'income', r.income)}
      ${editCell(i,'expenses', r.expenses)}
      ${editCell(i,'card', r.card)}
      ${editCell(i,'debtPaid', r.debtPaid)}
      ${editCell(i,'retirement', r.retirement)}
      ${editCell(i,'invest', r.invest)}
      ${editCell(i,'assetPaid', r.assetPaid)}
      ${editCell(i,'savingsMoved', r.savingsMoved)}
      <td style="font-weight:600; color:${r.netFlow>=0?'var(--teal-soft)':'var(--rust-soft)'}">${r.netFlow>=0?'+':''}${fmt$(r.netFlow,2)}</td>
      <td style="font-weight:700; color:var(--gold-soft)">${fmt$(r.carryOut,2)}</td>
    </tr>`;
  }).join('');

  /* ---- Reconciliation row: computed cash vs bank balances (credit cards excluded — they're debt, not cash) ---- */
  const reconcileRows = monthsToShow.map(i=>{
    const r = rows[i];
    const bankTotal = banks.reduce((a,b)=>a+bankDisplayUsdAt(b,y,i),0);
    const diff = bankTotal - r.carryOut;
    const match = Math.abs(diff) < 1;
    const hasBankData = banks.length > 0; // blank months are a real $0 now, not "no data yet"
    return `<tr>
      <td>${MONTHS[i]}</td>
      <td style="color:var(--gold-soft); font-weight:600;">${fmt$(r.carryOut,2)}</td>
      <td style="color:var(--teal-soft); font-weight:600;">${hasBankData?fmt$(bankTotal,2):'—'}</td>
      <td style="color:${match?'var(--good)':Math.abs(diff)<100?'var(--gold-soft)':'var(--danger)'}; font-weight:600;">
        ${hasBankData?(match?'✓':(diff>=0?'+':'')+fmt$(diff,2)):'—'}
      </td>
    </tr>`;
  }).join('');

  /* ---- Banks Month-by-Month Table (like Expenses) — respects the month picker ---- */
  function accountMonthRows(list){
    return list.map(b=>{
      const isCreditRow = b.type==='credit';
      const cells = monthsToShow.map(i=>{
        const val = accountDisplayValueAt(b, i); // cash: carried balance (or 0 if never touched) · credit: real carried owed balance
        const explicit = (b.m||[])[i];
        const isCarried = (explicit===null || explicit===undefined) && val!==0;
        const tip = isCarried ? 'Carried forward from an earlier month — start typing to log a charge or payment for this month' : '';
        return `<td class="editable ${!val?'zero':''} ${isCarried?'carried-cell':''}" contenteditable="true" data-bfield="m" data-bid="${b.id}" data-idx="${i}" title="${tip}">${val}</td>`;
      }).join('');
      const total = sumArr(b.m||[]);
      return `<tr data-bank-id="${b.id}">
        <td style="font-weight:600;"><span class="ledger-name-text editable-inline" contenteditable="true" data-renamebank="${b.id}" title="${(b.name||'').replace(/"/g,'&quot;')}">${escapeHtml(b.name)}</span>${b.closed ? ' <span class="debt-tag" style="font-size:10px;" title="'+(b.closedAt ? 'closed '+b.closedAt : 'closed')+'">closed</span>' : ''} ${ALLOW_ACCOUNT_DELETE ? `<span class="row-del" data-delbank="${b.id}">✕</span>` : ''}</td>
        ${cells}
        <td style="font-weight:700;">${fmtNative(total,b.currency)}</td>
        <td style="color:var(--text-dim); font-size:11px;">${b.currency||'USD'}</td>
      </tr>`;
    }).join('');
  }
  const bankMonthRows = accountMonthRows(banks);
  const creditMonthRows = accountMonthRows(creditCards);

  const viewToggleHtml = `
    <div class="view-toggle">
      ${isMonthScope ? `<button class="btn small" id="cashflowViewToggle">${showFullYear && cashflowFullYearView ? '◀ Show only '+MONTHS[mi] : 'Show full year →'}</button>` : `<span class="section-sub" style="margin:0;">Showing the full year — pick a specific month above to narrow the tables.</span>`}
    </div>
  `;

  const html = `
    <div class="section-title">Cash Flow · ${y}</div>
    <p class="section-sub">What you actually have on hand: income, minus categorized spending, minus card bill payments, minus debt payments, minus your own retirement contribution, minus your own investment contributions, minus payments toward assets, minus money you moved into a savings account — carried forward month over month. Every cell below is editable — type over anything to correct it for a specific month; clear a cell to go back to the calculated value.</p>

    <div class="kpi-grid" style="grid-template-columns:repeat(4,1fr);">
      <div class="kpi-card c-gold"><div class="kpi-label">Carried in from ${mi>0?MONTHS[mi-1]:'prior year'}</div><div class="kpi-value">${fmt$(thisRow.carryIn)}</div></div>
      <div class="kpi-card c-teal"><div class="kpi-label">${MONTHS[mi]} net flow</div><div class="kpi-value">${thisRow.netFlow>=0?'+':''}${fmt$(thisRow.netFlow)}</div></div>
      <div class="kpi-card c-rust"><div class="kpi-label">Card + debt + retirement + invest + assets + savings this month</div><div class="kpi-value">${fmt$(thisRow.card+thisRow.debtPaid+thisRow.retirement+thisRow.invest+thisRow.assetPaid+thisRow.savingsMoved)}</div></div>
      <div class="kpi-card c-gold"><div class="kpi-label">Cash on hand, end of ${MONTHS[mi]}</div><div class="kpi-value">${fmt$(thisRow.carryOut)}</div>${deltaHtml(thisRow.carryOut, prevRow)}</div>
    </div>

    <div class="card">
      <div class="card-head"><h3>Running cash balance</h3></div>
      <div class="chart-box tall"><canvas id="chartCashRunning"></canvas></div>
    </div>

    ${viewToggleHtml}

    <div class="card">
      <div class="card-head"><h3>Month by month — computed cash flow</h3></div>
      <div class="table-scroll">
        <table class="ledger">
          <thead><tr><th>Month</th><th>Carry-in</th><th>Income</th><th>Expenses</th><th>Card Paid</th><th>Debt Paid</th><th>Retirement</th><th>Invested</th><th>Assets Paid</th><th>To Savings</th><th>Net Flow</th><th>Carry-out</th></tr></thead>
          <tbody id="cfBody">${tableRows}</tbody>
        </table>
      </div>
      <div class="section-sub" style="margin-top:10px; margin-bottom:0;">
        <b>How this works:</b> <b>Carry-in</b> is what you had at the start. <b>Income</b> adds to it. <b>Expenses</b>, <b>Card Paid</b>, <b>Debt Paid</b>, <b>Retirement</b>, and <b>Invested</b> (your own contributions — employer match isn't your cash, so it's excluded) subtract. The result is <b>Net Flow</b>. <b>Carry-out</b> = Carry-in + Net Flow. That carry-out becomes next month's carry-in automatically. <b>Card Paid</b> is real payments logged as a Transfer to a credit card, plus anything in an expense group you've flagged "excluded from totals" — not the card's full owed balance, just what you've actually paid toward it.
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h3>Reconciliation — computed vs. actual bank balances</h3></div>
      <div class="table-scroll">
        <table class="ledger">
          <thead><tr><th>Month</th><th>Computed Cash</th><th>Banks Total</th><th>Difference</th></tr></thead>
          <tbody>${reconcileRows}</tbody>
        </table>
      </div>
      <div class="section-sub" style="margin-top:10px; margin-bottom:0;">
        Enter your actual bank balances below month by month. <b>✓</b> means your tracked numbers match reality. If there's a gap, you missed income, an expense, a transfer, or a debt payment. Credit cards are excluded here — they're debt, not cash.
      </div>
    </div>

    ${cashCard}
    ${creditCard}

    <div class="card">
      <div class="card-head"><h3>Advanced: bank accounts, month by month</h3><span class="section-sub" style="margin:0;">Direct editing for any month — the card above only touches the current month via "Add money." A month left blank carries the last real balance forward (the card, the reconciliation total, and this table all agree) as long as the account has at least one logged transaction — a brand-new account with nothing entered yet is a genuine $0. Type a value directly into any cell to override the carried number for that month.</span></div>
      <div class="table-scroll">
        <table class="ledger">
          <thead><tr><th>Bank / Account</th>${monthHeaderCells(monthsToShow)}<th>Year</th><th>Currency</th></tr></thead>
          <tbody id="bankBody">${bankMonthRows}
            <tr class="total-row"><td>Total across banks</td>${monthsToShow.map(i=>{
              const t = banks.reduce((a,b)=>a+bankDisplayUsdAt(b,y,i),0);
              return `<td>${fmt$(t)}</td>`;
            }).join('')}<td>${fmt$(banks.reduce((a,b)=>a+sumArr(b.m||[]),0))}</td><td></td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h3>Advanced: credit cards, month by month</h3><span class="section-sub" style="margin:0;">Values here are the balance owed at month end (0 = paid in full, and a blank month is treated as 0 — not carried forward).</span></div>
      <div class="table-scroll">
        <table class="ledger">
          <thead><tr><th>Card</th>${monthHeaderCells(monthsToShow)}<th>Year</th><th>Currency</th></tr></thead>
          <tbody id="creditBody">${creditMonthRows || `<tr><td colspan="${monthsToShow.length+3}" class="section-sub" style="text-align:center;">No credit cards yet.</td></tr>`}
          </tbody>
        </table>
      </div>
    </div>
  `;
  document.getElementById('panel-cashflow').innerHTML = html;

  /* ---- Cash flow cell handlers ---- */
  document.querySelectorAll('#cfBody [data-cfcell]').forEach(td=>{
    td.addEventListener('focus', ()=>{ td.dataset.prev = td.textContent; });
    td.addEventListener('blur', ()=>{
      if(td.textContent === td.dataset.prev) return;
      const i = Number(td.dataset.cfcell), field = td.dataset.cffield;
      const raw = td.textContent.trim().replace(/[$,]/g,'');
      if(raw===''){
        setCfOverride(y, i, field, null);
      } else {
        const v = parseFloat(raw);
        if(!isNaN(v)) setCfOverride(y, i, field, v);
        else return;
      }
      markDirty('cashflow', {tab:'cashflow', action:'edit', target:'Cash Flow '+MONTHS[i], field:field, oldVal:td.dataset.prev, newVal:raw});
      renderCashFlow();
    });
    td.addEventListener('keydown', (e)=>{ if(e.key==='Enter'){ e.preventDefault(); td.blur(); } });
  });

  /* ---- Bank / credit-card month cell handlers ---- */
  document.querySelectorAll('#bankBody [data-bfield="m"], #creditBody [data-bfield="m"]').forEach(td=>{
    td.addEventListener('focus', ()=>{ td.dataset.origRaw = td.textContent; });
    td.addEventListener('blur', ()=>{
      if(td.textContent === td.dataset.origRaw) return;
      const b = allAccounts.find(x=>x.id===td.dataset.bid);
      if(!b) return;
      const idx = Number(td.dataset.idx);
      const raw = td.textContent.trim().replace(/[$,]/g,'');
      let v = raw===''? null : parseFloat(raw);
      if(isNaN(v)) v = null;
      if(!b.m) b.m = n12();
      const before = b.m[idx];
      if(before===v) return;
      b.m[idx] = v;
      b.lastUpdatedAt = Date.now();
      td.textContent = v===null?'–':roundCents(v);
      td.classList.toggle('zero', !v);
      markDirty('cashflow', {tab:'cashflow', action:'edit', target:(b.type==='credit'?'Credit card ':'Bank ')+b.name, field:MONTHS[idx], oldVal:before===null?'empty':before, newVal:v===null?'empty':v});
      renderCashFlow();
    });
    td.addEventListener('keydown', (e)=>{ if(e.key==='Enter'){ e.preventDefault(); td.blur(); } });
  });

  /* ---- Close / reopen / show closed ---- */
  document.querySelectorAll('[data-closebank]').forEach(el=>{
    el.addEventListener('click', (e)=>{
      e.stopPropagation();
      const b = allAccounts.find(x=>x.id===el.dataset.closebank);
      if(b && closeBankAccount(b, y)) renderCashFlow();
    });
  });
  document.querySelectorAll('[data-reopenbank]').forEach(el=>{
    el.addEventListener('click', (e)=>{
      e.stopPropagation();
      const b = allAccounts.find(x=>x.id===el.dataset.reopenbank);
      if(b){ reopenBankAccount(b); renderCashFlow(); }
    });
  });
  const toggleClosedBtn = document.getElementById('toggleClosedAccounts');
  if(toggleClosedBtn) toggleClosedBtn.addEventListener('click', ()=>{ cashflowShowClosed = !cashflowShowClosed; renderCashFlow(); });

  /* ---- Delete bank / credit card ---- */
  document.querySelectorAll('[data-delbank]').forEach(el=>{
    el.addEventListener('click', (e)=>{
      e.stopPropagation(); // don't also trigger the row's "open detail modal" click handler
      const idx = allAccounts.findIndex(x=>x.id===el.dataset.delbank);
      if(idx>-1 && confirm('Remove "'+allAccounts[idx].name+'"? This deletes its whole history — balances, transactions, everything.')){
        const name = allAccounts[idx].name;
        allAccounts.splice(idx,1);
        markDirty('cashflow', {tab:'cashflow', action:'delete', target:'Bank '+name});
        renderCashFlow();
      }
    });
  });

  /* ---- Open bank/credit-card detail (Monarch-style click-through) ---- */
  document.querySelectorAll('[data-bank-open]').forEach(el=>{
    el.addEventListener('click', ()=>{
      const b = allAccounts.find(x=>x.id===el.dataset.bankOpen);
      if(b) openBankDetailModal(b, y);
    });
  });

  /* ---- Rename a bank/card directly in place — click the name, type, click
     away. stopPropagation keeps this from also triggering the row's
     "open detail modal" click handler above. ---- */
  document.querySelectorAll('[data-renamebank]').forEach(el=>{
    el.addEventListener('click', (e)=> e.stopPropagation());
    el.addEventListener('focus', ()=>{ el.dataset.origRaw = el.textContent; });
    el.addEventListener('blur', ()=>{
      const b = allAccounts.find(x=>x.id===el.dataset.renamebank);
      if(!b) return;
      const val = el.textContent.trim();
      if(!val){ el.textContent = b.name; return; } // don't allow blanking the name
      if(b.name===val) return;
      const before = b.name;
      b.name = val;
      markDirty('cashflow', {tab:'cashflow', action:'edit', target:before, field:'name', oldVal:before, newVal:val});
      renderCashFlow();
    });
    el.addEventListener('keydown', (e)=>{ if(e.key==='Enter'){ e.preventDefault(); el.blur(); } });
  });

  /* ---- Add bank ---- */
  document.getElementById('addBankBtn').addEventListener('click', ()=>{
    const inp = document.getElementById('newBankName');
    const name = inp.value.trim();
    const type = document.getElementById('newBankType').value;
    const currency = document.getElementById('newBankCurrency').value;
    if(!name){ inp.focus(); return; }
    allAccounts.push({id:uid(), name, m:n12(), currency, type, transactions:[], lastUpdatedAt:null});
    markDirty('cashflow', {tab:'cashflow', action:'add', target:'Bank '+name});
    renderCashFlow();
  });

  /* ---- Add credit card ---- */
  document.getElementById('addCreditBtn').addEventListener('click', ()=>{
    const inp = document.getElementById('newCreditName');
    const name = inp.value.trim();
    const currency = document.getElementById('newCreditCurrency').value;
    const limitRaw = document.getElementById('newCreditLimit').value.trim();
    const creditLimit = limitRaw==='' ? null : Math.abs(parseFloat(limitRaw));
    if(!name){ inp.focus(); return; }
    const newCard = {id:uid(), name, m:n12(), currency, type:'credit', creditLimit: isNaN(creditLimit)?null:creditLimit, billingCycleDay:null, paymentDueDay:null, transactions:[], lastUpdatedAt:null};
    allAccounts.push(newCard);
    markDirty('cashflow', {tab:'cashflow', action:'add', target:'Credit card '+name});
    renderCashFlow();
    // Prompt for the billing cycle right away — no need to add the card,
    // then separately go find it again just to set this.
    openBillingCycleModal(newCard, y);
  });

  /* ---- Edit an existing card's credit limit (leave blank for no preset limit, e.g. Amex Gold) ---- */
  document.querySelectorAll('[data-editlimit]').forEach(el=>{
    el.addEventListener('click', (e)=>{
      e.stopPropagation();
      const b = allAccounts.find(x=>x.id===el.dataset.editlimit);
      if(!b) return;
      const current = b.creditLimit!=null ? String(b.creditLimit) : '';
      const entered = prompt('Credit limit for '+b.name+' (in '+(b.currency||'USD')+') — leave blank if this card has no preset limit:', current);
      if(entered===null) return; // cancelled
      const trimmed = entered.trim();
      const newLimit = trimmed==='' ? null : Math.abs(parseFloat(trimmed));
      b.creditLimit = (newLimit===null || isNaN(newLimit)) ? null : newLimit;
      markDirty('cashflow', {tab:'cashflow', action:'edit', target:'Credit card '+b.name, field:'credit limit', newVal: b.creditLimit===null?'no preset limit':b.creditLimit});
      renderCashFlow();
    });
  });

  /* ---- Edit a card's billing cycle day and payment due day ---- */
  document.querySelectorAll('[data-editcycle]').forEach(el=>{
    el.addEventListener('click', (e)=>{
      e.stopPropagation();
      const b = allAccounts.find(x=>x.id===el.dataset.editcycle);
      if(!b) return;
      openBillingCycleModal(b, y);
    });
  });

  /* ---- View toggle ---- */
  const viewToggle = document.getElementById('cashflowViewToggle');
  if(viewToggle){
    viewToggle.addEventListener('click', ()=>{ cashflowFullYearView = !cashflowFullYearView; renderCashFlow(); });
  }

  /* ---- Charts ---- */
  destroyChart('cashRunning');
  charts.cashRunning = safeChart(document.getElementById('chartCashRunning'), {
    type:'line',
    data:{ labels: MONTHS, datasets:[
      {label:'Cash on hand (end of month)', data: rows.map(r=>r.carryOut), borderColor:'#C9A961', backgroundColor:'rgba(201,169,97,0.12)', fill:true, tension:.3},
      {label:'Net flow', data: rows.map(r=>r.netFlow), borderColor:'#6FA491', borderDash:[4,3], tension:.3, pointRadius:2}
    ]},
    options:{ responsive:true, maintainAspectRatio:false,
      plugins:{legend:{labels:{boxWidth:10,boxHeight:10}}},
      scales:{ y:{grid:{color:'#26332F'}, ticks:{callback:v=>'$'+v}}, x:{grid:{display:false}} } }
  });
}

/* ---------- Reverse & delete a single transaction (used by the ✕ next to each line in the bank/card detail modal) ---------- */
/* ---------- Undo everything a transaction did (balance, linked income/expense, transfer pair) ----------
   Shared by both Delete and Edit — Edit is "reverse the old one, then create the new one" under the hood,
   using this exact same math so there's only one place that can get it wrong. Does NOT remove txn from
   bank.transactions itself — callers decide when/whether to do that. */
/* BUGFIX (card still shows "owed" after a payment): monthly cells in bank.m
   are RUNNING balances (each month = everything up to that month). A
   transaction dated in month i used to change only cell i, so any LATER
   month that already held a value (e.g. an October cell created earlier for
   the cycle "Sep 28 - Oct 27") kept its old number. Credit cards read
   "owed" from the latest month with a value, so that stale later cell kept
   showing the debt you just paid. Every add / edit / delete now ripples the
   same delta into every later month that already has a value. Blank months
   are left blank (they carry forward on their own). */
function shiftLaterMonths(bank, monthIdx, delta){
  if(!bank || !Array.isArray(bank.m) || !delta) return;
  for(let j=monthIdx+1; j<12; j++){
    if(bank.m[j]!==null && bank.m[j]!==undefined) bank.m[j] = roundCents(num(bank.m[j]) + delta);
  }
}
function reverseTransactionEffects(bank, y, txn){
  const idx = txn.monthIdx;

  // 1. Reverse this account's balance for that month.
  if(bank.m && bank.m[idx]!=null){
    bank.m[idx] = roundCents(num(bank.m[idx]) - num(txn.amount));
  }
  shiftLaterMonths(bank, idx, -num(txn.amount));

  // 2. Reverse the linked income / expense effect, if any.
  if(txn.category==='income' && txn.refId){
    const src = (yearData(y).income||[]).find(s=>s.id===txn.refId);
    if(src && src.m){
      const term = txn.refDelta!=null ? txn.refDelta : txn.amount; // fallback for older saved transactions
      src.m[idx] = roundCents(num(src.m[idx]) - term);
      if(src.raw) src.raw[idx] = stripAdditiveTerm(src.raw[idx], term);
    }
  }
  if(txn.category==='expense' && txn.refId){
    const found = findExpenseCategoryById(y, txn.refId);
    if(found && found.cat.m){
      // Original effect: withdraw (amount<0) added abs(amount) as spend; deposit (amount>0) subtracted it.
      const term = txn.refDelta!=null ? txn.refDelta : (txn.amount<0 ? Math.abs(txn.amount) : -Math.abs(txn.amount));
      found.cat.m[idx] = roundCents(num(found.cat.m[idx]) - term);
      if(found.cat.raw) found.cat.raw[idx] = stripAdditiveTerm(found.cat.raw[idx], term);
    }
  }
  if(txn.category==='debt' && txn.refId){
    const debt = (yearData(y).debts||[]).find(d=>d.id===txn.refId);
    if(debt && debt.m){
      const term = txn.refDelta!=null ? txn.refDelta : (txn.amount<0 ? Math.abs(txn.amount) : -Math.abs(txn.amount));
      debt.m[idx] = roundCents(num(debt.m[idx]) - term);
    }
  }
  if(txn.category==='asset' && txn.refId){
    const asset = (yearData(y).assets||[]).find(a=>a.id===txn.refId);
    if(asset && asset.pm){
      const term = txn.refDelta!=null ? txn.refDelta : (txn.amount<0 ? Math.abs(txn.amount) : -Math.abs(txn.amount));
      asset.pm[idx] = roundCents(num(asset.pm[idx]) - term);
    }
  }
  if(txn.category==='savings' && txn.refId){
    const sav = (yearData(y).savingsAccounts||[]).find(s=>s.id===txn.refId);
    if(sav && sav.m){
      const term = txn.refDelta!=null ? txn.refDelta : -num(txn.amount);
      const before = savingsCarryValueAt(sav, idx);
      sav.m[idx] = roundCents(before - term);
      shiftLaterSavings(sav, idx, -term);
      // if that month is now just the carried-forward balance again, leave it blank so later edits to earlier months still flow through
      let carried = 0; for(let k=idx-1; k>=0; k--){ if(num(sav.m[k])>0){ carried = num(sav.m[k]); break; } }
      if(!carried && sav.carryFromPrior) carried = num(sav.openingBalance);
      if(Math.abs(num(sav.m[idx]) - carried) < 0.005) sav.m[idx] = null;
    }
  }
  if(txn.category==='investment' && txn.refId){
    const invest = (yearData(y).investments||[]).find(inv=>inv.id===txn.refId);
    if(invest && invest.m){
      const term = txn.refDelta!=null ? txn.refDelta : txn.amount;
      invest.m[idx] = roundCents(num(invest.m[idx]) - term);
      invest.invested = roundCents(num(invest.invested) - term);
      if(invest.investedRaw) invest.investedRaw = stripAdditiveTerm(invest.investedRaw, term);
    }
  }

  // 3. Reverse the paired leg of a transfer, and delete that mirrored transaction too.
  //    Uses the MIRRORED transaction's own stored amount (already in the other
  //    account's currency) rather than re-deriving it from this transaction's
  //    amount, which is in THIS account's currency and may not match.
  if(txn.category==='transfer' && txn.transferPairBankId){
    const otherBank = (yearData(y).banks||[]).find(b=>b.id===txn.transferPairBankId);
    if(otherBank){
      const mirrored = (otherBank.transactions||[]).find(t=>t.id===txn.transferPairTxnId);
      const otherDelta = mirrored ? num(mirrored.amount) : -num(txn.amount); // fallback for older same-currency-only transactions
      if(otherBank.m && otherBank.m[idx]!=null){
        otherBank.m[idx] = roundCents(num(otherBank.m[idx]) - otherDelta);
      }
      shiftLaterMonths(otherBank, idx, -otherDelta);
      otherBank.transactions = (otherBank.transactions||[]).filter(t=>t.id!==txn.transferPairTxnId);
    }
  }
}

function deleteBankTransaction(bank, y, txn){
  const warnExtra = txn.category==='income' ? ' and that income entry'
    : txn.category==='expense' ? ' and that expense category'
    : txn.category==='debt' ? ' and that debt\u2019s cleared amount'
    : txn.category==='investment' ? ' and that investment\u2019s contribution total'
    : txn.category==='savings' ? ' and that savings account\u2019s balance'
    : txn.category==='asset' ? ' and that asset\u2019s paid amount'
    : txn.category==='transfer' ? ' and the other account it moved to/from'
    : '';
  if(!confirm('Delete this transaction? This will undo its effect on the balance'+warnExtra+'.')) return;

  const idx = txn.monthIdx;
  reverseTransactionEffects(bank, y, txn);
  bank.transactions = (bank.transactions||[]).filter(t=>t.id!==txn.id);

  markDirty('cashflow', {tab:'cashflow', action:'delete', target:'Transaction — '+bank.name, field:MONTHS[idx], oldVal:(txn.amount>=0?'+':'')+txn.amount.toFixed(2)});
  renderCashFlow();
  openBankDetailModal(bank, y, idx); // reopen refreshed, staying on the same month
}

/* ---------- Bank / credit-card detail modal (Monarch-style click-through) ---------- */
/* ---------- Billing Cycle modal ----------
   Replaces the old prompt()-based editing with a real modal: two day-of-month
   inputs with a LIVE preview underneath showing the actual calculated dates
   (e.g. "Jul 28 – Aug 27") as you type, instead of just echoing the number
   back. `onDone` lets a caller (like "+ Add credit card") re-open whatever
   should come after saving. */
function openBillingCycleModal(bank, y, onDone){
  const old = document.getElementById('billingCycleOverlay');
  if(old) old.remove();

  const overlay = document.createElement('div');
  overlay.id = 'billingCycleOverlay';
  overlay.className = 'modal-overlay';

  overlay.innerHTML = `
    <div class="modal-card" style="width:400px;">
      <h3>💳 ${escapeHtml(bank.name)}</h3>
      <p class="modal-sub">Billing cycle & payment due date</p>
      <div class="modal-field">
        <label>Billing cycle closes on <span class="hint">day of month</span></label>
        <input type="number" id="bcDay" min="1" max="31" placeholder="e.g. 27" value="${bank.billingCycleDay||''}">
      </div>
      <div class="modal-field">
        <label>Payment due on <span class="hint">day of month</span></label>
        <input type="number" id="bcDue" min="1" max="31" placeholder="e.g. 5" value="${bank.paymentDueDay||''}">
      </div>
      <div class="modal-preview" id="bcPreview" style="flex-direction:column; align-items:flex-start; gap:4px;"></div>
      <div class="modal-actions" style="margin-top:14px;">
        <button class="btn" id="bcCancelBtn">Cancel</button>
        <button class="btn primary" id="bcSaveBtn">Save</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const dayInp = overlay.querySelector('#bcDay');
  const dueInp = overlay.querySelector('#bcDue');
  const preview = overlay.querySelector('#bcPreview');

  function clampedDayOrNull(inp){
    const raw = inp.value.trim();
    if(raw==='') return null;
    const n = Math.round(Math.abs(parseFloat(raw)));
    return (isNaN(n) || n<1 || n>31) ? null : n;
  }

  function updatePreview(){
    const day = clampedDayOrNull(dayInp), due = clampedDayOrNull(dueInp);
    if(!day && !due){
      preview.innerHTML = `<span class="label" style="color:var(--text-dim);">Set at least one to see the calculated dates.</span>`;
      return;
    }
    const lines = [];
    let anchorEnd = new Date();
    if(day){
      const range = currentBillingCycleRange(day, new Date());
      anchorEnd = range.end;
      lines.push(`<span class="label">Current cycle</span><span class="value" style="font-size:15px;">${fmtShortDate(range.start)} – ${fmtShortDate(range.end)}</span>`);
    }
    if(due){
      const dueDate = nextDueDateOnOrAfter(due, anchorEnd);
      lines.push(`<span class="label" style="margin-top:${day?'8px':'0'};">Next payment due</span><span class="value" style="font-size:15px;">${fmtShortDate(dueDate)}</span>`);
    }
    preview.innerHTML = lines.join('');
  }
  updatePreview();
  dayInp.addEventListener('input', updatePreview);
  dueInp.addEventListener('input', updatePreview);

  function close(){ overlay.remove(); document.removeEventListener('keydown', onKey); }
  function onKey(e){ if(e.key==='Escape') close(); }
  document.addEventListener('keydown', onKey);
  overlay.addEventListener('click', (e)=>{ if(e.target===overlay) close(); });
  overlay.querySelector('#bcCancelBtn').addEventListener('click', close);
  overlay.querySelector('#bcSaveBtn').addEventListener('click', ()=>{
    bank.billingCycleDay = clampedDayOrNull(dayInp);
    bank.paymentDueDay = clampedDayOrNull(dueInp);
    markDirty('cashflow', {tab:'cashflow', action:'edit', target:'Credit card '+bank.name, field:'billing cycle', newVal: `bills ${bank.billingCycleDay||'—'}, due ${bank.paymentDueDay||'—'}`});
    close();
    renderCashFlow();
    if(onDone) onDone();
  });
}

/* Every transaction of the month, newest first. BUGFIX: this list used to be cut to the newest 10, so an entry dated
   earlier in the month (e.g. Oct 1 behind ten later ones) was saved and counted in the balance but silently
   missing here -- together with its edit and delete buttons. The box scrolls, so there is no reason to cap it. */
function bankMonthTransactions(bank, monthIdx){
  return [...((bank && bank.transactions) || [])]
    .filter(t => t && (t.monthIdx===undefined || t.monthIdx===monthIdx))
    .sort((a,b)=> (b.date||'').localeCompare(a.date||''));
}

/* ---------- What each transaction in the detail window shows ----------
   Every saved transaction remembers WHERE it went (refType + refId: the income source, expense category, debt or
   investment) -- but the list only showed an icon and your typed note, so you had to open the edit dialog to see the
   category. These resolve the names from those ids when the window is drawn, so they are always the current names. */
const TXN_GONE = '(no longer exists)';
function txnTargetInfo(bank, y, t){
  const yd = (yearData(y)) || {};
  const byId = (list, id) => (list || []).find(x => x && x.id === id);
  const miss = id => id ? TXN_GONE : '';
  switch(t && t.category){
    case 'income': { const s = t.refId ? byId(yd.income, t.refId) : null; return { icon:'💰', label:'Income', target: s ? s.name : miss(t.refId) }; }
    case 'expense': { const f = t.refId ? findExpenseCategoryById(y, t.refId) : null; return { icon:'🧾', label:'Expense', target: f ? (f.group.name + ' › ' + f.cat.name) : miss(t.refId) }; }
    case 'debt': { const d = t.refId ? byId(yd.debts, t.refId) : null; return { icon:'🏦', label:'Debt payment', target: d ? d.name : miss(t.refId) }; }
    case 'asset': { const a = t.refId ? byId(yd.assets, t.refId) : null; return { icon:'🏡', label:'Asset payment', target: a ? a.name : miss(t.refId) }; }
    case 'investment': { const i = t.refId ? byId(yd.investments, t.refId) : null; return { icon:'📈', label:'Investment', target: i ? i.name : miss(t.refId) }; }
    case 'savings': { const s = t.refId ? byId(yd.savingsAccounts, t.refId) : null; return { icon:'🐖', label:num(t.amount) >= 0 ? 'From savings' : 'To savings', target: s ? s.name : miss(t.refId) }; }
    case 'transfer': {
      const other = t.transferPairBankId ? byId(yd.banks, t.transferPairBankId) : null; const dir = num(t.amount) >= 0 ? 'from' : 'to';
      return { icon:'🔁', label:'Transfer', target: other ? (dir + ' ' + other.name) : (t.transferPairBankId ? dir + ' ' + TXN_GONE : '') };
    }
    default: return { icon:'📝', label:'Other', target:'' };
  }
}
/* the note YOU typed (a transfer's automatic "Transfer from X" text is shown as the target instead, not twice) */
function txnExtraNote(t){
  if(!t) return '';
  if(t.category === 'transfer'){
    const u = t.userNote !== undefined ? t.userNote : String(t.note || '').replace(/(^|\s·\s)Transfer (from|to) .*$/, '');
    return String(u || '').trim();
  }
  return String(t.note || '').trim();
}
function bankTxnRowHtml(bank, y, t){
  const info = txnTargetInfo(bank, y, t), extra = txnExtraNote(t);
  const color = num(t.amount) >= 0 ? 'var(--good)' : 'var(--danger)';
  const gone = info.target === TXN_GONE || /\(no longer exists\)$/.test(info.target);
  return `<div class="bank-txn-row" style="align-items:flex-start;">
      <div class="bank-txn-main" style="flex:1; min-width:0;">
        <div style="display:flex; gap:10px; align-items:baseline; flex-wrap:wrap;">
          <span style="font-size:13px; font-weight:600; color:var(--text);">${info.icon} ${info.label}</span>
          ${info.target ? `<span style="font-size:13px; color:${gone ? 'var(--text-faint)' : 'var(--teal-soft)'};">${escapeHtml(info.target)}</span>` : ''}
        </div>
        ${extra ? `<div style="font-size:12px; color:var(--text-dim); margin-top:3px; overflow-wrap:anywhere;">${escapeHtml(extra)}</div>` : ''}
      </div>
      <div style="display:flex; align-items:center; gap:8px; white-space:nowrap;">
        <div class="bank-txn-amt" style="color:${color};">${num(t.amount)>=0?'+':''}${fmtNative(t.amount,bank.currency)}</div>
        <span class="row-del" data-edittxn="${t.id}" title="edit this transaction">✎</span>
        <span class="row-del" data-deltxn="${t.id}" title="delete this transaction">✕</span>
      </div>
    </div>`;
}
/* ---------- Group a month's transactions under ONE heading per day ----------
   The date used to be repeated on every row. Now each distinct date is shown once as a header (with that day's
   net total), and every transaction from that day sits underneath it. Input order is kept (newest day first). */
const _DOW = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
function txnDayHeading(dateStr){
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr || ''));
  if(!m) return 'No date';
  const yy = +m[1], mm = +m[2], dd = +m[3];
  const dt = new Date(Date.UTC(yy, mm-1, dd)); // UTC on purpose: a plain date must never shift a day with the timezone
  if(isNaN(dt.getTime())) return String(dateStr);
  return `${_DOW[dt.getUTCDay()]}, ${dd} ${MONTHS[mm-1] || ''} ${yy}`;
}
function groupTxnsByDate(txns){
  const groups = [], index = new Map();
  (txns || []).forEach(t => {
    const key = (t && t.date) ? String(t.date).slice(0,10) : '';
    if(!index.has(key)){ const g = { date:key, items:[] }; index.set(key, g); groups.push(g); }
    index.get(key).items.push(t);
  });
  return groups;
}
function bankTxnGroupedHtml(bank, y, txns){
  return groupTxnsByDate(txns).map(g => {
    const net = roundCents(g.items.reduce((a,t)=> a + num(t.amount), 0));
    const netColor = net > 0 ? 'var(--good)' : net < 0 ? 'var(--danger)' : 'var(--text-dim)';
    const count = g.items.length;
    return `<div class="bank-txn-day">
      <div class="bank-txn-day-head">
        <span class="bank-txn-day-title">${escapeHtml(txnDayHeading(g.date))}</span>
        <span class="bank-txn-day-meta">${count} transaction${count===1?'':'s'} · <b style="color:${netColor};">${net>0?'+':''}${fmtNative(net,bank.currency)}</b></span>
      </div>
      ${g.items.map(t => bankTxnRowHtml(bank, y, t)).join('')}
    </div>`;
  }).join('');
}
function bankTxnTotals(txns){
  let inSum = 0, outSum = 0;
  (txns || []).forEach(t => { const a = num(t && t.amount); if(a >= 0) inSum += a; else outSum += a; });
  return { count: (txns || []).length, inSum: roundCents(inSum), outSum: roundCents(outSum) };
}

/* Close an account WITHOUT deleting anything. Returns true if it was closed. */
function closeBankAccount(bank, y){
  const now = new Date();
  const idx = now.getFullYear() === Number(y) ? now.getMonth() : 11;
  const isCredit = bank.type === 'credit';
  const bal = num(accountDisplayValueAt(bank, idx));
  if(isCredit && -bal > 0.005){
    showToast(`${bank.name} still owes ${fmtNative(-bal, bank.currency)}. Log the payment that clears it first, then close it.`);
    return false;
  }
  const warn = (!isCredit && Math.abs(bal) > 0.005)
    ? `\n\n${bank.name} still shows ${fmtNative(bal, bank.currency)}. Closed accounts stop counting toward your totals from ${MONTHS[now.getMonth()]} onward — transfer the money to another account first if it should stay counted.` : '';
  if(!confirm(`Close "${bank.name}"?\n\nNothing is deleted: all its history and transactions stay, and earlier months look exactly the same. It is hidden from lists and dropdowns from now on, and you can reopen it any time.${warn}`)) return false;
  bank.closed = true;
  bank.closedAt = toLocalISODate(now);
  markDirty('cashflow', {tab:'cashflow', action:'edit', target:'Bank '+bank.name, field:'status', oldVal:'open', newVal:'closed'});
  showToast(`${bank.name} closed — history kept. Reopen it any time from "Show closed accounts".`);
  return true;
}
function reopenBankAccount(bank){
  bank.closed = false;
  delete bank.closedAt;
  markDirty('cashflow', {tab:'cashflow', action:'edit', target:'Bank '+bank.name, field:'status', oldVal:'closed', newVal:'open'});
  showToast(`${bank.name} reopened`);
}

function openBankDetailModal(bank, y, monthIdxArg){
  const old = document.getElementById('bankDetailOverlay');
  if(old) old.remove();

  const overlay = document.createElement('div');
  overlay.id = 'bankDetailOverlay';
  overlay.className = 'modal-overlay';

  const isCredit = bank.type==='credit';
  // BUGFIX: opening a card straight from the summary row (no explicit month
  // picked yet) used to always land on currentSnapshotMonth() — today's
  // real month — even when the row above it was already showing a later
  // month's balance via creditSnapshotMonth(). That mismatch is exactly
  // how "$178.28 owed" on the dashboard and "$1,178.28 owed" one click
  // away, for the same card, could both be true at once. Land on the same
  // month the row itself is showing.
  const monthIdx = monthIdxArg!=null ? monthIdxArg
    : (state.month==='ALL' ? (isCredit ? creditSnapshotMonth(bank,y) : currentSnapshotMonth(y)) : Number(state.month));
  const bal = accountDisplayValueAt(bank, monthIdx); // native currency, carried forward
  const prevBal = monthIdx>0 ? accountDisplayValueAt(bank, monthIdx-1) : null;
  const delta = prevBal===null ? null : bal - prevBal;
  const txns = bankMonthTransactions(bank, monthIdx);

  const txnRows = bankTxnGroupedHtml(bank, y, txns);
  const totals = bankTxnTotals(txns);

  overlay.innerHTML = `
    <div class="modal-card" style="width:660px; max-width:96vw;">
      <h3>${isCredit?'💳':'🏦'} ${escapeHtml(bank.name)}</h3>
      <p class="modal-sub">${isCredit?'Credit Card':(BANK_TYPE_LABELS[bank.type]||'Checking')} · ${bank.currency||'USD'}</p>
      ${bank.closed ? `<div class="notice" style="margin-bottom:12px;">🔒 Closed${bank.closedAt?' on '+escapeHtml(bank.closedAt):''} — all history is kept. Reopen it to add new transactions or to use it in dropdowns again.</div>` : ''}
      <div class="modal-field" style="margin-bottom:10px;">
        <label>Month</label>
        <select id="bankDetailMonth" style="width:100%; background:var(--bg); border:1px solid var(--line); color:var(--text); border-radius:8px; padding:9px 12px; font-family:var(--font-mono); font-size:13.5px;">
          ${MONTHS.map((m,i)=>`<option value="${i}" ${i===monthIdx?'selected':''}>${m} ${y}</option>`).join('')}
        </select>
      </div>
      <div class="modal-preview">
        <span class="label">${isCredit?'Owed':'Balance'} (${MONTHS[monthIdx]})</span>
        <span class="value">${isCredit ? fmtNative(Math.max(0,-bal),bank.currency) : fmtNative(bal,bank.currency)}</span>
      </div>
      ${!isCredit ? '' : (bank.creditLimit!=null && bank.creditLimit>0
          ? `<div class="section-sub" style="margin:-8px 0 10px;">${fmtNative(Math.max(0,bank.creditLimit-Math.max(0,-bal)),bank.currency)} available of ${fmtNative(bank.creditLimit,bank.currency)} limit <span class="row-del" data-editlimit="${bank.id}" style="margin-left:4px;">✎ edit limit</span></div>`
          : `<div class="section-sub" style="margin:-8px 0 10px;">No preset limit <span class="row-del" data-editlimit="${bank.id}" style="margin-left:4px;">✎ set a limit</span></div>`)}
      ${!isCredit ? '' : `<div class="section-sub" style="margin:-4px 0 10px;">${billingCycleLabel(bank) || 'Billing cycle not set'} <span class="row-del" data-editcycle="${bank.id}" style="margin-left:4px;">✎ edit</span></div>`}
      ${(() => {
        if(!isCredit) return '';
        const split = creditCycleSplit(bank, y);
        const text = creditDueSubline(split, bank.currency);
        return text ? `<div class="section-sub" style="margin:-4px 0 10px;">${text}</div>` : '';
      })()}
      ${delta===null ? '' : `<div class="section-sub" style="margin:4px 0 14px;">${delta>=0?'↑':'↓'} ${fmtNative(Math.abs(delta),bank.currency)} vs ${MONTHS[monthIdx-1]}</div>`}
      ${txns.length ? `<div class="section-sub" style="margin:0 0 6px;">${totals.count} transaction${totals.count===1?'':'s'} in ${MONTHS[monthIdx]} ${y} · money in <b style="color:var(--good)">+${fmtNative(totals.inSum,bank.currency)}</b> · money out <b style="color:var(--danger)">${fmtNative(totals.outSum,bank.currency)}</b> — scroll for all</div>` : ''}
      <div style="max-height:min(52vh, 460px); overflow-y:auto; margin-bottom:18px;">
        ${txnRows || `<div class="section-sub" style="text-align:center; padding:14px 0;">No transactions logged for ${MONTHS[monthIdx]} — anything you add here will show up in this list, each with an ✕ to remove it.</div>`}
      </div>
      <div class="modal-actions" style="justify-content:space-between;">
        <button class="btn" id="bankDetailCloseBtn">Close</button>
        <span style="display:flex; gap:8px;">
          ${bank.closed
            ? `<button class="btn" id="bankDetailReopenBtn">↺ Reopen account</button>`
            : `<button class="btn" id="bankDetailCloseAcctBtn" title="Keeps all history; hides it from lists and dropdowns">🔒 Close account</button><button class="btn primary" id="bankDetailAddMoneyBtn">+ Add money</button>`}
        </span>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  overlay.querySelector('#bankDetailMonth').addEventListener('change', (e)=>{
    openBankDetailModal(bank, y, Number(e.target.value));
  });

  function close(){ overlay.remove(); document.removeEventListener('keydown', onKey); }
  function onKey(e){ if(e.key==='Escape') close(); }
  document.addEventListener('keydown', onKey);
  overlay.addEventListener('click', (e)=>{ if(e.target===overlay) close(); });
  overlay.querySelector('#bankDetailCloseBtn').addEventListener('click', close);
  const addMoneyBtn = overlay.querySelector('#bankDetailAddMoneyBtn');
  if(addMoneyBtn) addMoneyBtn.addEventListener('click', ()=>{
    close();
    openAddMoneyModal(bank, y, monthIdx);
  });
  const closeAcctBtn = overlay.querySelector('#bankDetailCloseAcctBtn');
  if(closeAcctBtn) closeAcctBtn.addEventListener('click', ()=>{
    if(closeBankAccount(bank, y)){ close(); renderCashFlow(); }
  });
  const reopenBtn = overlay.querySelector('#bankDetailReopenBtn');
  if(reopenBtn) reopenBtn.addEventListener('click', ()=>{
    reopenBankAccount(bank); close(); renderCashFlow();
  });
  overlay.querySelectorAll('[data-deltxn]').forEach(el=>{
    el.addEventListener('click', (e)=>{
      e.stopPropagation();
      const txn = (bank.transactions||[]).find(t=>t.id===el.dataset.deltxn);
      if(txn) deleteBankTransaction(bank, y, txn);
    });
  });
  overlay.querySelectorAll('[data-edittxn]').forEach(el=>{
    el.addEventListener('click', (e)=>{
      e.stopPropagation();
      const txn = (bank.transactions||[]).find(t=>t.id===el.dataset.edittxn);
      if(txn){ close(); openAddMoneyModal(bank, y, txn.monthIdx, txn); }
    });
  });
  const editLimitLink = overlay.querySelector('[data-editlimit]');
  if(editLimitLink){
    editLimitLink.addEventListener('click', (e)=>{
      e.stopPropagation();
      const current = bank.creditLimit!=null ? String(bank.creditLimit) : '';
      const entered = prompt('Credit limit for '+bank.name+' (in '+(bank.currency||'USD')+') — leave blank if this card has no preset limit:', current);
      if(entered===null) return;
      const trimmed = entered.trim();
      const newLimit = trimmed==='' ? null : Math.abs(parseFloat(trimmed));
      bank.creditLimit = (newLimit===null || isNaN(newLimit)) ? null : newLimit;
      markDirty('cashflow', {tab:'cashflow', action:'edit', target:'Credit card '+bank.name, field:'credit limit', newVal: bank.creditLimit===null?'no preset limit':bank.creditLimit});
      renderCashFlow();
      openBankDetailModal(bank, y, monthIdx);
    });
  }
  const editCycleLink = overlay.querySelector('[data-editcycle]');
  if(editCycleLink){
    editCycleLink.addEventListener('click', (e)=>{
      e.stopPropagation();
      close();
      openBillingCycleModal(bank, y, ()=> openBankDetailModal(bank, y, monthIdx));
    });
  }
}

/* ---------- Add Money modal ----------
   Everything additive (income/expense/deposit/withdraw) is ADDED to whatever's
   already there for that month, never replacing it — and any stale "raw
   breakdown" on the affected income/expense cell is cleared so its hover
   tooltip and edit view immediately reflect the new total, not the old one.
   ========================================================================= */
/* ---------- Add Money modal ----------
   Everything additive (income/expense/deposit/withdraw) is ADDED to whatever's
   already there for that month, never replacing it. Income/expense hover
   tooltips get an extended breakdown chain (e.g. "1000+200+1000") rather than
   being wiped, and the exact delta applied is stored on the transaction so
   deleting it later unwinds precisely — chain and all.
   ========================================================================= */
function openAddMoneyModal(bank, y, monthIdxArg, editingTxn){
  const old = document.getElementById('addMoneyOverlay');
  if(old) old.remove();

  const isEdit = !!editingTxn;
  const isCredit = bank.type==='credit';
  const incomeSources = yearData(y).income || [];
  const expenseGroups = yearData(y).expenseGroups || [];
  const debts = yearData(y).debts || [];
  const investments = yearData(y).investments || [];
  const assetsList = yearData(y).assets || [];
  const savingsList = yearData(y).savingsAccounts || [];
  const otherAccounts = selectableBanks((yearData(y).banks||[]), isEdit ? editingTxn.transferPairBankId : null).filter(b=>b.id!==bank.id);
  const hasCreditDestination = otherAccounts.some(b=>b.type==='credit');
  const today = new Date();
  // Default the date into whichever month was open in the detail modal — same
  // day-of-month as today when that's valid for the target month, else the 1st.
  // When editing, always start from the transaction's own date instead.
  let defaultDate = today;
  if(monthIdxArg!=null && monthIdxArg!==today.getMonth()){
    const day = Math.min(today.getDate(), new Date(y, monthIdxArg+1, 0).getDate());
    defaultDate = new Date(y, monthIdxArg, day);
  }
  const todayISO = isEdit ? editingTxn.date : toLocalISODate(defaultDate);

  const prefillCategory = isEdit ? editingTxn.category : (isCredit ? 'expense' : 'income');
  const prefillAmount = isEdit ? Math.abs(editingTxn.amount) : '';
  const prefillDirection = isEdit ? (editingTxn.amount<0 ? 'withdraw' : 'deposit') : (isCredit ? 'withdraw' : 'deposit');
  const prefillNote = isEdit ? (editingTxn.userNote != null ? editingTxn.userNote : editingTxn.note) : '';
  const prefillExpenseFound = (isEdit && editingTxn.category==='expense' && editingTxn.refId) ? findExpenseCategoryById(y, editingTxn.refId) : null;
  const prefillExpenseGroupId = prefillExpenseFound ? prefillExpenseFound.group.id : null;

  const transferLabel = isCredit
    ? '🔁 Pay bill (transfer from a bank)'
    : hasCreditDestination
      ? '🔁 Transfer between accounts (or pay a credit card bill)'
      : '🔁 Transfer between my own accounts';
  const expenseLabel = isCredit ? '🧾 Log a charge (raises what\u2019s owed)' : '🧾 Expense (adds to a spending category too)';
  const otherLabel = isCredit ? '📝 Set / correct the balance owed' : '📝 Other / balance correction';

  const overlay = document.createElement('div');
  overlay.id = 'addMoneyOverlay';
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal-card" style="width:420px;">
      <h3>${isEdit ? '✎ Edit transaction' : '+ Add money'} — ${escapeHtml(bank.name)}</h3>
      <p class="modal-sub">${isEdit ? 'Saving re-applies this from scratch: the old effect on the balance and any linked income/expense/transfer is undone first, then these values are applied fresh.' : "Adds to this account's balance for the month you pick — on top of anything already there, never replacing it. Tag it Income/Expense and the linked source or category updates too."}</p>
      <div class="modal-field">
        <label>Amount (${bank.currency||'USD'})</label>
        <input type="number" id="amAmount" min="0" step="any" placeholder="0.00" value="${prefillAmount}">
      </div>
      <div class="modal-field">
        <label>Category</label>
        <select id="amCategory" style="width:100%; background:var(--bg); border:1px solid var(--line); color:var(--text); border-radius:8px; padding:9px 12px; font-family:var(--font-mono); font-size:13.5px;">
          <option value="income" ${prefillCategory==='income'?'selected':''}>💰 Income (adds to your Income tab too)</option>
          <option value="expense" ${prefillCategory==='expense'?'selected':''}>${expenseLabel}</option>
          <option value="debt" ${prefillCategory==='debt'?'selected':''}>🏦 Debt payment (also clears it on the Debt tab)</option>
          <option value="investment" ${prefillCategory==='investment'?'selected':''}>📈 Investment contribution (adds to that holding too)</option>
          ${isCredit ? '' : `<option value="savings" ${prefillCategory==='savings'?'selected':''}>🐖 Savings account (move money into / out of one on the Savings tab)</option>`}
          <option value="asset" ${prefillCategory==='asset'?'selected':''}>🏡 Asset payment (house, car… — adds to what you've paid on that asset)</option>
          <option value="transfer" ${prefillCategory==='transfer'?'selected':''}>${transferLabel}</option>
          <option value="other" ${prefillCategory==='other'?'selected':''}>${otherLabel}</option>
        </select>
      </div>
      <div class="modal-field" id="amIncomeSrcWrap">
        <label>Which income source? <span class="hint">uses the month from the date above</span></label>
        <select id="amIncomeSrc" style="width:100%; background:var(--bg); border:1px solid var(--line); color:var(--text); border-radius:8px; padding:9px 12px; font-family:var(--font-mono); font-size:13.5px;">
          ${incomeSources.map(s=>`<option value="${s.id}" ${isEdit && editingTxn.category==='income' && editingTxn.refId===s.id?'selected':''}>${escapeHtml(s.name)}</option>`).join('')}
          <option value="__new__">+ New income source…</option>
        </select>
      </div>
      <div class="modal-field" id="amNewIncomeNameWrap" style="display:none;">
        <label>New income source name</label>
        <input type="text" id="amNewIncomeName" placeholder="e.g. Paycheck, Freelance, Side gig…">
      </div>
      <div class="modal-field" id="amDebtWrap">
        <label>Which debt? <span class="hint">uses the month from the date above</span></label>
        <select id="amDebt" style="width:100%; background:var(--bg); border:1px solid var(--line); color:var(--text); border-radius:8px; padding:9px 12px; font-family:var(--font-mono); font-size:13.5px;">
          ${debts.map(d=>`<option value="${d.id}" ${isEdit && editingTxn.category==='debt' && editingTxn.refId===d.id?'selected':''}>${escapeHtml(d.name)}</option>`).join('')}
          <option value="__new__">+ New debt…</option>
        </select>
      </div>
      <div class="modal-field" id="amNewDebtNameWrap" style="display:none;">
        <label>New debt name</label>
        <input type="text" id="amNewDebtName" placeholder="e.g. Car loan, Student loan…">
      </div>
      <div class="modal-field" id="amInvestWrap">
        <label>Which investment? <span class="hint">uses the month from the date above</span></label>
        <select id="amInvest" style="width:100%; background:var(--bg); border:1px solid var(--line); color:var(--text); border-radius:8px; padding:9px 12px; font-family:var(--font-mono); font-size:13.5px;">
          ${investments.map(inv=>`<option value="${inv.id}" ${isEdit && editingTxn.category==='investment' && editingTxn.refId===inv.id?'selected':''}>${escapeHtml(inv.name)}</option>`).join('')}
          <option value="__new__">+ New investment…</option>
        </select>
      </div>
      <div class="modal-field" id="amNewInvestNameWrap" style="display:none;">
        <label>New investment name</label>
        <input type="text" id="amNewInvestName" placeholder="e.g. Zerodha, Vanguard, Real Estate…">
      </div>
      <div class="modal-field" id="amSavingsWrap">
        <label>Which savings account? <span class="hint">uses the month from the date above</span></label>
        <select id="amSavings" style="width:100%; background:var(--bg); border:1px solid var(--line); color:var(--text); border-radius:8px; padding:9px 12px; font-family:var(--font-mono); font-size:13.5px;">
          ${savingsList.map(s=>`<option value="${s.id}" ${isEdit && editingTxn.category==='savings' && editingTxn.refId===s.id?'selected':''}>${escapeHtml(s.name)}</option>`).join('')}
          <option value="__new__">+ New savings account…</option>
        </select>
      </div>
      <div class="modal-field" id="amNewSavingsNameWrap" style="display:none;">
        <label>New savings account name</label>
        <input type="text" id="amNewSavingsName" placeholder="e.g. Emergency fund, HYSA…">
      </div>
      <div class="modal-field" id="amAssetWrap">
        <label>Which asset? <span class="hint">uses the month from the date above</span></label>
        <select id="amAsset" style="width:100%; background:var(--bg); border:1px solid var(--line); color:var(--text); border-radius:8px; padding:9px 12px; font-family:var(--font-mono); font-size:13.5px;">
          ${assetsList.map(a=>`<option value="${a.id}" ${isEdit && editingTxn.category==='asset' && editingTxn.refId===a.id?'selected':''}>${escapeHtml(a.name)}${a.category?' · '+escapeHtml(a.category):''}</option>`).join('')}
          <option value="__new__">+ New asset…</option>
        </select>
      </div>
      <div class="modal-field" id="amNewAssetNameWrap" style="display:none;">
        <label>New asset name</label>
        <input type="text" id="amNewAssetName" placeholder="e.g. Flat in Pune, Plot, Car…">
      </div>
      <div class="modal-field" id="amExpenseGroupWrap">
        <label>Which group?</label>
        <select id="amExpenseGroup" style="width:100%; background:var(--bg); border:1px solid var(--line); color:var(--text); border-radius:8px; padding:9px 12px; font-family:var(--font-mono); font-size:13.5px;">
          ${expenseGroups.map(g=>`<option value="${g.id}" ${prefillExpenseGroupId===g.id?'selected':''}>${escapeHtml(g.name)}</option>`).join('')}
          <option value="__newgroup__" ${expenseGroups.length?'':'selected'}>+ New group…</option>
        </select>
      </div>
      <div class="modal-field" id="amNewExpenseGroupNameWrap" style="display:${expenseGroups.length?'none':'block'};">
        <label>New group name</label>
        <input type="text" id="amNewExpenseGroupName" placeholder="e.g. Living Expenses, Wants…">
      </div>
      <div class="modal-field" id="amExpenseCatWrap">
        <label>Which category? <span class="hint">uses the month from the date above</span></label>
        <select id="amExpenseCat" style="width:100%; background:var(--bg); border:1px solid var(--line); color:var(--text); border-radius:8px; padding:9px 12px; font-family:var(--font-mono); font-size:13.5px;"></select>
      </div>
      <div class="modal-field" id="amNewExpenseNameWrap" style="display:none;">
        <label>New category name</label>
        <input type="text" id="amNewExpenseName" placeholder="e.g. Groceries, Gas, Dining…">
      </div>
      <div class="modal-field" id="amTransferWrap">
        <label>Transfer with which account?</label>
        <select id="amTransferBank" style="width:100%; background:var(--bg); border:1px solid var(--line); color:var(--text); border-radius:8px; padding:9px 12px; font-family:var(--font-mono); font-size:13.5px;">
          ${otherAccounts.map(b=>`<option value="${b.id}" ${isEdit && editingTxn.category==='transfer' && editingTxn.transferPairBankId===b.id?'selected':''}>${escapeHtml(b.name)}${b.type==='credit'?' (credit card)':''}</option>`).join('')}
        </select>
        ${otherAccounts.length===0?'<div class="section-sub" style="margin-top:6px;">Add another bank or credit card first to transfer between accounts.</div>':''}
      </div>
      <div class="modal-field" id="amOtherModeWrap" style="display:none;">
        <label>How do you want to update this?</label>
        <select id="amOtherMode" style="width:100%; background:var(--bg); border:1px solid var(--line); color:var(--text); border-radius:8px; padding:9px 12px; font-family:var(--font-mono); font-size:13.5px;">
          <option value="additive">Add or withdraw an amount</option>
          <option value="set">Set the exact ${isCredit?'balance owed':'balance'} for this month</option>
        </select>
      </div>
      <div class="modal-field" id="amDirectionWrap">
        <label>Direction</label>
        <select id="amDirection" style="width:100%; background:var(--bg); border:1px solid var(--line); color:var(--text); border-radius:8px; padding:9px 12px; font-family:var(--font-mono); font-size:13.5px;">
          <option value="deposit" ${prefillDirection==='deposit'?'selected':''}>Deposit (+)</option>
          <option value="withdraw" ${prefillDirection==='withdraw'?'selected':''}>Withdraw (−)</option>
        </select>
      </div>
      <div class="modal-field">
        <label>Date</label>
        <input type="date" id="amDate" value="${todayISO}">
      </div>
      <div class="section-sub" id="amAmountHint" style="margin:-8px 0 14px; display:none;"></div>
      <div class="modal-field">
        <label>Note <span class="hint">optional</span></label>
        <input type="text" id="amNote" placeholder="e.g. Biweekly paycheck" value="${(prefillNote||'').replace(/"/g,'&quot;')}">
      </div>
      <div class="modal-actions">
        <button class="btn" id="amCancelBtn">Cancel</button>
        <button class="btn primary" id="amSaveBtn">${isEdit ? 'Save changes' : 'Add'}</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const categorySelect = overlay.querySelector('#amCategory');
  const directionWrap = overlay.querySelector('#amDirectionWrap');
  const directionSelect = overlay.querySelector('#amDirection');
  const incomeSrcWrap = overlay.querySelector('#amIncomeSrcWrap');
  const incomeSrcSelect = overlay.querySelector('#amIncomeSrc');
  const newIncomeNameWrap = overlay.querySelector('#amNewIncomeNameWrap');
  const debtWrap = overlay.querySelector('#amDebtWrap');
  const debtSelect = overlay.querySelector('#amDebt');
  const newDebtNameWrap = overlay.querySelector('#amNewDebtNameWrap');
  const assetWrap = overlay.querySelector('#amAssetWrap');
  const savingsWrap = overlay.querySelector('#amSavingsWrap');
  const savingsSelect = overlay.querySelector('#amSavings');
  const newSavingsNameWrap = overlay.querySelector('#amNewSavingsNameWrap');
  const assetSelect = overlay.querySelector('#amAsset');
  const newAssetNameWrap = overlay.querySelector('#amNewAssetNameWrap');
  const investWrap = overlay.querySelector('#amInvestWrap');
  const investSelect = overlay.querySelector('#amInvest');
  const newInvestNameWrap = overlay.querySelector('#amNewInvestNameWrap');
  const expenseGroupWrap = overlay.querySelector('#amExpenseGroupWrap');
  const expenseGroupSelect = overlay.querySelector('#amExpenseGroup');
  const newExpenseGroupNameWrap = overlay.querySelector('#amNewExpenseGroupNameWrap');
  const expenseCatWrap = overlay.querySelector('#amExpenseCatWrap');
  const expenseCatSelect = overlay.querySelector('#amExpenseCat');
  const newExpenseNameWrap = overlay.querySelector('#amNewExpenseNameWrap');
  const transferWrap = overlay.querySelector('#amTransferWrap');
  const otherModeWrap = overlay.querySelector('#amOtherModeWrap');
  const otherModeSelect = overlay.querySelector('#amOtherMode');
  const amountHint = overlay.querySelector('#amAmountHint');

  // ---- Cascading group → category dropdown ----
  function populateCatSelect(groupId){
    if(groupId==='__newgroup__'){
      expenseCatSelect.innerHTML = `<option value="__new__">+ New category…</option>`;
      return;
    }
    const group = expenseGroups.find(g=>g.id===groupId);
    const cats = group ? (group.categories||[]) : [];
    expenseCatSelect.innerHTML = cats.map(c=>`<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('')
      + `<option value="__new__">+ New category…</option>`;
  }
  populateCatSelect(expenseGroupSelect.value);
  if(isEdit && editingTxn.category==='expense' && editingTxn.refId){
    expenseCatSelect.value = editingTxn.refId;
  }
  expenseGroupSelect.addEventListener('change', ()=>{ populateCatSelect(expenseGroupSelect.value); syncVisibility(); });

  // ---- Direction: relabel + smart default per category, unless the user has manually touched it
  //      (or we're editing, where the prefilled direction should win over any smart default) ----
  let directionTouched = isEdit;
  directionSelect.addEventListener('change', ()=>{ directionTouched = true; });
  function updateDirectionForCategory(cat){
    let depositLabel = 'Deposit (+)', withdrawLabel = 'Withdraw (−)', defaultDir = 'deposit';
    if(cat==='expense'){ depositLabel = 'Refund received (+)'; withdrawLabel = 'Purchase / spent (−)'; defaultDir = 'withdraw'; }
    else if(cat==='transfer'){ depositLabel = 'Received from the other account (+)'; withdrawLabel = 'Sent to the other account (−)'; defaultDir = 'withdraw'; }
    else if(cat==='income'){ depositLabel = 'Received (+)'; withdrawLabel = 'Correction (−)'; defaultDir = 'deposit'; }
    else if(cat==='debt'){ depositLabel = 'Refund / correction (+)'; withdrawLabel = 'Payment made (−)'; defaultDir = 'withdraw'; }
    else if(cat==='asset'){ depositLabel = 'Refund / correction (+)'; withdrawLabel = 'Payment made (−)'; defaultDir = 'withdraw'; }
    else if(cat==='savings'){ depositLabel = 'Taken out of savings (+ to this account)'; withdrawLabel = 'Moved into savings (− from this account)'; defaultDir = 'withdraw'; }
    directionSelect.options[0].textContent = depositLabel;
    directionSelect.options[1].textContent = withdrawLabel;
    if(!directionTouched) directionSelect.value = defaultDir;
  }

  function syncVisibility(){
    const cat = categorySelect.value;
    incomeSrcWrap.style.display = cat==='income' ? 'block' : 'none';
    newIncomeNameWrap.style.display = (cat==='income' && incomeSrcSelect.value==='__new__') ? 'block' : 'none';

    expenseGroupWrap.style.display = cat==='expense' ? 'block' : 'none';
    expenseCatWrap.style.display = cat==='expense' ? 'block' : 'none';
    const addingNewGroup = cat==='expense' && expenseGroupSelect.value==='__newgroup__';
    newExpenseGroupNameWrap.style.display = addingNewGroup ? 'block' : 'none';
    newExpenseNameWrap.style.display = (cat==='expense' && expenseCatSelect.value==='__new__') ? 'block' : 'none';

    debtWrap.style.display = cat==='debt' ? 'block' : 'none';
    newDebtNameWrap.style.display = (cat==='debt' && debtSelect.value==='__new__') ? 'block' : 'none';

    assetWrap.style.display = cat==='asset' ? 'block' : 'none';
    newAssetNameWrap.style.display = (cat==='asset' && assetSelect.value==='__new__') ? 'block' : 'none';

    savingsWrap.style.display = cat==='savings' ? 'block' : 'none';
    newSavingsNameWrap.style.display = (cat==='savings' && savingsSelect.value==='__new__') ? 'block' : 'none';

    investWrap.style.display = cat==='investment' ? 'block' : 'none';
    newInvestNameWrap.style.display = (cat==='investment' && investSelect.value==='__new__') ? 'block' : 'none';

    transferWrap.style.display = cat==='transfer' ? 'block' : 'none';

    otherModeWrap.style.display = cat==='other' ? 'block' : 'none';
    const setMode = cat==='other' && otherModeSelect.value==='set';
    directionWrap.style.display = (setMode || cat==='investment') ? 'none' : 'block';
    amountHint.style.display = (setMode || cat==='investment') ? 'block' : 'none';
    amountHint.textContent = setMode
      ? `Enter the exact ${isCredit?'amount you currently owe':'balance you currently have'} — this replaces this month's number instead of adding to it.`
      : cat==='investment'
        ? `This amount leaves ${escapeHtml(bank.name)} and is added as a contribution to the investment.`
        : '';

    updateDirectionForCategory(cat);
    // Investment is contribution-only — no direction choice shown. Money
    // always leaves this bank and goes into the holding. This MUST run
    // after updateDirectionForCategory(), not before: that function's own
    // "if(!directionTouched) directionSelect.value = defaultDir" would
    // otherwise silently overwrite this back to the default 'deposit' on
    // every fresh (non-edit) transaction — which was exactly the bug where
    // a brand-new investment contribution added to the bank balance instead
    // of subtracting, but editing the same transaction fixed it (editing
    // sets directionTouched=true, which skips that overwrite).
    if(cat==='investment') directionSelect.value = 'withdraw';
  }
  categorySelect.addEventListener('change', syncVisibility);
  incomeSrcSelect.addEventListener('change', syncVisibility);
  expenseCatSelect.addEventListener('change', syncVisibility);
  debtSelect.addEventListener('change', syncVisibility);
  assetSelect.addEventListener('change', syncVisibility);
  investSelect.addEventListener('change', syncVisibility);
  savingsSelect.addEventListener('change', syncVisibility);
  otherModeSelect.addEventListener('change', syncVisibility);
  syncVisibility();

  function close(){ overlay.remove(); document.removeEventListener('keydown', onKey); }
  function onKey(e){ if(e.key==='Escape') close(); }
  document.addEventListener('keydown', onKey);
  overlay.addEventListener('click', (e)=>{ if(e.target===overlay) close(); });
  overlay.querySelector('#amCancelBtn').addEventListener('click', close);

  overlay.querySelector('#amSaveBtn').addEventListener('click', ()=>{
    const category = categorySelect.value;
    const isSetMode = category==='other' && otherModeSelect.value==='set';

    const amountInp = overlay.querySelector('#amAmount');
    let amount = parseFloat(amountInp.value);
    if(isNaN(amount) || amount<0 || (!isSetMode && amount===0)){ amountInp.focus(); return; }
    const rawAmountEntered = amount; // unsigned, as typed — used directly by "set exact balance" mode
    const direction = directionSelect.value;
    if(!isSetMode && direction==='withdraw') amount = -amount;

    const dateStr = overlay.querySelector('#amDate').value;
    if(!dateStr){ overlay.querySelector('#amDate').focus(); return; }
    const dateParts = parseLocalDateParts(dateStr);
    /* A date in another year (e.g. a Jan 3 payment for a Dec 28 - Jan 27 card
       cycle, entered while looking at the old year) used to be filed under
       that MONTH of the year on screen -- the wrong year. Now it has to be
       logged in the year it belongs to, where the card's balance carries in. */
    if(dateParts.year !== y){
      showToast(DATA[dateParts.year]
        ? `That date is in ${dateParts.year}. Switch the year selector to ${dateParts.year} and add it there -- the balance carries over automatically.`
        : `That date is in ${dateParts.year}, which isn't in your ledger yet. Add ${dateParts.year} first (Add year), then log it there.`);
      return;
    }
    const monthIdx = dateParts.monthIdx;
    const note = overlay.querySelector('#amNote').value.trim();

    if(category==='transfer' && otherAccounts.length===0){
      showToast('Add another bank or credit card first to transfer between accounts.');
      return;
    }

    // Taking money OUT of a savings account can't exceed what is in it (checked before anything is changed).
    if(category==='savings' && amount>0){
      const _sid = savingsSelect.value;
      const _acc = (yearData(y).savingsAccounts||[]).find(s=>s.id===_sid);
      let avail = _acc ? savingsCarryValueAt(_acc, monthIdx) : 0;
      if(_acc && editingTxn && editingTxn.category==='savings' && editingTxn.refId===_acc.id && editingTxn.monthIdx===monthIdx && editingTxn.refDelta!=null) avail -= num(editingTxn.refDelta);
      const need = _acc ? convertCurrency(amount, bank.currency, _acc.currency||'USD', y, monthIdx) : amount;
      if(need > avail + 0.005){ showToast(_acc ? 'Not enough in '+_acc.name+' for '+MONTHS[monthIdx]+' — it only has '+fmtNative(Math.max(0,avail), _acc.currency||'USD')+'.' : 'A new savings account has nothing in it to take out.'); return; }
    }

    // If editing, undo the old transaction's effects now — every validation
    // above has already passed, so we never destroy the old entry on a form
    // that's about to fail. The rest of this handler then runs exactly as it
    // would for a brand-new "Add money," creating the replacement.
    if(editingTxn){
      reverseTransactionEffects(bank, y, editingTxn);
      bank.transactions = (bank.transactions||[]).filter(t=>t.id!==editingTxn.id);
    }

    // 1. This account's balance. Normally ADDS to whatever's already there for
    //    that month; "set exact balance" mode replaces it instead, and the
    //    resulting delta is what actually gets stored on the transaction log
    //    (so deleting it later still reverses it correctly either way).
    if(!bank.m) bank.m = n12();
    // An explicit value already sitting in THIS month (e.g. typed into the
    // Advanced table) always wins. Otherwise: credit cards always carry the
    // real owed balance forward (debt doesn't reset itself); cash only
    // carries an earlier month's balance in if this account actually has a
    // transaction log to justify it — otherwise cash starts from $0.
    const prevBankVal = accountCarryValueAt(bank, monthIdx);
    let bankDelta;
    if(isSetMode){
      const newVal = isCredit ? -Math.abs(rawAmountEntered) : Math.abs(rawAmountEntered);
      bankDelta = roundCents(newVal - prevBankVal);
      bank.m[monthIdx] = newVal;
    } else {
      bankDelta = amount;
      bank.m[monthIdx] = roundCents(prevBankVal + amount);
    }
    shiftLaterMonths(bank, monthIdx, bankDelta);
    bank.lastUpdatedAt = Date.now();

    let refType = null, refId = null, refDelta = null, linkedName = null;
    let transferBankId = null, transferPairTxnId = null, finalNote = note;

    // 2. If tagged Income, ADD to that income source's month too, extending its
    //    hover breakdown chain (e.g. "1000+200" → "1000+200+1000") instead of
    //    wiping it, so the newest top-up is visible on hover just like manual edits.
    //    Converted from THIS bank's currency into the income source's own
    //    currency first — otherwise a ₹10,000 deposit on an INR bank landed
    //    in the (USD-assumed) Income tab as a flat $10,000.
    if(category==='income' && amount>0){
      let srcId = incomeSrcSelect.value;
      const incomeList = yearData(y).income;
      if(srcId==='__new__'){
        const newName = overlay.querySelector('#amNewIncomeName').value.trim();
        if(!newName){ overlay.querySelector('#amNewIncomeName').focus(); return; }
        const newSrc = {id:uid(), name:newName, m:n12(), raw:n12(), currency: bank.currency || 'USD'};
        incomeList.push(newSrc);
        srcId = newSrc.id;
        linkedName = newName;
      }
      const src = incomeList.find(s=>s.id===srcId);
      if(src){
        if(!src.raw) src.raw = n12();
        if(!src.currency) src.currency = 'USD';
        const amountInSrcCurrency = convertCurrency(amount, bank.currency, src.currency, y, monthIdx);
        const prevVal = num(src.m[monthIdx]);
        src.m[monthIdx] = roundCents(prevVal + amountInSrcCurrency);
        src.raw[monthIdx] = appendAdditiveTerm(src.raw[monthIdx], prevVal, amountInSrcCurrency);
        refType = 'income'; refId = srcId; refDelta = amountInSrcCurrency;
        linkedName = linkedName || src.name;
      }
    }

    // 3. If tagged Expense, ADD (or, on a refund, subtract) from that category's
    //    month too — same breakdown-chain treatment on a genuine purchase.
    //    Same cross-currency conversion as the Income link above.
    if(category==='expense'){
      let groupId = expenseGroupSelect.value;
      let groups = yearData(y).expenseGroups;
      if(!groups) groups = yearData(y).expenseGroups = [];
      if(groupId==='__newgroup__'){
        const newGroupName = overlay.querySelector('#amNewExpenseGroupName').value.trim();
        if(!newGroupName){ overlay.querySelector('#amNewExpenseGroupName').focus(); return; }
        const newGroup = {id:uid(), name:newGroupName, categories:[], excludeFromTotal:/credit card/i.test(newGroupName)};
        groups.push(newGroup);
        groupId = newGroup.id;
      }
      const group = groups.find(g=>g.id===groupId);
      let catId = expenseCatSelect.value;
      if(catId==='__new__'){
        const newCatName = overlay.querySelector('#amNewExpenseName').value.trim();
        if(!newCatName){ overlay.querySelector('#amNewExpenseName').focus(); return; }
        const newCat = {id:uid(), name:newCatName, m:n12(), raw:n12(), notes:'', currency: bank.currency || 'USD'};
        group.categories.push(newCat);
        catId = newCat.id;
        linkedName = newCatName;
      }
      const found = findExpenseCategoryById(y, catId);
      if(found){
        const cat = found.cat;
        if(!cat.m) cat.m = n12();
        if(!cat.raw) cat.raw = n12();
        if(!cat.currency) cat.currency = 'USD';
        const amountInCatCurrency = convertCurrency(amount, bank.currency, cat.currency, y, monthIdx);
        const prevVal = num(cat.m[monthIdx]);
        // Purchase/withdraw (amount<0) adds spend. Refund/deposit (amount>0) removes spend.
        const delta = amountInCatCurrency<0 ? Math.abs(amountInCatCurrency) : -Math.abs(amountInCatCurrency);
        cat.m[monthIdx] = roundCents(prevVal + delta);
        cat.raw[monthIdx] = appendAdditiveTerm(cat.raw[monthIdx], prevVal, delta);
        refType = 'expense'; refId = catId; refDelta = delta;
        linkedName = linkedName || cat.name;
      }
    }

    // 3b. If tagged Debt payment, ADD (or, on a refund/correction, subtract)
    //     from that debt's month too — same pattern as Expense above, and the
    //     same cross-currency conversion (a payment from an INR bank toward a
    //     USD-denominated loan converts first).
    if(category==='debt'){
      const debtList = yearData(y).debts || (yearData(y).debts = []);
      let debtId = debtSelect.value;
      if(debtId==='__new__'){
        const newDebtName = overlay.querySelector('#amNewDebtName').value.trim();
        if(!newDebtName){ overlay.querySelector('#amNewDebtName').focus(); return; }
        const newDebt = {id:uid(), name:newDebtName, total:0, cleared:0, interest:0, emi:0, currency: bank.currency || 'USD', m:n12()};
        debtList.push(newDebt);
        debtId = newDebt.id;
        linkedName = newDebtName;
      }
      const debt = debtList.find(d=>d.id===debtId);
      if(debt){
        if(!debt.m) debt.m = n12();
        if(!debt.currency) debt.currency = 'USD';
        const amountInDebtCurrency = convertCurrency(amount, bank.currency, debt.currency, y, monthIdx);
        const prevVal = num(debt.m[monthIdx]);
        // Withdraw (amount<0) = a payment made, raises what's cleared. Deposit (amount>0) = a refund/correction, lowers it.
        const delta = amountInDebtCurrency<0 ? Math.abs(amountInDebtCurrency) : -Math.abs(amountInDebtCurrency);
        debt.m[monthIdx] = roundCents(prevVal + delta);
        refType = 'debt'; refId = debtId; refDelta = delta;
        linkedName = linkedName || debt.name;
      }
    }

    // 3b-2. If tagged Asset payment, ADD (or, on a refund/correction, subtract) from that asset's
    //       "paid" month — same pattern as Debt above, converting from this bank's currency into the
    //       asset's own (a payment from a USD bank toward a ₹ flat is converted at that month's rate).
    if(category==='asset'){
      const assetList = yearData(y).assets || (yearData(y).assets = []);
      let assetId = assetSelect.value;
      if(assetId==='__new__'){
        const newAssetName = overlay.querySelector('#amNewAssetName').value.trim();
        if(!newAssetName){ overlay.querySelector('#amNewAssetName').focus(); return; }
        const newAsset = {id:uid(), name:newAssetName, category:'Other', currency: bank.currency || 'USD', currentValue:0, purchasePrice:null, purchaseDate:null, linkedDebtId:null, pm:n12()};
        assetList.push(newAsset);
        assetId = newAsset.id;
        linkedName = newAssetName;
      }
      const asset = assetList.find(a=>a.id===assetId);
      if(asset){
        if(!asset.pm) asset.pm = n12();
        if(!asset.currency) asset.currency = 'USD';
        const amountInAssetCurrency = convertCurrency(amount, bank.currency, asset.currency, y, monthIdx);
        const prevVal = num(asset.pm[monthIdx]);
        // Withdraw (amount<0) = a payment made, raises what's paid. Deposit (amount>0) = a refund/correction, lowers it.
        const delta = amountInAssetCurrency<0 ? Math.abs(amountInAssetCurrency) : -Math.abs(amountInAssetCurrency);
        asset.pm[monthIdx] = roundCents(prevVal + delta);
        refType = 'asset'; refId = assetId; refDelta = delta;
        linkedName = linkedName || asset.name;
      }
    }

    // 3b-2. If tagged Savings account: the Savings tab stores a month-by-month BALANCE, so moving money in adds to the
    //       current balance (carried from earlier months if this month is blank) and taking money out subtracts.
    if(category==='savings'){
      const savList = yearData(y).savingsAccounts || (yearData(y).savingsAccounts = []);
      let savId = savingsSelect.value;
      if(savId==='__new__'){
        const newSavName = overlay.querySelector('#amNewSavingsName').value.trim();
        if(!newSavName){ overlay.querySelector('#amNewSavingsName').focus(); return; }
        const newSav = {id:uid(), name:newSavName, m:n12(), interestRate:0, currency: bank.currency || 'USD'};
        savList.push(newSav);
        savId = newSav.id;
        linkedName = newSavName;
      }
      const sav = savList.find(s=>s.id===savId);
      if(sav){
        if(!sav.m) sav.m = n12();
        if(!sav.currency) sav.currency = 'USD';
        // bank money leaving (amount<0) = savings goes UP; bank money arriving (amount>0) = savings goes DOWN
        const delta = -convertCurrency(amount, bank.currency, sav.currency, y, monthIdx);
        const prevSav = savingsCarryValueAt(sav, monthIdx);
        sav.m[monthIdx] = roundCents(prevSav + delta);
        shiftLaterSavings(sav, monthIdx, delta);
        refType = 'savings'; refId = savId; refDelta = delta;
        linkedName = linkedName || sav.name;
      }
    }

    // 3c. If tagged Investment, ADD (or, on a withdrawal/sale, subtract) from
    //     that holding's month AND its running "Invested" total — again
    //     converted from this bank's currency into the investment's own.
    if(category==='investment'){
      const investList = yearData(y).investments || (yearData(y).investments = []);
      let investId = investSelect.value;
      if(investId==='__new__'){
        const newInvestName = overlay.querySelector('#amNewInvestName').value.trim();
        if(!newInvestName){ overlay.querySelector('#amNewInvestName').focus(); return; }
        const newInvest = {id:uid(), name:newInvestName, category:'Other', currency: bank.currency || 'USD', m:n12(), currentValue:0, invested:0};
        investList.push(newInvest);
        investId = newInvest.id;
        linkedName = newInvestName;
      }
      const invest = investList.find(inv=>inv.id===investId);
      if(invest){
        if(!invest.m) invest.m = n12();
        if(!invest.currency) invest.currency = 'USD';
        // Contribution-only: this amount always LEAVES the bank (see the
        // forced 'withdraw' direction above) and always ADDS to the holding —
        // no sign branching needed since there's only one meaning here now.
        const contribution = Math.abs(convertCurrency(amount, bank.currency, invest.currency, y, monthIdx));
        const prevMonthVal = num(invest.m[monthIdx]);
        invest.m[monthIdx] = roundCents(prevMonthVal + contribution);
        const prevInvested = num(invest.invested);
        invest.invested = roundCents(prevInvested + contribution);
        invest.investedRaw = appendAdditiveTerm(invest.investedRaw, prevInvested, contribution);
        refType = 'investment'; refId = investId; refDelta = contribution;
        linkedName = linkedName || invest.name;
      }
    }

    // 4. If tagged Transfer, apply the opposite delta to the other account —
    //    converted into THAT account's own currency, since the two sides of
    //    a transfer can be denominated differently (e.g. moving money from
    //    an INR bank to a USD one) — and log a mirrored transaction there
    //    (in its own currency) so either side can be deleted cleanly.
    const txnId = uid();
    if(category==='transfer'){
      transferBankId = overlay.querySelector('#amTransferBank').value;
      const otherBank = otherAccounts.find(b=>b.id===transferBankId);
      if(otherBank){
        if(!otherBank.m) otherBank.m = n12();
        const amountInOtherCurrency = convertCurrency(amount, bank.currency, otherBank.currency, y, monthIdx);
        otherBank.m[monthIdx] = roundCents(accountCarryValueAt(otherBank, monthIdx) - amountInOtherCurrency);
        shiftLaterMonths(otherBank, monthIdx, -amountInOtherCurrency);
        otherBank.lastUpdatedAt = Date.now();
        transferPairTxnId = uid();
        if(!otherBank.transactions) otherBank.transactions = [];
        otherBank.transactions.push({
          id: transferPairTxnId, date: dateStr, amount: -amountInOtherCurrency, category:'transfer',
          // BUGFIX: this used the SAME direction ternary as the initiating
          // side below (amount>=0?'from':'to') instead of the INVERSE —
          // so a transfer that left `bank` and arrived here showed up on
          // this account's own history as "Transfer to bank.name" (implying
          // money left TO that bank) when money actually came FROM it. The
          // mirrored note describes the other side of the same transfer, so
          // its direction word has to be the opposite of the initiating
          // side's.
          note: (note?note+' · ':'') + 'Transfer '+(amount>=0?'to ':'from ')+bank.name, userNote: note,
          monthIdx, transferPairBankId: bank.id, transferPairTxnId: txnId
        });
        finalNote = (note?note+' · ':'') + 'Transfer '+(amount>=0?'from ':'to ')+otherBank.name;
        linkedName = otherBank.name;
      }
    }

    // 5. Transaction log, for the history list in the detail view (with an ✕ to undo it later).
    //    `amount` here is the actual delta applied to THIS account's balance —
    //    bankDelta for a normal add/withdraw/transfer, or the computed jump for "set exact balance".
    if(!bank.transactions) bank.transactions = [];
    bank.transactions.push({
      id: txnId, date: dateStr, amount: bankDelta, category, note: finalNote, userNote: note, monthIdx,
      refType, refId, refDelta, transferPairBankId: transferBankId||null, transferPairTxnId: transferPairTxnId||null
    });

    markDirty('cashflow', {tab:'cashflow', action: isEdit?'edit':'add', target:(isCredit?'Credit card ':'Bank ')+bank.name+(isSetMode?' — balance set':' — '+(amount>=0?'deposit':'withdrawal'))+(isEdit?' (edited)':''),
      field:MONTHS[monthIdx], newVal: isSetMode ? bank.m[monthIdx] : (amount>=0?'+':'')+amount.toFixed(2) + (linkedName?' → '+category+': '+linkedName:'')});
    close();
    renderCashFlow();

    if(isSetMode){
      showToast(bank.name+' '+(isCredit?'owed balance set to '+fmtNative(Math.abs(bank.m[monthIdx]),bank.currency):'balance set to '+fmtNative(bank.m[monthIdx],bank.currency)));
    } else if(isEdit){
      showToast('Transaction updated — '+bank.name+' now '+(amount>=0?'+':'')+fmtNative(Math.abs(amount),bank.currency)+(linkedName && category!=='transfer'?' · '+linkDescription(category, linkedName):''));
    } else {
      showToast((amount>=0?'+':'')+fmtNative(Math.abs(amount),bank.currency)+' '+(amount>=0?'added to':'withdrawn from')+' '+bank.name+(linkedName && category!=='transfer'?' · '+linkDescription(category, linkedName):''));
    }
    if(isEdit) openBankDetailModal(bank, y, monthIdx); // return to the transaction list, refreshed
  });

  overlay.querySelector('#amAmount').focus();
}