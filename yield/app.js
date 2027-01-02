/* LP Yield page: tracked wallets, claimable V3 fees on 9mm, LibertySwap and
 * Switch, compounding, adding the wallet's own tokens to a position,
 * sending a position to another address, and recommendations.
 * Maths, ABI and chain reads live in yield-core.js; the pool comparison behind
 * the recommendations in yield-ideas.js.
 */
(function () {
  'use strict';
  const Y = window.YieldCore, I = window.YieldIdeas;
  const $ = (id) => document.getElementById(id);

  // ---------- storage (this browser only) ----------
  const K = { wallets: 'ccYield.wallets', prefs: 'ccYield.prefs', rdns: 'ccYield.walletRdns', hidden: 'ccYield.hiddenIdeas' };
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (_) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* private mode */ } },
    del(k) { try { localStorage.removeItem(k); } catch (_) { /* ignore */ } },
  };

  const DEFAULT_PREFS = {
    view: 'positions', sort: 'claimable', dir: 'desc', wallet: 'all', chain: 'all', dex: 'all', q: '', inRange: false, minClaim: 0,
    mask: false, slippageBps: 100, approve: 'exact', unwrapNative: false, byPair: true,
  };
  const loadedWallets = store.get(K.wallets, []);
  const state = {
    wallets: Array.isArray(loadedWallets) ? loadedWallets.filter((w) => w && Y.isAddress(w.address)) : [],
    prefs: Object.assign({}, DEFAULT_PREFS, store.get(K.prefs, {})),
    positions: [], groups: [], plsUsd: 0, nativeUsd: {},
    loading: false, error: null, notice: null, dexErrors: {}, updatedAt: null, seq: 0,
    providers: [], provider: null, account: null, chainId: null, pickerOpen: false, netMenuOpen: false, switching: false,
    status: {}, // group key -> { text, kind }
    running: false,
    funds: null, // connected wallet's balances of its pairs' tokens, for Add (loadFunds)
    book: null, bookError: null, bookLoading: false, // pools of the positions' pairs (loadBook)
    newPools: null, // pools the wallet could join (loadNewPools)
    ideasOpen: {}, // what's open in the recommendations panel: 'all', 'row|<idea>', and more: 'notes' | 'hidden' | 'how'
    hiddenIdeas: store.get(K.hidden, null) || {}, // idea key -> { gain } when it was hidden
  };
  const isHidden = (key, gain) => I.stillHidden(state.hiddenIdeas[key], gain);
  /** Hide an idea (gain: dollars a year, null for a note) or, with undefined, bring it back. */
  function setHidden(key, gain) {
    const all = store.get(K.hidden, null) || state.hiddenIdeas; // another tab may have added some
    if (gain === undefined) delete all[key]; else all[key] = { gain };
    state.hiddenIdeas = all;
    store.set(K.hidden, all);
  }
  const savePrefs = () => store.set(K.prefs, state.prefs);
  const saveWallets = () => store.set(K.wallets, state.wallets);

  // ---------- formatting ----------
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const usdFmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
  function fmtUsd(v) {
    if (!Number.isFinite(v) || v === 0) return '$0.00';
    if (Math.abs(v) < 0.01) return '<$0.01';
    return usdFmt.format(v);
  }
  /** Dollars for a button: $84, $1.2K, $3.4M. */
  function fmtUsdShort(v) {
    if (v >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
    if (v >= 1e4) return '$' + Math.round(v / 1e3) + 'K';
    if (v >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'K';
    return v >= 10 ? '$' + Math.round(v) : fmtUsd(v);
  }
  function fmtAmt(x) {
    if (!Number.isFinite(x) || x === 0) return '0';
    const a = Math.abs(x);
    if (a >= 1e9) return (x / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return (x / 1e6).toFixed(2) + 'M';
    if (a >= 1e4) return Math.round(x).toLocaleString('en-US');
    if (a >= 1) return x.toLocaleString('en-US', { maximumFractionDigits: 2 });
    // Wei-scale dust ("0.000000000000114 WPLS" left over by a compound) reads as noise.
    if (a < 1e-9) return '≈0';
    // Significant digits without exponent notation: 0.00000065, not 6.50e-7.
    return x.toLocaleString('en-US', { maximumSignificantDigits: 3 });
  }
  function fmtPct(v) {
    if (v == null || !Number.isFinite(v)) return '—';
    if (v >= 10000) return '>9,999%';
    return (v >= 100 ? Math.round(v).toLocaleString('en-US') : v.toFixed(1)) + '%';
  }
  // Whole dollars from $100 up: the IL cell holds two signed amounts in a narrow column.
  const fmtSigned = (v) => (v < 0 ? '−' : '+') + (Math.abs(v) >= 100 ? '$' + Math.round(Math.abs(v)).toLocaleString('en-US') : fmtUsd(Math.abs(v)));
  /** APR compounded daily, for the Est. APR tooltip only. */
  const dailyApy = (apr) => (Math.pow(1 + apr / 100 / 365, 365) - 1) * 100;
  const feePct = (tier) => (tier / 10000).toString() + '%';
  const shortAddr = (a) => a.slice(0, 6) + '…' + a.slice(-4);
  function ago(ts) {
    if (!ts) return 'never';
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 10) return 'just now';
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    return Math.floor(s / 3600) + 'h ago';
  }
  function walletIndex(addr) { return state.wallets.findIndex((w) => w.address === addr); }
  function walletName(addr) {
    const i = walletIndex(addr);
    const w = state.wallets[i];
    if (w && w.label) return w.label;
    return state.prefs.mask ? 'Wallet ' + (i + 1) : shortAddr(addr);
  }
  const isMine = (addr) => state.account && state.account === addr;

  // ---------- data ----------
  async function refresh() {
    const seq = ++state.seq;
    state.loading = true; state.error = null;
    renderSummary();
    renderList();
    renderBanner();
    try {
      const owners = state.wallets.map((w) => w.address);
      if (!owners.length) {
        state.positions = []; state.groups = [];
        return;
      }
      const { positions, plsUsd, nativeUsd, errors } = await Y.fetchPositions(owners);
      const fees = positions.length
        ? await Y.fetchFees(positions.map((p) => ({ id: p.id, owner: p.owner, nfpm: Y.DEXES[p.dex].nfpm, chain: Y.DEXES[p.dex].chain })))
        : [];
      if (seq !== state.seq) return;
      state.dexErrors = errors;
      // Every DEX failing is a failed refresh; keep the last good numbers.
      if (Object.keys(errors).length === Object.keys(Y.DEXES).length) throw new Error(Object.values(errors)[0]);
      state.positions = positions.map((p, i) => Y.buildPosition(p, fees[i]));
      state.groups = Y.buildGroups(state.positions);
      state.plsUsd = plsUsd;
      state.nativeUsd = nativeUsd || {};
      state.updatedAt = Date.now();
    } catch (e) {
      if (seq === state.seq) state.error = e.message || String(e);
    } finally {
      if (seq === state.seq) { state.loading = false; render(); }
    }
    if (seq === state.seq) { loadFunds(); loadBook(); }
  }

  /**
   * The connected wallet's balances of every token in its own positions'
   * pairs, plus native and the gas price, one RPC batch per chain. Only
   * decides whether a row's Add is enabled; the Add itself reads them again.
   * Public RPC nodes, no Worker.
   */
  async function loadFunds() {
    const acct = state.account;
    const seq = (state.fundsSeq = (state.fundsSeq || 0) + 1);
    if (!acct) { state.funds = null; return; }
    const byChain = {};
    for (const p of state.positions) {
      if (p.owner !== acct) continue;
      const c = byChain[p.chain] || (byChain[p.chain] = new Set());
      c.add(p.token0.address); c.add(p.token1.address);
      for (const w of Y.chainOf(p.chain).wrappers) c.add(w.address); // 1:1 with native, so they can stand in for it
    }
    const out = { account: acct, byChain: {}, failed: {} };
    await Promise.all(Object.entries(byChain).map(async ([key, set]) => {
      const tokens = [...set];
      const reqs = tokens.map((t) => ({ method: 'eth_call', params: [{ to: t, data: Y.SEL.balanceOf + Y.addrWord(acct) }, 'latest'] }));
      reqs.push({ method: 'eth_getBalance', params: [acct, 'latest'] }, { method: 'eth_gasPrice', params: [] });
      try {
        const res = await Y.rpcBatch(reqs, Y.chainOf(key).rpcs);
        const val = (r) => (r && !r.error && r.result && r.result !== '0x' ? BigInt(r.result.slice(0, 66)) : null);
        const price = val(res[res.length - 1]), native = val(res[res.length - 2]);
        if (price == null || native == null) { out.failed[key] = 'no native balance or gas price'; return; }
        const bal = {};
        tokens.forEach((t, i) => { const v = val(res[i]); if (v != null) bal[t] = v; });
        out.byChain[key] = { tokens: bal, native, price };
      } catch (e) { out.failed[key] = e.message || String(e); /* Add stays disabled on this chain until the next refresh */ }
    }));
    if (seq !== state.fundsSeq || state.account !== acct) return;
    state.funds = out;
    renderList();
    renderIdeas();
    loadNewPools();
  }

  // ---------- pools behind the recommendations ----------
  /** One price and decimals table for every pool, so two DEXes are compared at the same prices. */
  function tokenTable() {
    const out = {};
    for (const p of state.positions) {
      for (const t of [p.token0, p.token1]) {
        const k = p.chain + '|' + t.address;
        if (!out[k] || !(out[k].usd > 0)) out[k] = { address: t.address, symbol: t.symbol, decimals: t.decimals, usd: t.usd };
      }
    }
    for (const [key, chain] of Object.entries(Y.CHAINS)) {
      for (const w of chain.wrappers) out[key + '|' + w.address] = { address: w.address, symbol: w.name, decimals: 18, usd: state.nativeUsd[key] || 0 };
    }
    return out;
  }

  /**
   * Every pool of the shown positions' pairs, on every DEX of their chain, with
   * a week of what each paid. Public RPC nodes only: two or three Multicall3
   * reads now and two in the past per chain, once per refresh.
   */
  async function loadBook() {
    const seq = (state.bookSeq = (state.bookSeq || 0) + 1);
    if (!state.positions.length) { state.book = null; state.bookError = null; renderIdeas(); return; }
    state.bookLoading = true; state.bookError = null; renderIdeas();
    const positions = state.positions, chains = [...new Set(positions.map((p) => p.chain))];
    const book = { pools: {}, depth: {}, gasPrice: {}, tokens: tokenTable() }, failed = [];
    await Promise.all(chains.map(async (key) => {
      const own = positions.filter((p) => p.chain === key), pairs = own.map((p) => [p.token0.address, p.token1.address]);
      try {
        const [found, depth, price] = await Promise.all([
          I.findPools(key, pairs),
          I.readSwapDepth(key, own.filter((p) => !p.inRange).map((p) => [p.token0.address, p.token1.address])).catch(() => ({})),
          Y.rpcCall('eth_gasPrice', [], Y.chainOf(key).rpcs),
        ]);
        const all = found.concat(own.map((p) => ({ id: p.poolId.toLowerCase(), dex: p.dex, chain: key, fee: p.feeTier })));
        Object.assign(book.pools, await I.readPools(key, all));
        book.depth[key] = depth; book.gasPrice[key] = BigInt(price);
      } catch (e) { failed.push(`${Y.chainOf(key).name} (${e.message || e})`); }
    }));
    if (seq !== state.bookSeq) return;
    state.bookLoading = false;
    state.bookError = failed.length ? failed.join(', ') : null;
    if (failed.length < chains.length) state.book = book;
    renderIdeas();
  }

  /**
   * PulseChain pools whose two tokens the connected wallet already holds. The
   * DEXes' public lists say which pools exist (kept for 10 minutes); balances
   * and what the pools paid are read from RPC nodes.
   */
  async function loadNewPools() {
    const acct = state.account, seq = (state.newSeq = (state.newSeq || 0) + 1), key = 'pulsechain', chain = Y.chainOf(key);
    state.newPools = null;
    if (!acct) return;
    try {
      if (!state.poolList || Date.now() - state.poolList.at > 600000) state.poolList = { at: Date.now(), pools: await I.topPools() };
      const list = state.poolList.pools, tokens = tokenTable();
      for (const t of list.flatMap((p) => p.tokens)) {
        const k = key + '|' + t.address;
        if (!tokens[k] || !(tokens[k].usd > 0)) tokens[k] = { ...t };
      }
      const addrs = [...new Set(list.flatMap((p) => p.tokens.map((t) => t.address)))];
      const reads = [];
      for (let i = 0; i < addrs.length; i += 100) {
        reads.push(Y.multiRead(addrs.slice(i, i + 100).map((a) => [a, Y.SEL.balanceOf + Y.addrWord(acct)]), chain, 'latest', chain.rpcs));
      }
      const [bals, nativeHex, priceHex] = await Promise.all([
        Promise.all(reads).then((r) => r.flat()),
        Y.rpcCall('eth_getBalance', [acct, 'latest'], chain.rpcs), Y.rpcCall('eth_gasPrice', [], chain.rpcs),
      ]);
      const have = {};
      addrs.forEach((a, i) => { const v = bals[i] ? Y.wordsOf(bals[i])[0] : 0n; if (v > 0n) have[a] = v; });
      const holds = (a) => (Y.wrapperOf(key, a) ? true : have[a] > 0n);
      const hit = list.filter((p) => p.tokens.every((t) => holds(t.address)));
      const unpriced = [...new Set(hit.flatMap((p) => p.tokens.map((t) => t.address)))].filter((a) => !(tokens[key + '|' + a].usd > 0));
      if (unpriced.length) {
        const px = await Y.dexScreenerPrices(unpriced, chain.dexscreenerSlug).catch(() => ({}));
        for (const [a, usd] of Object.entries(px)) tokens[key + '|' + a].usd = usd;
      }
      const pools = await I.readPools(key, hit);
      if (seq !== state.newSeq || state.account !== acct) return;
      state.newPools = { account: acct, pools, tokens, bal: { tokens: have, native: BigInt(nativeHex), price: BigInt(priceHex) } };
      renderIdeas();
    } catch (_) { /* these are extras: the rest of the panel stands without them */ }
  }

  // ---------- filtering & sorting ----------
  /** Claimable as displayed (rounded to the cent), so the Min claim filter
   *  agrees with what the row shows: $0.4863 reads "$0.49" and must pass a
   *  $0.49 filter. */
  // Parsed from the formatter itself: Math.round(1.005 * 100) gives 100 while
  // the row shows "$1.01", so arithmetic rounding can still disagree.
  const shownCents = (usd) => Number(usdFmt.format(usd).replace(/[^0-9.-]/g, ''));
  function passes(p) {
    const f = state.prefs;
    if (f.wallet !== 'all' && p.owner !== f.wallet) return false;
    if (f.chain !== 'all' && p.chain !== f.chain) return false;
    if (f.dex !== 'all' && p.dexLabel !== f.dex) return false;
    if (f.inRange && !p.inRange) return false;
    if (f.minClaim > 0 && shownCents(p.claimUsd) < f.minClaim) return false;
    if (f.q) {
      const q = f.q.toLowerCase();
      const pair = (p.token0.symbol + '/' + p.token1.symbol).toLowerCase();
      if (!pair.includes(q) && !p.id.includes(q)) return false;
    }
    return true;
  }
  const nz = (v) => (v == null || !Number.isFinite(v) ? -1 : v);
  function sorter(kind) {
    const f = state.prefs, dir = f.dir === 'asc' ? 1 : -1;
    const key = {
      claimable: (x) => x.claimUsd,
      apr: (x) => nz(kind === 'group' ? (x.target ? x.target.estApr : null) : x.estApr),
      poolApr: (x) => nz(kind === 'group' ? (x.target ? x.target.poolApr : null) : x.poolApr),
      value: (x) => x.value,
      // Unknown IL goes last whichever way you sort: ascending (worst first) is the useful one.
      net: (x) => (x.netUsd == null ? (f.dir === 'asc' ? Infinity : -Infinity) : x.netUsd),
      pair: (x) => (x.token0.symbol + '/' + x.token1.symbol).toLowerCase(),
      wallet: (x) => walletName(x.owner).toLowerCase(),
    }[f.sort] || ((x) => x.claimUsd);
    return (a, b) => {
      const ka = key(a), kb = key(b);
      if (ka < kb) return -1 * dir;
      if (ka > kb) return 1 * dir;
      return b.claimUsd - a.claimUsd;
    };
  }

  // ---------- rendering ----------
  function render() {
    renderConnect();
    renderSummary();
    renderChips();
    renderControls();
    renderIdeas();
    renderList();
    renderBanner();
  }

  function renderBanner() {
    const el = $('banner');
    const partial = Object.entries(state.dexErrors || {});
    if (state.noticeHtml) el.innerHTML = `<div class="banner info">${state.noticeHtml}</div>`; // built from escaped parts in runSend
    else if (state.notice) el.innerHTML = `<div class="banner info">${esc(state.notice)}</div>`;
    else if (state.error) el.innerHTML = `<div class="banner bad">Couldn't load positions: ${esc(state.error)}. Try Refresh.</div>`;
    else if (partial.length) {
      el.innerHTML = `<div class="banner bad">${partial.map(([dex, msg]) => `Couldn't load ${esc(Y.DEXES[dex].errorLabel || Y.DEXES[dex].label)} (${esc(msg)})`).join('; ')}. Other DEXes are shown; try Refresh.</div>`;
    } else el.innerHTML = '';
  }

  function renderSummary() {
    const all = state.positions;
    const shown = all.filter(passes);
    const total = all.reduce((s, p) => s + p.claimUsd, 0);
    const shownTotal = shown.reduce((s, p) => s + p.claimUsd, 0);
    const value = shown.reduce((s, p) => s + p.value, 0);
    let wSum = 0, wVal = 0;
    for (const p of shown) if (p.estApr != null) { wSum += p.estApr * p.value; wVal += p.value; }
    const avgApr = wVal > 0 ? wSum / wVal : null;
    const perDay = avgApr != null ? (value * avgApr) / 100 / 365 : null;
    const filtered = shown.length !== all.length;
    const walletsWithPos = new Set(all.map((p) => p.owner)).size;
    const errs = all.filter((p) => p.feeError).length;
    // Net over the shown positions that have one (9mm, Switch and LibertySwap on PulseChain so far).
    const withNet = shown.filter((p) => p.netUsd != null);
    const net = withNet.reduce((s, p) => s + p.netUsd, 0);
    const netTip = 'Net against holding: fees earned plus impermanent loss, summed over '
      + (withNet.length === shown.length ? 'these positions.' : `the ${withNet.length} of ${shown.length} positions it can be worked out for (9mm, Switch and LibertySwap on PulseChain so far).`)
      + ' Click a row\'s Net for the working.';

    $('summary').className = 'panel summary' + (state.loading ? ' loading' : '');
    $('summary').innerHTML = `
      <div>
        <div class="claim-label">Claimable now</div>
        <div class="claim-total">${state.updatedAt || !state.loading ? fmtUsd(total) : '…'}</div>
        <div class="claim-sub">${all.length} position${all.length === 1 ? '' : 's'} in ${walletsWithPos} wallet${walletsWithPos === 1 ? '' : 's'}${filtered ? ` · <b style="color:var(--gold)">${fmtUsd(shownTotal)}</b> in current filter` : ''}${errs ? ` · <span class="err">${errs} fee read${errs === 1 ? '' : 's'} failed</span>` : ''}</div>
      </div>
      <div class="stats">
        <div class="stat"><div class="k">LP value${filtered ? ' (shown)' : ''}</div><div class="v">${fmtUsd(value)}</div></div>
        <div class="stat" title="${esc(netTip)}"><div class="k">Net vs holding</div><div class="v ${withNet.length ? signCls(net) : ''}">${withNet.length ? fmtSigned(net) : '—'}</div>${withNet.length && withNet.length < shown.length ? `<div class="s">${withNet.length} of ${shown.length} positions</div>` : ''}</div>
        <div class="stat"><div class="k">Avg est. APR</div><div class="v">${fmtPct(avgApr)}</div></div>
        <div class="stat"><div class="k">Est. fees / day</div><div class="v">${perDay == null ? '—' : fmtUsd(perDay)}</div></div>
      </div>
      <div class="refresh">
        <button class="btn" id="refreshBtn" type="button" ${state.loading ? 'disabled' : ''}>
          <svg class="spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
          ${state.loading ? 'Refreshing' : 'Refresh'}
        </button>
        <div class="updated" id="updatedAt">Updated ${ago(state.updatedAt)}</div>
      </div>`;
    $('refreshBtn').addEventListener('click', refresh);
  }

  function renderChips() {
    const totals = {};
    for (const p of state.positions) totals[p.owner] = (totals[p.owner] || 0) + p.claimUsd;
    const f = state.prefs;
    $('maskBtn').textContent = f.mask ? 'Show addresses' : 'Hide addresses';
    if (!state.wallets.length) {
      $('chips').innerHTML = '<div class="meta">No wallets yet. Add one above, or connect a wallet and track it.</div>';
      return;
    }
    $('chips').innerHTML = state.wallets.map((w, i) => {
      const on = f.wallet === w.address;
      const label = w.label || (f.mask ? 'Wallet ' + (i + 1) : '');
      return `<div class="chip${on ? ' on' : ''}" data-act="filterWallet" data-addr="${w.address}" title="${on ? 'Show all wallets' : 'Show only this wallet'}">
        ${label ? `<span class="nm">${esc(label)}</span>` : ''}
        ${f.mask ? '' : `<span class="ad mono">${shortAddr(w.address)}</span>`}
        ${isMine(w.address) ? '<span class="me">CONNECTED</span>' : ''}
        <span class="cv">${state.updatedAt ? fmtUsd(totals[w.address] || 0) : ''}</span>
        <button class="ic" type="button" data-act="rename" data-addr="${w.address}" title="Rename" aria-label="Rename">✎</button>
        <button class="ic" type="button" data-act="remove" data-addr="${w.address}" title="Stop tracking" aria-label="Stop tracking">×</button>
      </div>`;
    }).join('');
  }

  function renderControls() {
    const f = state.prefs;
    $('byPairChk').checked = f.byPair;
    $('sortSel').value = f.sort;
    $('dirBtn').textContent = f.dir === 'desc' ? '↓ High first' : '↑ Low first';
    if (document.activeElement !== $('qInput')) $('qInput').value = f.q;
    $('dexSel').value = f.dex;
    $('chainSel').value = f.chain;
    $('inRangeChk').checked = f.inRange;
    if (document.activeElement !== $('minClaim')) $('minClaim').value = f.minClaim || '';
  }

  function th(label, key, cls = '') {
    const f = state.prefs;
    const sorted = f.sort === key;
    const arrow = sorted ? (f.dir === 'desc' ? ' ↓' : ' ↑') : '';
    return key
      ? `<button type="button" class="th ${cls}${sorted ? ' sorted' : ''}" data-act="sort" data-key="${key}">${label}${arrow}</button>`
      : `<div class="th nosort ${cls}">${label}</div>`;
  }

  function claimCell(x) {
    if (x.feeError && !x.claimUsd) return `<div class="err" title="${esc(x.feeError)}">fee read failed</div>`;
    return `<div class="claim-usd">${fmtUsd(x.claimUsd)}</div>
      <div class="claim-tok"><span>${fmtAmt(x.fee0)} ${esc(x.token0.symbol)}</span> + <span>${fmtAmt(x.fee1)} ${esc(x.token1.symbol)}</span></div>`;
  }

  function aprTip(p) {
    let t = "This position's share of the pool's fees yesterday, annualised. Blank when there's no recent pool data or the estimate is implausible (over 1000%).";
    if (p.estApr > 0) {
      t += `\n\n≈${fmtPct(dailyApy(p.estApr))} APY if compounded daily with every fee going back in. `
        + "Fees that don't fit the range's ratio stay in your wallet, so the real figure sits between the two.";
    }
    return t;
  }

  /**
   * What the position holds: token amounts, and a bar splitting its value
   * between the two (all one colour when it's out of range).
   */
  function compositionHtml(p) {
    const v0 = p.amt0 * p.token0.usd, v1 = p.amt1 * p.token1.usd, tot = v0 + v1;
    const pct0 = tot > 0 ? Math.round((v0 / tot) * 100) : null;
    const split = pct0 == null ? '' : `${pct0}% ${p.token0.symbol} · ${100 - pct0}% ${p.token1.symbol} by value`;
    return `<div class="comp" title="${esc(split)}"><span>${fmtAmt(p.amt0)} <span class="c0">${esc(p.token0.symbol)}</span></span> + <span>${fmtAmt(p.amt1)} <span class="c1">${esc(p.token1.symbol)}</span></span></div>`
      + (pct0 == null ? '' : `<div class="comp-bar" title="${esc(split)}"><span style="width:${pct0}%"></span></div>`);
  }

  const signCls = (v) => (v < 0 ? 'neg' : 'pos');
  const fmtSignedPct = (v) => (v < 0 ? '−' : '+') + Math.abs(v).toFixed(1) + '%';
  const fmtDate = (ts) => new Date(ts * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

  /** Why a row has no Net, for the "—" tooltip and the popover. */
  function netUnknownWhy(p) {
    if (!p.hasHistory) return "Needs the position's history, which only 9mm, Switch and LibertySwap on PulseChain provide so far.";
    if (!(p.token0.usd > 0) || !(p.token1.usd > 0)) {
      return `${!(p.token0.usd > 0) ? p.token0.symbol : p.token1.symbol} has no price, so what holding would be worth can't be worked out.`;
    }
    return "The position's history couldn't be read (or its price when this wallet received it), so it can't be compared with holding.";
  }

  /**
   * Net against holding, with the impermanent loss written out under it. The
   * whole cell opens a popover with the working (openNetPop).
   */
  function netCell(p) {
    const h = p.hist;
    if (!h) return `<span class="dim" title="${esc(netUnknownWhy(p))}">—</span>`;
    return `<button type="button" class="net-cell" data-act="net" data-uid="${esc(p.uid)}" aria-haspopup="dialog" title="How this is worked out">`
      + `<span class="il ${h.netUsd == null ? '' : signCls(h.netUsd)}">${h.netUsd == null ? '—' : fmtSigned(h.netUsd)}</span>`
      + `<span class="claim-tok il-net">IL <span class="${signCls(h.ilTotalUsd)}">${fmtSigned(h.ilTotalUsd)}</span>`
      + `${h.ilPct == null ? '' : ` <span class="il-pct">${fmtSignedPct(h.ilPct)}</span>`}</span>`
      + '</button>';
  }

  function closeNetPop() {
    const el = $('netPop');
    if (el) el.remove();
    state.netPopUid = null;
  }

  function openNetPop(anchor, p) {
    closeNetPop();
    const h = p.hist, s0 = p.token0.symbol, s1 = p.token1.symbol;
    const toks = (a, b) => `${fmtAmt(a)} ${esc(s0)} + ${fmtAmt(b)} ${esc(s1)}`;
    // One line of the sum: operator, label with a note under it, amount.
    const row = (op, k, v, sub, cls = '') => `<div class="kv pop-row${cls}"><span class="op">${op}</span>`
      + `<span class="k">${k}${sub ? `<span class="pop-sub">${sub}</span>` : ''}</span><span class="v">${v}</span></div>`;
    const signed = (v) => `<span class="${signCls(v)}">${fmtSigned(v)}</span>`;
    const g = pairGroupOf(p), n = g ? g.positions.length : 1;
    const pct = h.ilPct == null ? '' : ` <span class="il-pct">${fmtSignedPct(h.ilPct)}</span>`;
    const pop = document.createElement('div');
    pop.className = 'pop';
    pop.id = 'netPop';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', 'Net against holding');
    pop.innerHTML = `
      <div class="pop-h">${esc(s0)} / ${esc(s1)} <span class="pop-dim">#${esc(p.id)} · ${esc(p.dexLabel)} · ${esc(walletName(p.owner))}</span></div>
      <div class="pop-note">How this position has done against simply keeping the tokens that went into it, since ${fmtDate(h.since)} (${h.received ? 'when this wallet received it' : 'when it was opened'}).</div>
      ${row('', 'Value in the pool now', fmtUsd(p.value), toks(p.amt0, p.amt1))}
      ${row('−', 'Value if you had held instead', fmtUsd(h.heldUsd), toks(h.held0, h.held1) + ': what went in, kept in the wallet')}
      ${h.withdrawals
        ? row('+', `IL already taken out`, signed(h.realisedUsd), `on ${h.withdrawals} withdrawal${h.withdrawals > 1 ? 's' : ''} (${toks(h.out0, h.out1)} came out)`)
        : ''}
      ${row('=', 'IL (impermanent loss)', signed(h.ilTotalUsd) + pct, h.ilPct == null ? '' : '% of everything that went in', ' pop-strong')}
      ${h.earnedUsd == null
        ? row('+', 'Fees earned', '—', "this position's unclaimed fees couldn't be read")
        : row('+', 'Fees earned', signed(h.earnedUsd), toks(h.earned0, h.earned1) + ', collected and unclaimed')}
      ${row('=', 'Net against holding', h.netUsd == null ? '—' : signed(h.netUsd), 'what providing liquidity has made you, over just holding', ' pop-total')}
      ${n > 1 && g.netUsd != null ? row('', `${n === 2 ? 'Both' : `All ${n}`} ${esc(s0)}/${esc(s1)} positions here`, signed(g.netUsd), `net against holding, ${esc(walletName(p.owner))} on ${esc(p.dexLabel)}`) : ''}
      <div class="pop-note"><b>IL</b> is what the pool's rebalancing has cost as the price moved: it sells the token that's rising for the one that's falling. It's "impermanent" because it shrinks if the price comes back, and becomes real when you withdraw.</div>
      <div class="pop-note">"If you had held" counts ${h.received ? 'what the position held when it arrived' : 'the tokens it was opened with'}, plus every add (compounded fees included), less the share taken out with each withdrawal. Both values use the pool's current price; fees use market prices.</div>`;
    document.body.appendChild(pop);
    const r = anchor.getBoundingClientRect(), w = pop.offsetWidth, ht = pop.offsetHeight;
    const left = Math.max(8, Math.min(r.right - w, innerWidth - w - 8));
    let top = r.bottom + 6;
    if (top + ht > innerHeight - 8 && r.top - ht - 6 > 8) top = r.top - ht - 6;
    pop.style.left = left + scrollX + 'px';
    pop.style.top = top + scrollY + 'px';
    state.netPopUid = p.uid;
  }

  function renderList() {
    closeNetPop(); // its row is about to be replaced
    const el = $('list');
    if (!state.wallets.length) {
      el.innerHTML = `<div class="empty">Add the wallets you provide V3 liquidity from, on PulseChain or Ethereum.<br>They'll be remembered in this browser, and fees reload each time you open the page.</div>`;
      return;
    }
    if (state.loading && !state.updatedAt) { el.innerHTML = '<div class="empty">Loading positions…</div>'; return; }
    if (!state.positions.length) {
      el.innerHTML = state.updatedAt ? '<div class="empty">No open V3 positions in these wallets on the supported DEXes.</div>' : '';
      return;
    }
    renderPositions(el);
  }

  function renderPositions(el) {
    const rows = state.positions.filter(passes).sort(sorter('position'));
    // TARGET marks where by-pair compounding sends a pair's fees; meaningless with it off.
    const targets = new Set(state.prefs.byPair ? state.groups.filter((g) => g.target && g.positions.length > 1).map((g) => g.target.uid) : []);
    el.innerHTML = `<div class="tbl pos">
      <div class="thead"><div class="tr">
        ${th('Pair', 'pair')}${th('Wallet', 'wallet')}${th('Range', '')}${th('Value', 'value', 'num')}${th('Est. APR', 'apr', 'num')}${th('Pool APR', 'poolApr', 'num')}${th('Net', 'net', 'num')}${th('Claimable', 'claimable', 'num')}${th('', '', 'num')}
      </div></div>
      <div class="tbody">${rows.map((p) => {
        const cg = actionGroup(p, 'compound'), chk = canCompound(cg), add = addOffer(p);
        const col = canCompound(actionGroup(p, 'collect'));
        const busy = state.running, st = state.status[p.uid];
        const others = cg.positions.length - 1;
        const compoundTip = chk.ok
          ? (state.prefs.byPair && others > 0
            ? `Collect fees from all ${cg.positions.length} ${p.token0.symbol}/${p.token1.symbol} positions and add them to #${cg.target.id} (highest est. APR)`
            : state.prefs.byPair ? `Collect this position's fees and add them to #${cg.target.id}` : "Collect this position's fees and add them back into it")
          : chk.why;
        return `<div class="tr">
        <div class="td wide">
          <div class="pair">${esc(p.token0.symbol)} / ${esc(p.token1.symbol)}${targets.has(p.uid) ? '<span class="target-tag" title="Highest est. APR of this pair in this wallet: compounding goes here">TARGET</span>' : ''}</div>
          <div class="meta"><span class="chain-tag ${esc(p.chain)}">${esc(Y.chainOf(p.chain).native)}</span>${esc(p.dexLabel)} · ${feePct(p.feeTier)} · #${esc(p.id)}</div>
          ${compositionHtml(p)}
        </div>
        <div class="td span2" data-l="Wallet">${esc(walletName(p.owner))}</div>
        <div class="td end" data-l="Range"><span class="rng ${p.inRange ? 'in' : 'out'}">● ${p.inRange ? 'In range' : 'Out'}</span></div>
        <div class="td num" data-l="Value">${fmtUsd(p.value)}</div>
        <div class="td num" data-l="Est. APR" title="${esc(aprTip(p))}">${fmtPct(p.estApr)}</div>
        <div class="td num" data-l="Pool APR" title="Pool fees yesterday / pool TVL, annualised">${fmtPct(p.poolApr)}</div>
        <div class="td num" data-l="Net">${netCell(p)}</div>
        <div class="td num span2" data-l="Claimable">${claimCell(p)}</div>
        <div class="td wide"><div class="actions">
          <button class="btn small primary" type="button" data-act="compound" data-uid="${esc(p.uid)}" ${chk.ok && !busy ? '' : 'disabled'} title="${esc(compoundTip)}">Compound${state.prefs.byPair && others > 0 ? ` <span class="grp-n">×${others + 1}</span>` : ''}</button>
          <button class="btn small" type="button" data-act="collect" data-uid="${esc(p.uid)}" ${col.canCollect && !busy ? '' : 'disabled'} title="${esc(col.canCollect ? "Collect this position's fees to your wallet" : col.why)}">Collect</button>
          <button class="btn small add" type="button" data-act="add" data-uid="${esc(p.uid)}" ${add.ok && !busy ? '' : 'disabled'} title="${esc(add.ok ? addTip(add) : add.why)}">Add${add.ok && add.usd != null ? ' ' + fmtUsdShort(add.usd) : ''}</button>
          <button class="btn small" type="button" data-act="send" data-uid="${esc(p.uid)}" ${isMine(p.owner) && !busy ? '' : 'disabled'} title="${isMine(p.owner) ? 'Send this position (its NFT) to another address' : 'Connect this wallet to send its positions'}">Send</button>
        </div></div>
        ${isMine(p.owner) ? canAddLine(add) : ''}
        ${st ? `<div class="status ${st.kind || ''}">${st.html}</div>` : ''}
      </div>`;
      }).join('') || '<div class="empty">Nothing matches these filters.</div>'}</div>
      ${footer(rows)}
    </div>`;
  }

  /** A one-position group: the unit for Collect, and for Compound with by-pair off. */
  function soloGroup(p) {
    return {
      key: 'pos|' + p.uid, dex: p.dex, dexLabel: p.dexLabel, nfpm: p.nfpm, chain: p.chain, chainName: p.chainName,
      owner: p.owner, token0: p.token0, token1: p.token1, positions: [p], target: p,
      claimUsd: p.claimUsd, value: p.value, fee0: p.fee0, fee1: p.fee1, hasFeeError: !!p.feeError,
    };
  }
  const pairGroupOf = (p) => state.groups.find((g) => g.positions.some((q) => q.uid === p.uid));

  /**
   * The group a row's button acts on, with its status shown on that row.
   * Compound with "Compound by pair" on: every position of the pair (same
   * wallet and DEX) into the pair's best in-range position. Otherwise, and
   * always for Collect: just this position (compounding back into itself).
   */
  function actionGroup(p, mode) {
    const g = mode === 'compound' && state.prefs.byPair ? (pairGroupOf(p) || soloGroup(p)) : soloGroup(p);
    return { ...g, statusKey: p.uid };
  }

  /** What "Compound all shown" would run: one per pair with by-pair on, else one per row. */
  function compoundAllTargets(rows) {
    const out = [], seen = new Set();
    for (const p of rows) {
      const g = actionGroup(p, 'compound');
      if (seen.has(g.key) || !canCompound(g).ok) continue;
      seen.add(g.key);
      // With by-pair on, report on the target's row, which is what gets compounded into.
      out.push(state.prefs.byPair ? { ...g, statusKey: g.target.uid } : g);
    }
    return out;
  }

  function footer(rows) {
    const eligible = compoundAllTargets(rows);
    const f = state.prefs;
    return `<div class="foot">
      <span>${state.account ? `${eligible.length} ${f.byPair ? 'pair' : 'position'}${eligible.length === 1 ? '' : 's'} ready to compound from the connected wallet.` : 'Connect a wallet to collect or compound. Only positions owned by the connected wallet can be.'}
        Compound by pair ${f.byPair ? 'on' : 'off'} · slippage ${(f.slippageBps / 100).toFixed(2)}% · approvals ${f.approve === 'exact' ? 'exact amount' : 'unlimited'} · Collect pays out ${f.unwrapNative ? 'PLS / ETH' : 'WPLS / WETH'}.</span>
      <button class="btn small primary" type="button" data-act="compoundAll" ${eligible.length > 1 && !state.running ? '' : 'disabled'}>Compound all shown (${eligible.length})</button>
    </div>`;
  }

  function canCompound(g) {
    if (!state.account) return { ok: false, canCollect: false, why: 'Connect this wallet to compound' };
    if (g.owner !== state.account) return { ok: false, canCollect: false, why: 'Connect this wallet to compound' };
    if (g.hasFeeError) return { ok: false, canCollect: false, why: 'Fee read failed; refresh first' };
    if (!(g.fee0 > 0 || g.fee1 > 0)) return { ok: false, canCollect: false, why: 'Nothing to claim' };
    if (!g.target) return { ok: false, canCollect: true, why: 'No in-range position of this pair to compound into; turn off Compound by pair to compound a position into itself' };
    return { ok: true, canCollect: true };
  }

  // Smallest Add worth offering, in dollars: below that the gas costs more than goes in.
  const MIN_ADD_USD = 1;
  /**
   * Add: put the connected wallet's own tokens into a position. Its own
   * button on every row, next to Compound, whatever the fees (Gavin,
   * 2026-10-31: offering it only with nothing to claim meant it never showed,
   * since any swap earns fees; hidden when unfundable left him guessing why).
   * Enabled when the wallet holds enough of the pair's tokens to fit the range
   * at the most recent price (native counts for a WPLS/WETH side, above the
   * reserve); otherwise disabled with the reason. Unclaimed fees stay where
   * they are. With by-pair on it goes into the pair's target, so only that
   * row's is enabled; with it off each position takes its own, out of range
   * too (one token only). No swaps. Returns { ok: true, ... } with the most
   * that fits, or { ok: false, why }.
   */
  function addOffer(p, { direct = false } = {}) {
    const acct = state.account, f = state.funds, [s0, s1] = sideNames(p);
    if (!acct || p.owner !== acct) return { ok: false, why: 'Connect this wallet to add to its positions' };
    const target = state.prefs.byPair && !direct ? actionGroup(p, 'compound').target : p;
    if (!target) return { ok: false, short: `Compound by pair is on and no ${s0}/${s1} position is in range`, why: `No in-range ${s0}/${s1} position to add to; turn off Compound by pair to add to this one` };
    if (target.uid !== p.uid) return { ok: false, short: `Compound by pair is on, so adds go to #${target.id}`, why: `With Compound by pair on, adding to ${s0}/${s1} goes to #${target.id} (highest est. APR); turn it off to add to this one` };
    if (!f || f.account !== acct) return { ok: false, why: "Reading your wallet's balances…" };
    const c = f.byChain[p.chain];
    if (!c) return { ok: false, why: `Couldn't read your wallet's balances${f.failed[p.chain] ? ` (${f.failed[p.chain]})` : ''}; try Refresh` };
    const chain = Y.chainOf(p.chain), plan = walletPlan(p, c), x = Y.topUpAt(plan, 1);
    if (plan.gasShort > 0n) {
      return { ok: false, why: `Your wallet is ${fmtAmt(Number(plan.gasShort) / 1e18)} ${chain.native} short of what an add needs for gas and the reserve, counting ${wrapperNames(p.chain)} that could be unwrapped` };
    }
    if (x.n0 === 0n && x.n1 === 0n) {
      // Which side is missing. A wrapped side counts native above the reserve and the other wrappers.
      const lacks = (i) => (plan.wraps[i] ? `${nativeForms(p.chain)} above the ${chain.native} kept for gas` : i === 0 ? s0 : s1);
      if (!p.inRange) {
        const i = p.tick < p.tickLower ? 0 : 1;
        return { ok: false, why: `Out of range, so this position takes only ${i === 0 ? s0 : s1}, and your wallet has no ${lacks(i)}` };
      }
      const miss = [0, 1].filter((i) => (i === 0 ? plan.avail0 : plan.avail1) === 0n);
      return { ok: false, why: `In range, so this position needs both ${s0} and ${s1}; your wallet has no ${miss.map(lacks).join(' and no ') || 'usable amount of either'}. Nothing is swapped.` };
    }
    const a0 = Y.toUnits(x.n0, p.token0.decimals), a1 = Y.toUnits(x.n1, p.token1.decimals);
    // A token with no price can't be held to the minimum; it still needs some amount to fit.
    const priced = p.token0.usd > 0 && p.token1.usd > 0;
    const usd = a0 * p.token0.usd + a1 * p.token1.usd;
    if (priced && usd < MIN_ADD_USD) {
      const lim = plan.limit == null ? '' : `, limited by the ${plan.limit === 0 ? s0 : s1} you hold`;
      return { ok: false, why: `The most your wallet's ${s0} and ${s1} could add here is ${fmtUsd(usd)}${lim}, under the $${MIN_ADD_USD} minimum` };
    }
    return { ok: true, target, a0, a1, usd: priced ? usd : null, plan, x, limit: plan.limit == null ? null : plan.limit === 0 ? s0 : s1 };
  }

  /** The two symbols, with a short address where they are the same: HEX/HEX is a PulseChain and a bridged HEX. */
  function sideNames(p) {
    const same = p.token0.symbol === p.token1.symbol;
    return [p.token0, p.token1].map((t) => (same ? `${t.symbol} (${shortAddr(t.address)})` : t.symbol));
  }

  /** "PLS, WPLS or native WETH": everything that can become the native coin 1:1. */
  const nativeForms = (key) => { const c = Y.chainOf(key), l = [c.native, ...c.wrappers.map((w) => w.name)]; return l.slice(0, -1).join(', ') + ' or ' + l[l.length - 1]; };
  const wrapperNames = (key) => Y.chainOf(key).wrappers.map((w) => w.name).join(' and ');

  /**
   * A position's top-up plan from wallet balances { tokens, native, price }: the
   * pair's own tokens, plus, for a WPLS/WETH/native WETH side, spare native and
   * the chain's other wrappers, which convert 1:1 through their own contracts.
   */
  function walletPlan(p, bal, { fee0 = 0n, fee1 = 0n, compoundGas = COMPOUND_GAS, wrapGas = WRAP_GAS } = {}) {
    const addrs = [p.token0.address, p.token1.address], ws = addrs.map((a) => Y.wrapperOf(p.chain, a));
    const others = Y.chainOf(p.chain).wrappers.filter((w) => !addrs.includes(w.address) && bal.tokens[w.address] > 0n)
      .map((w) => ({ address: w.address, name: w.name, amount: bal.tokens[w.address] }));
    const wraps = ws.map(Boolean);
    const steps = others.length + (wraps[0] || wraps[1] ? 1 : 0) + (wraps[0] && wraps[1] ? 1 : 0);
    return Y.topUpPlan({ sqrtPriceX96: p.sqrtPrice, tick: p.tick, tickLower: p.tickLower, tickUpper: p.tickUpper, fee0, fee1,
      wallet0: bal.tokens[addrs[0]] || 0n, wallet1: bal.tokens[addrs[1]] || 0n,
      native: nativeRoom(bal.native, bal.price, compoundGas, wrapGas, steps), wraps, others, addrs, names: ws.map((w) => (w ? w.name : '')) });
  }

  /** The conversions an add needs first, in words: ["wraps 1,200 PLS to WPLS", ...]. Plain text. */
  function conversionWords(chainKey, x) {
    const nat = Y.chainOf(chainKey).native, u = (raw) => fmtAmt(Number(raw) / 1e18);
    return x.unwraps.map((c) => `unwraps ${u(c.amount)} ${c.name} to ${nat}`)
      .concat(x.deposits.map((c) => `wraps ${u(c.amount)} ${nat} to ${c.name}`));
  }

  /** Where a wrapped side's amount comes from beyond that token itself: "5,000 of it from PLS". */
  function sourceWords(p, x) {
    const nat = Y.chainOf(p.chain).native, out = [];
    [x.s0, x.s1].forEach((s) => { if (s.fromNative > 0n) out.push(`${fmtAmt(Number(s.fromNative) / 1e18)} from ${nat}`); });
    if (x.s0.fromOther + x.s1.fromOther > 0n) {
      const names = x.unwraps.map((c) => c.name).join(' and ');
      out.push(`${fmtAmt(Number(x.s0.fromOther + x.s1.fromOther) / 1e18)} from ${names}`);
    }
    return out;
  }

  function addTip(a) {
    const p = a.target, conv = conversionWords(p.chain, a.x);
    return `Add up to ${fmtAmt(a.a0)} ${p.token0.symbol} + ${fmtAmt(a.a1)} ${p.token1.symbol}`
      + `${a.usd == null ? '' : ` (${fmtUsd(a.usd)})`} from your wallet to #${p.id}`
      + `${conv.length ? `. First it ${conv.join(', then ')}` : ''}. You choose how much on the next screen; nothing is swapped.`;
  }

  /** Under each of the connected wallet's rows: what Add could put in, or why not. */
  function canAddLine(a) {
    if (!a.ok) return `<div class="can-add none">Add: ${esc(a.short || a.why)}</div>`;
    const p = a.target, from = sourceWords(p, a.x);
    const part = (v, t) => (v > 0 ? `<b>${fmtAmt(v)}</b> ${esc(t.symbol)}` : '');
    return `<div class="can-add"><span class="ca-k">Your wallet can add</span> ${a.usd == null ? '' : `<b class="ca-usd">${fmtUsd(a.usd)}</b>: `}`
      + `${[part(a.a0, p.token0), part(a.a1, p.token1)].filter(Boolean).join(' + ')}`
      + `${from.length ? ` <span class="ca-src">(${esc(from.join(', '))})</span>` : ''}`
      + `${a.limit ? ` <span class="ca-lim">· ${esc(a.limit)} runs out first</span>` : ''}</div>`;
  }

  // ---------- recommendations ----------
  // Where to go to move or open a position: this page can't do either.
  const DEX_APP = { '9mm': 'https://app.9mm.pro', lbs: 'https://pool.libertyswap.finance', switch: 'https://switch.win',
    univ3: 'https://app.uniswap.org', watergun: 'https://watergun.pro' };
  // 9mm's add page takes a pool (both tokens and the tier filled in) or a
  // position (its range too), but no range of its own: read from its code,
  // 2026-12-28. The others have no such link we know of.
  const addUrl = (dex, poolId, intoId) => (dex !== '9mm' ? DEX_APP[dex] : intoId ? `${DEX_APP[dex]}/positions/${intoId}/add` : `${DEX_APP[dex]}/pools/${poolId}/add`);
  const listUrl = (dex) => (dex === '9mm' ? DEX_APP[dex] + '/positions' : DEX_APP[dex]);
  const pairText = (p) => `${p.token0.symbol}/${p.token1.symbol}`;
  const tokenUsd = (p, raw0, raw1) => Y.toUnits(raw0, p.token0.decimals) * p.token0.usd + Y.toUnits(raw1, p.token1.decimals) * p.token1.usd;

  /** What `usd` more in position p would earn, from its pool's last 7 days. Null when unknown or implausible. */
  function earnMore(p, usd) {
    const pool = state.book && state.book.pools[p.poolId.toLowerCase()], px = pool && I.pricing(pool, state.book.tokens);
    const own = pool ? I.liquidityOf(I.ownActive(pool, state.positions, p.owner)) : 0;
    const e = px && usd > 0 ? I.earning(pool, px, p.tickLower, p.tickUpper, usd, own) : null;
    if (!e) return null;
    const apr = (e.d7 * 365 / usd) * 100;
    return apr > I.RULES.maxApr ? null : { year: e.d7 * 365, apr };
  }

  /**
   * What the connected wallet could put to work, best first. Each is worked out
   * as if it were the only one done:
   *  - topup: a pair whose fees are lopsided for its range, where the wallet
   *    holds the missing side, so the leftover fees go in too;
   *  - collect: fees stuck on a pair with no position in range, which fit
   *    another of the wallet's positions;
   *  - add: the wallet's own tokens into whichever position of a pair pays most,
   *    counting PLS, WPLS and native WETH as one;
   *  - open: a pool of two tokens it holds but has no position in.
   */
  function walletIdeas() {
    const acct = state.account, f = state.funds;
    if (!acct || !state.book || !f || f.account !== acct) return [];
    const mine = state.positions.filter((p) => p.owner === acct), out = [];
    const live = mine.filter((p) => p.inRange && f.byChain[p.chain]);
    const min = I.RULES.minIdeaUsd, worth = (e) => e && e.year >= I.RULES.minGainYear;
    const fits = (p, bal, fees) => { const plan = walletPlan(p, bal, fees), x = Y.topUpAt(plan, 1); return { plan, x, usd: tokenUsd(p, x.n0, x.n1) }; };

    const topped = new Set();
    for (const g of state.groups) {
      if (g.owner !== acct || g.hasFeeError || !g.target || g.claimUsd < min || !f.byChain[g.chain]) continue;
      const sum = (k) => g.positions.reduce((s, p) => s + p[k], 0n), fees = { fee0: sum('fee0Raw'), fee1: sum('fee1Raw') };
      const t = g.target, a = fits(t, f.byChain[g.chain], fees), base = Y.topUpAt(a.plan, 0);
      const inBase = tokenUsd(t, base.n0, base.n1), inMax = tokenUsd(t, a.x.s0.fromFees, a.x.s1.fromFees);
      const saved = inMax - inBase, e = earnMore(t, a.usd);
      if (saved < Math.max(min, g.claimUsd * 0.2) || !worth(e)) continue;
      topped.add(I.pairKeyOf(t));
      out.push({ kind: 'topup', key: 'topup|' + g.key, p: t, usd: a.usd, x: a.x, claim: g.claimUsd, alone: inBase, fromWallet: a.usd - inMax, count: g.positions.length, ...e });
    }

    for (const g of state.groups) {
      if (g.owner !== acct || g.hasFeeError || g.target || g.claimUsd < min || !f.byChain[g.chain]) continue;
      const c = f.byChain[g.chain], tokens = { ...c.tokens };
      for (const p of g.positions) {
        tokens[p.token0.address] = (tokens[p.token0.address] || 0n) + p.fee0Raw;
        tokens[p.token1.address] = (tokens[p.token1.address] || 0n) + p.fee1Raw;
      }
      let best = null;
      for (const p of live) {
        if (p.chain !== g.chain) continue;
        const extra = fits(p, { ...c, tokens }).usd - fits(p, c).usd, e = extra >= min ? earnMore(p, extra) : null;
        if (worth(e) && (!best || e.year > best.year)) best = { p, usd: extra, ...e };
      }
      if (best) out.push({ kind: 'collect', key: 'collect|' + g.key, g, claim: g.claimUsd, ...best });
    }

    const adds = {};
    for (const p of live) {
      const a = fits(p, f.byChain[p.chain]), e = a.usd >= min ? earnMore(p, a.usd) : null, key = I.pairKeyOf(p);
      if (!worth(e) || topped.has(key)) continue;
      if (!adds[key] || e.year > adds[key].year) adds[key] = { kind: 'add', key: 'add|' + p.uid, p, usd: a.usd, x: a.x, plan: a.plan, ...e };
    }
    for (const a of Object.values(adds)) {
      // The wallet's other in-range positions of the pair, for "pays more than".
      a.others = live.filter((q) => q.uid !== a.p.uid && I.pairKeyOf(q) === I.pairKeyOf(a.p)).map((q) => ({ q, e: earnMore(q, a.usd) })).filter((o) => o.e);
      out.push(a);
    }

    const np = state.newPools;
    if (np && np.account === acct) {
      const native = nativeRoom(np.bal.native, np.bal.price, COMPOUND_GAS, WRAP_GAS, 2);
      const held = (key, addr) => {
        const t = np.tokens[key + '|' + addr];
        const raw = !Y.wrapperOf(key, addr) ? np.bal.tokens[addr] || 0n
          : Y.chainOf(key).wrappers.reduce((s, w) => s + (np.bal.tokens[w.address] || 0n), native);
        return t && raw > 0n ? Y.toUnits(raw, t.decimals) * t.usd : 0;
      };
      const ideas = I.newPoolIdeas({ pools: np.pools, tokens: np.tokens, held, have: new Set(mine.map(I.pairKeyOf)) });
      let shown = 0;
      for (const x of ideas) {
        const key = 'open|' + x.pool.id;
        if (isHidden(key, x.gainYear) || ++shown <= 3) out.push({ kind: 'open', key, year: x.gainYear, ...x });
      }
    }
    return out.sort((a, b) => b.year - a.year);
  }

  const badge = (cls, text) => `<span class="idea-tag ${cls}">${text}</span>`;
  const poolName = (dex, fee) => `${esc(Y.DEXES[dex].label)} ${feePct(fee)}`;
  const outLink = (url, text) => `<a class="btn small" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${text} ↗</a>`;
  const poolLink = (pool) => `<a href="${esc(Y.chainOf(pool.chain).explorerTx.replace(/tx\/$/, 'address/') + pool.id)}" target="_blank" rel="noopener noreferrer" class="mono">${esc(shortAddr(pool.id))}</a>`;
  const hideBtn = (key, gain) => (isHidden(key, gain)
    ? `<button class="idea-hide" type="button" data-act="ideaUnhide" data-key="${esc(key)}">Unhide</button>`
    : `<button class="idea-hide" type="button" data-act="ideaHide" data-key="${esc(key)}" data-gain="${gain == null ? '' : gain}" title="${gain == null ? 'Hide this' : 'Hide this. It comes back if it becomes worth twice as much.'}">Hide</button>`);
  /**
   * One line per idea, opened for the reasoning. `act` is the button; with
   * `late` it needs the reasoning first (a range to copy, a pool to look at),
   * so it shows only once opened.
   */
  function ideaRow({ tag, title, why, gain, sub, act, key, id, late }) {
    const st = key && state.status[key], open = !!state.ideasOpen['row|' + id];
    const toggle = `<button class="${late ? 'btn small' : 'idea-hide'}" type="button" data-act="ideasOpen" data-sec="${esc('row|' + id)}" aria-expanded="${open}">${open ? 'Close' : 'Details'}</button>`;
    return `<div class="idea"><div class="idea-h">${tag} ${title}</div>
      <div class="idea-gain"><b>+${fmtUsd(gain)}</b> a year</div>
      <div class="idea-act">${late ? '' : act}${toggle}${hideBtn(id, gain)}</div>
      ${open ? `<div class="idea-why">${sub}. ${why}${late ? `<div class="idea-links">${act}</div>` : ''}</div>` : ''}${st && state.running ? `<div class="status ${st.kind || ''}">${st.html}</div>` : ''}</div>`;
  }

  function walletIdeaRow(i) {
    const busy = state.running ? 'disabled' : '';
    const btn = (act, text) => `<button class="btn small primary" type="button" data-act="${act}" data-idea="${esc(i.key)}" ${busy}>${text}</button>`;
    if (i.kind === 'open') {
      const [a, b] = [i.pool.token0, i.pool.token1].map((x) => { const k = I.known(i.pool.chain, x); return esc(k.symbol) + (k.bridged ? ' <span class="dim">(from Ethereum)</span>' : ''); });
      return ideaRow({ id: i.key, late: true, tag: badge('open', 'New pool'), title: `${a}/${b} on ${poolName(i.pool.dex, i.pool.fee)}`, gain: i.year, sub: `${fmtPct(i.apr)} pool average`,
        why: `You hold both tokens, enough for about <b>${fmtUsd(i.usd)}</b> split evenly, and have no position in this pair. The pool holds ${fmtUsd(i.tvl)} (${poolLink(i.pool)}). What you'd earn depends on the range you pick.`,
        act: outLink(addUrl(i.pool.dex, i.pool.id), 'Open on ' + esc(Y.DEXES[i.pool.dex].label)) });
    }
    const p = i.p, where = `${esc(pairText(p))} <span class="dim">#${esc(p.id)} · ${poolName(p.dex, p.feeTier)}</span>`;
    const sub = `${fmtPct(i.apr)} APR`, conv = i.x ? sourceWords(p, i.x) : [];
    const convNote = conv.length ? ` Counts ${esc(conv.join(', '))}, converted 1:1.` : '';
    if (i.kind === 'topup') {
      return ideaRow({ id: i.key, tag: badge('comp', 'Compound'), title: `and top up ${where}`, gain: i.year, sub, key: p.uid,
        why: `On their own only <b>${fmtUsd(i.alone)}</b> of the <b>${fmtUsd(i.claim)}</b> in fees fits the range. With <b>${fmtUsd(i.fromWallet)}</b> of your own tokens beside them, <b>${fmtUsd(i.usd)}</b> goes in.${convNote}`,
        act: btn('ideaTopup', 'Compound…') });
    }
    if (i.kind === 'collect') {
      const g = i.g, n = g.positions.length;
      return ideaRow({ id: i.key, tag: badge('comp', 'Collect, then add'), title: `${esc(pairText(g))} fees into ${where}`, gain: i.year, sub, key: g.positions[0].uid,
        why: `<b>${fmtUsd(i.claim)}</b> is waiting on ${n === 1 ? `#${esc(g.positions[0].id)}, which is` : `${n} ${esc(pairText(g))} positions, all`} out of range, so it can't be compounded there. Collected, it lets <b>${fmtUsd(i.usd)}</b> more go into #${esc(p.id)}.`,
        act: btn('ideaCollect', 'Collect') });
    }
    const other = i.others.sort((a, b) => b.e.apr - a.e.apr)[0];
    const lim = i.plan.limit == null ? '' : ` ${esc(sideNames(p)[i.plan.limit])} runs out first.`;
    return ideaRow({ id: i.key, tag: badge('add', 'Add'), title: `to ${where}`, gain: i.year, sub, key: p.uid,
      why: `<b>${fmtUsd(i.usd)}</b> sitting in your wallet fits this range: ${fmtAmt(Y.toUnits(i.x.n0, p.token0.decimals))} ${esc(p.token0.symbol)} + ${fmtAmt(Y.toUnits(i.x.n1, p.token1.decimals))} ${esc(p.token1.symbol)}.${convNote}`
        + `${lim}${other ? ` It would earn ${fmtPct(i.apr)} here against ${fmtPct(other.e.apr)} in your #${esc(other.q.id)} (${esc(other.q.dexLabel)}).` : ''}`,
      act: btn('ideaAdd', 'Add…') });
  }

  /**
   * A pool range as prices, each a button that copies it, since no DEX link can
   * carry one. In token1 per token0, or the other way up for 9mm, whose add page
   * opens like that.
   */
  function rangeText(m) {
    const t = state.book.tokens, a = t[m.pool.chain + '|' + m.pool.token0], b = t[m.pool.chain + '|' + m.pool.token1];
    const price = (tick) => Math.pow(1.0001, tick) * 10 ** (a.decimals - b.decimals);
    if (m.hi - m.lo > 1000000) return 'full range';
    const flip = m.pool.dex === '9mm', ends = flip ? [1 / price(m.hi), 1 / price(m.lo)] : [price(m.lo), price(m.hi)];
    const [from, to] = ends.map((v) => {
      const n = v.toLocaleString('en-US', { maximumSignificantDigits: 6, useGrouping: false });
      return `<button class="copy-num" type="button" data-act="copyNum" data-v="${n}" title="Copy">${n}</button>`;
    });
    return `${from} to ${to} ${esc((flip ? a : b).symbol)} per ${esc((flip ? b : a).symbol)}`;
  }

  // The same position to a different place is a new idea; so is a new reason to stay.
  const moveKey = (m) => `move|${m.p.uid}|${m.pool.id}|${m.into ? m.into.id : ''}`;
  const stayKey = (s) => `stay|${s.p.uid}|${s.why}`;

  function moveRow(m) {
    const p = m.p, name = `${esc(pairText(p))} <span class="dim">#${esc(p.id)} · ${poolName(p.dex, p.feeTier)}</span>`;
    const who = state.wallets.length > 1 ? ` <span class="dim">· ${esc(walletName(p.owner))}</span>` : '';
    const dest = m.into ? `your #${esc(m.into.id)} (${poolName(m.into.dex, m.into.feeTier)})` : m.samePool ? 'a new range in the same pool' : `${poolName(m.pool.dex, m.pool.fee)}`;
    const now = m.inRange ? `Earning ${fmtPct(m.aprNow)} now` : `Out of range by ${fmtPct(Math.abs(m.distance) * 100)}, so earning nothing`;
    const range = m.into ? '' : m.inRange ? ` Keep the same range: ${rangeText(m)}.` : ` Same width around today's price: ${rangeText(m)}.`;
    const swap = m.swapUsd >= 0.01 ? ` It holds only ${esc((p.tick < p.tickLower ? p.token0 : p.token1).symbol)}, so about ${fmtUsd(m.swapUsd)} needs swapping first, or matching from your wallet.` : '';
    const unwrap = m.sameTokens || m.into ? '' : ' This pool uses a different wrapped form of the same coin, which converts 1:1.';
    const mine = m.mine ? ` You already have #${esc(m.mine.id)} there.` : '';
    const pay = m.payback < 1 ? 'less than a day' : `${Math.ceil(m.payback)} day${Math.ceil(m.payback) === 1 ? '' : 's'}`;
    return ideaRow({ id: moveKey(m), late: true, tag: badge('move', m.inRange ? 'Move' : 'Out of range'), title: `${name} → ${dest}${who}`, gain: m.gainYear, sub: `${fmtPct(m.aprNow)} → ${fmtPct(m.apr)} APR`,
      why: `<b>${fmtUsd(p.value)}</b>. ${now}; there it would have earned <b>${fmtPct(m.apr)}</b> over the last 7 days and ${fmtPct(m.apr1)} over the last 24 hours, with your money counted in (${poolLink(m.pool)}).${range}${unwrap}${mine}${swap} Moving costs ${m.cost < 0.01 ? 'under $0.01' : 'about ' + fmtUsd(m.cost)}${m.swapFee >= 0.01 ? ' (gas and the swap)' : ' in gas'}, back in ${pay}.`,
      act: outLink(listUrl(p.dex), `1. Remove on ${esc(p.dexLabel)}`) + outLink(addUrl(m.pool.dex, m.pool.id, m.into && m.into.id), `2. Add on ${esc(Y.DEXES[m.pool.dex].label)}`) });
  }

  const STAY_WHY = {
    share: 'your money would be more than half of what earns in every pool of the pair, so the estimate would mostly be you paying yourself',
    thin: `no pool of the pair holds the ${fmtUsd(I.RULES.minTvlUsd)} it takes for its fees to be steady enough to count on`,
    cost: 'swapping half of it and moving would take over 30 days to earn back',
    low: 'the pools of this pair pay too little to be worth it',
  };

  function stayWhy(s) {
    const t = s.twin;
    if (!t || (s.why !== 'own' && s.why !== 'thin')) return STAY_WHY[s.why];
    const ids = t.list.map((q) => '#' + esc(q.id)).join(', '), many = t.list.length > 1;
    if (s.why === 'thin') return `your ${ids} ${many ? 'are' : 'is'} in range, but ${STAY_WHY.thin}`;
    const part = t.share > 0.995 ? `all of that pool's fees` : `${fmtPct(t.share * 100)} of that pool's fees`;
    return `your ${ids} ${many ? 'are' : 'is'} in range and already collect${many ? '' : 's'} ${part} (${t.week < 0.01 ? 'under $0.01' : fmtUsd(t.week)} in the last 7 days), so moving this there would mostly compete with yourself`;
  }

  function renderIdeas() {
    const el = $('ideas');
    if (!state.positions.length && !state.account) { el.hidden = true; return; }
    el.hidden = false;
    const wallet = walletIdeas();
    state.walletIdeas = wallet;
    const book = state.book, wait = state.loading || state.bookLoading;
    let moves = null;
    if (book) {
      const gasUsd = (key) => (Number(book.gasPrice[key] || 0n) / 1e18) * (state.nativeUsd[key] || 0);
      moves = I.moveIdeas({ positions: state.positions.filter((p) => book.gasPrice[p.chain] != null), pools: book.pools, tokens: book.tokens, depth: book.depth, gasUsd });
    }
    const stays = moves ? moves.stays : [];
    const notes = stays.map((s) => ({ key: stayKey(s), gain: null,
      html: () => `<div>${esc(pairText(s.p))} #${esc(s.p.id)} (${fmtUsd(s.p.value)}), out by ${fmtPct(Math.abs(s.distance) * 100)}: ${stayWhy(s)}. ${hideBtn(stayKey(s), null)}</div>` }));
    // Best first, whatever kind it is.
    const ideas = [...wallet.map((i) => ({ key: i.key, gain: i.year, html: () => walletIdeaRow(i) })),
      ...(moves ? moves.moves : []).map((m) => ({ key: moveKey(m), gain: m.gainYear, html: () => moveRow(m) }))].sort((a, b) => b.gain - a.gain);
    const hid = (x) => isHidden(x.key, x.gain), list = (l) => l.map((x) => x.html()).join('');
    const live = ideas.filter((x) => !hid(x)), stay = notes.filter((x) => !hid(x)), hidden = [...ideas, ...notes].filter(hid);
    const untracked = state.account && !wallet.length && !state.positions.some((p) => isMine(p.owner));
    const say = !moves ? (state.bookError ? '' : wait ? 'Checking pools…' : 'No positions to compare.')
      : (live.length ? `${live.length} idea${live.length === 1 ? '' : 's'}` : ideas.length ? 'Nothing new right now.' : 'Nothing worth doing right now.')
        + (wait ? ' Checking again…' : !state.account ? ' Connect a wallet to check its tokens too.' : untracked ? ' Track the connected wallet above to check its tokens too.' : '');
    // Everything else is one line of links, each opening below, one at a time.
    const checked = moves ? `${moves.checked} position${moves.checked === 1 ? '' : 's'} checked against ${moves.poolCount} pools of the same tokens`
      + (moves.skipped.length ? `; ${moves.skipped.length} left out (under $${I.RULES.minMoveUsd}, no price, or a pool under a week old)` : '') + '. ' : '';
    const more = {
      notes: stay.length && [`${stay.length} not worth moving`, list(stay)],
      hidden: hidden.length && [`${hidden.length} hidden`, list(hidden)],
      how: moves && ['How this works', `<div>${checked}Estimates, not advice. They assume the last 7 days repeat, the price stays inside the range, and that each idea is the only one you do. Closing an out-of-range position makes its impermanent loss real. Pools are compared by the fees each unit of liquidity was actually paid, read from the chain, less what your own positions in the pool would lose to the new money, so a figure here can differ from the table's Est. APR.</div>`],
    };
    const cur = more[state.ideasOpen.more] ? state.ideasOpen.more : null, all = state.ideasOpen.all;
    const links = (live.length > 3 ? `<button class="idea-hide" type="button" data-act="ideasOpen" data-sec="all">${all ? 'Show fewer' : `Show all ${live.length}`}</button>` : '')
      + Object.keys(more).filter((k) => more[k]).map((k) => `<button class="idea-hide" type="button" data-act="ideasMore" data-sec="${k}" aria-expanded="${cur === k}">${more[k][0]}</button>`).join('');
    el.innerHTML = `<div class="ideas-bar"><div class="panel-title">Recommendations</div><div class="ideas-say">${say}</div><div class="ideas-links">${links}</div></div>
      ${state.bookError ? `<div class="ideas-more">Couldn't read the pools on ${esc(state.bookError)}. Try Refresh.</div>` : ''}
      ${live.length ? `<div class="ideas-list">${list(all ? live : live.slice(0, 3))}</div>` : ''}
      ${cur ? `<div class="ideas-more">${more[cur][1]}</div>` : ''}`;
  }

  // ---------- wallet connection (EIP-6963, with window.ethereum fallback) ----------
  window.addEventListener('eip6963:announceProvider', (e) => {
    const d = e.detail;
    if (!d || !d.provider || !d.info) return;
    if (state.providers.some((p) => p.info.uuid === d.info.uuid)) return;
    state.providers.push(d);
    renderConnect();
  });
  window.dispatchEvent(new Event('eip6963:requestProvider'));

  function availableProviders() {
    if (state.providers.length) return state.providers;
    if (window.ethereum) return [{ info: { name: 'Browser wallet', rdns: 'injected', icon: '' }, provider: window.ethereum }];
    return [];
  }

  function renderConnect() {
    const el = $('connectArea');
    if (state.account) {
      const onChain = Object.values(Y.CHAINS).find((c) => c.id === state.chainId);
      const wrong = !onChain;
      const tracked = walletIndex(state.account) >= 0;
      // Network switcher: every chain the page supports, current one ticked.
      // Compounding still switches per pair on its own; this is for doing it
      // by hand (and for getting off an unsupported network).
      const netLabel = state.switching ? 'Switching…' : onChain ? esc(onChain.name) : 'Unsupported network';
      const netMenu = state.netMenuOpen ? `<div class="picker-menu net-menu" role="menu">${Object.values(Y.CHAINS).map((c) => {
        const here = c.id === state.chainId;
        return `<button type="button" role="menuitemradio" aria-checked="${here}" data-act="pickNet" data-chain="${esc(c.key)}">
          <span class="chain-dot ${esc(c.key)}"></span>${esc(c.name)}${here ? '<span class="check">✓</span>' : ''}</button>`;
      }).join('')}</div>` : '';
      el.innerHTML = `<div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;align-items:center">
        ${tracked ? '' : '<button class="btn small" type="button" data-act="trackMe">Track this wallet</button>'}
        <div class="net-switch">
          <button class="btn net-btn${wrong ? ' warn' : ''}" type="button" data-act="netMenu" aria-haspopup="menu" aria-expanded="${state.netMenuOpen}"
            title="Switch your wallet's network" ${state.switching ? 'disabled' : ''}>
            <span class="chain-dot ${onChain ? esc(onChain.key) : 'none'}"></span>${netLabel}<span class="caret">▾</span>
          </button>${netMenu}
        </div>
        <button class="btn acct${wrong ? ' wrong' : ''}" type="button" data-act="disconnect" title="Disconnect">
          <span class="dot"></span><span class="mono">${state.prefs.mask ? 'Connected' : shortAddr(state.account)}</span><span style="color:var(--dimmer)">×</span>
        </button></div>`;
      return;
    }
    const list = availableProviders();
    el.innerHTML = `<button class="btn primary" type="button" data-act="connect">Connect wallet</button>
      ${state.pickerOpen ? `<div class="picker-menu" id="pickerMenu"></div>` : ''}`;
    if (state.pickerOpen) {
      const menu = $('pickerMenu');
      if (!list.length) {
        menu.innerHTML = `<div class="meta" style="padding:8px;white-space:normal">No browser wallet found. Install a wallet extension such as Rabby or MetaMask, or open this page in your wallet app's browser.</div>`;
      }
      list.forEach((p, i) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.act = 'pick';
        b.dataset.i = String(i);
        if (p.info.icon) { const img = document.createElement('img'); img.src = p.info.icon; img.alt = ''; img.onerror = () => img.remove(); b.appendChild(img); }
        b.appendChild(document.createTextNode(p.info.name || 'Wallet'));
        menu.appendChild(b);
      });
    }
  }

  function attach(p) {
    const prov = p.provider;
    state.provider = prov;
    if (prov.on) {
      prov.on('accountsChanged', (accs) => { state.account = accs && accs[0] ? accs[0].toLowerCase() : null; state.funds = null; state.newPools = null; render(); loadFunds(); });
      prov.on('chainChanged', (id) => { state.chainId = parseInt(id, 16); render(); });
    }
  }

  async function connect(p) {
    try {
      attach(p);
      const accs = await p.provider.request({ method: 'eth_requestAccounts' });
      state.account = accs && accs[0] ? accs[0].toLowerCase() : null;
      state.chainId = parseInt(await p.provider.request({ method: 'eth_chainId' }), 16);
      store.set(K.rdns, p.info.rdns || 'injected');
      state.pickerOpen = false;
      loadFunds();
    } catch (e) {
      showError('Wallet connection failed: ' + (e.message || e));
    }
    render();
  }

  /** Reconnect without a prompt if this site was already authorised last time. */
  async function silentReconnect() {
    const rdns = store.get(K.rdns, null);
    if (!rdns) return;
    const p = availableProviders().find((x) => (x.info.rdns || 'injected') === rdns);
    if (!p) return;
    try {
      const accs = await p.provider.request({ method: 'eth_accounts' });
      if (!accs || !accs[0]) return;
      attach(p);
      state.account = accs[0].toLowerCase();
      state.chainId = parseInt(await p.provider.request({ method: 'eth_chainId' }), 16);
      render();
      loadFunds();
    } catch (_) { /* stay disconnected */ }
  }

  /** Ask the wallet to move to a supported chain, adding PulseChain if it lacks it. */
  async function switchChain(key = 'pulsechain') {
    const prov = state.provider;
    const chain = Y.chainOf(key);
    try {
      await prov.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: chain.hex }] });
    } catch (e) {
      const missing = e && (e.code === 4902 || (e.data && e.data.originalError && e.data.originalError.code === 4902));
      if (missing && chain.addChain) {
        await prov.request({ method: 'wallet_addEthereumChain', params: [{ chainId: chain.hex, ...chain.addChain }] });
      } else throw e;
    }
    state.chainId = parseInt(await prov.request({ method: 'eth_chainId' }), 16);
    if (state.chainId !== chain.id) throw new Error('Wallet is not on ' + chain.name);
  }

  function disconnect() {
    const prov = state.provider;
    if (prov && prov.request) prov.request({ method: 'wallet_revokePermissions', params: [{ eth_accounts: {} }] }).catch(() => {});
    state.account = null; state.chainId = null; state.provider = null; state.funds = null; state.newPools = null;
    store.del(K.rdns);
    render();
  }

  // ---------- transactions ----------
  function setStatus(key, html, kind) { state.status[key] = { html, kind }; renderList(); renderIdeas(); }
  const txLink = (h, chainKey) => `<a href="${Y.chainOf(chainKey).explorerTx}${esc(h)}" target="_blank" rel="noopener noreferrer">${esc(h.slice(0, 10))}…</a>`;

  async function waitReceipt(hash, rpcs) {
    for (let i = 0; i < 240; i++) {
      try {
        const rc = await Y.rpcCall('eth_getTransactionReceipt', [hash], rpcs);
        if (rc) return rc;
      } catch (_) { /* keep polling */ }
      await new Promise((r) => setTimeout(r, 2500));
    }
    throw new Error('Timed out waiting for the transaction. Check it on the explorer.');
  }

  async function sendTx(data, to, value = 0n) {
    const acct = state.account;
    const hash = await state.provider.request({ method: 'eth_sendTransaction', params: [{ from: acct, to, data, value: '0x' + value.toString(16) }] });
    return hash;
  }

  // Gas units a compound is costed at when there's no estimate of the real
  // one yet (approvals, collect). Measured on a fork 2026-09-29: 209k for 2
  // positions, 422k for 3, 504k for a single INC/PLSX position.
  const COMPOUND_GAS = 500000n;
  /**
   * Native kept back after every transaction: twice what a compound costs on
   * this chain right now, so the wallet can always pay for the next two
   * (Gavin, 2026-09-29; it replaced a flat 1,000 PLS).
   */
  const reserveWei = (price, compoundGas) => 2n * (compoundGas || COMPOUND_GAS) * price;
  // Gas a wrap (deposit()) is costed at when it can't be estimated.
  const WRAP_GAS = 50000n;
  // A position transfer, on the high side.
  const SEND_GAS = 200000n;
  /**
   * Native a top-up or an Add may use: the balance above the reserve, the
   * compound or add's own gas and that of `steps` wraps and unwraps, all at
   * twice the gas price. Below zero is how much the wallet is short of it.
   */
  const nativeRoom = (bal, price, compoundGas, wrapGas, steps) =>
    bal - reserveWei(price, compoundGas) - 2n * compoundGas * price - 2n * BigInt(steps) * wrapGas * price;

  /**
   * Refuse a transaction that would leave the wallet below the native reserve
   * after gas and `value`. Gas is the estimate at twice the current price,
   * since the base fee can climb before the wallet signs. Returns the balance
   * and cost for the confirm screen.
   */
  async function checkNativeReserve(chainKey, to, data, { value = 0n, compoundGas = null } = {}) {
    const chain = Y.chainOf(chainKey);
    const [bal, gas, price] = await Promise.all([
      Y.rpcCall('eth_getBalance', [state.account, 'latest'], chain.rpcs),
      Y.rpcCall('eth_estimateGas', [{ from: state.account, to, data, value: '0x' + value.toString(16) }], chain.rpcs),
      Y.rpcCall('eth_gasPrice', [], chain.rpcs),
    ]);
    const reserve = reserveWei(BigInt(price), compoundGas);
    const balance = BigInt(bal), cost = BigInt(gas) * BigInt(price) * 2n;
    const after = balance - cost - value;
    if (after < reserve) {
      const f = (w) => fmtAmt(Number(w) / 1e18);
      const e = new Error(`Needs up to ${f(cost + value)} ${chain.native}${value ? ' (gas and the amount wrapped)' : ' for gas'} and the wallet has ${f(balance)} ${chain.native}; `
        + `at least ${f(reserve)} ${chain.native} (twice the cost of a compound) must stay in the wallet. Add ${chain.native} and try again.`);
      e.needNative = cost + value + reserve;
      throw e;
    }
    return { balance, cost, after, reserve };
  }

  /** Send withdraw() or deposit() on a 1:1 wrapper and wait for it. */
  async function convertNative(chainKey, step, unwrap, key, label) {
    const chain = Y.chainOf(chainKey), amt = `${fmtAmt(Number(step.amount) / 1e18)} ${esc(unwrap ? step.name : chain.native)}`;
    const to = esc(unwrap ? chain.native : step.name), pre = label ? label + ': ' : '';
    setStatus(key, `${pre}${unwrap ? 'unwrap' : 'wrap'} ${amt} to ${to} in your wallet…`);
    const hash = unwrap ? await sendTx(Y.SEL.withdraw + Y.word(step.amount), step.address) : await sendTx(Y.SEL.deposit, step.address, step.amount);
    setStatus(key, `${pre}${unwrap ? 'unwrapping' : 'wrapping'} ${amt} ${txLink(hash, chainKey)}…`);
    const rc = await waitReceipt(hash, chain.rpcs);
    if (rc.status !== '0x1') throw new Error(`${unwrap ? 'Unwrapping ' + step.name : 'Wrapping ' + chain.native} failed`);
  }

  /** Everything an add or top-up has to convert before it, unwraps first since they pay for the wraps. */
  async function runConversions(chainKey, x, compoundGas, key, label) {
    for (const u of x.unwraps) await convertNative(chainKey, u, true, key, label);
    for (const d of x.deposits) {
      await checkNativeReserve(chainKey, d.address, Y.SEL.deposit, { value: d.amount, compoundGas });
      await convertNative(chainKey, d, false, key, label);
    }
  }

  /**
   * Too little native for gas and the reserve, but WPLS or another 1:1 wrapper
   * in the wallet: offer to unwrap enough of it first. Returns null when the
   * wallet has (or now has) `need`, or why it can't be covered. Throws when the
   * user turns the offer down. Never called once amounts to add are settled,
   * since it may use the same WPLS.
   */
  async function coverGas(chainKey, need, key, what) {
    const chain = Y.chainOf(chainKey), acct = state.account, f = (w) => fmtAmt(Number(w) / 1e18);
    const read = await Promise.all([
      Y.rpcCall('eth_getBalance', [acct, 'latest'], chain.rpcs), Y.rpcCall('eth_gasPrice', [], chain.rpcs),
      ...chain.wrappers.map((w) => Y.ethCall(w.address, Y.SEL.balanceOf + Y.addrWord(acct), null, chain.rpcs).catch(() => '0x0')),
    ]);
    const bal = BigInt(read[0]), price = BigInt(read[1]);
    if (bal >= need) return null;
    const held = chain.wrappers.map((w, i) => ({ ...w, amount: BigInt(read[2 + i].slice(0, 66)) })).filter((w) => w.amount > 0n)
      .sort((a, b) => (a.amount < b.amount ? 1 : -1));
    // A tenth over, since the gas price moves, plus the unwraps' own gas.
    let left = ((need - bal) * 11n) / 10n + 2n * WRAP_GAS * price * BigInt(held.length);
    const steps = [];
    for (const w of held) { if (left <= 0n) break; const amount = w.amount < left ? w.amount : left; steps.push({ ...w, amount }); left -= amount; }
    const got = steps.reduce((s, w) => s + w.amount, 0n);
    const have = `the wallet has ${f(bal)} ${chain.native}`;
    if (bal + got < need) return `${have}${got > 0n ? ` and only ${steps.map((w) => `${f(w.amount)} ${w.name}`).join(' and ')} to unwrap` : ''}`;
    if (bal < WRAP_GAS * price * BigInt(steps.length)) return `${have}, too little even to pay for unwrapping the ${steps.map((w) => w.name).join(' and ')} it holds`;
    const list = steps.map((w) => `${f(w.amount)} ${w.name}`).join(' and ');
    const ok = await simpleConfirm(`Unwrap ${steps.map((w) => w.name).join(' and ')} for gas?`,
      `${what} needs ${f(need)} ${chain.native} in the wallet: its gas, and the reserve that always stays. You have ${f(bal)} ${chain.native}. `
      + `Unwrapping ${list} covers it, 1:1 through the token's own contract, in ${steps.length === 1 ? 'one transaction' : steps.length + ' transactions'} before the ${what.toLowerCase().replace(/^an? /, '')}.`);
    if (!ok) throw new Error(`Not enough ${chain.native} for gas, and unwrapping was turned down. Nothing was sent.`);
    if (state.chainId !== chain.id) await switchChain(chainKey);
    for (const w of steps) await convertNative(chainKey, w, true, key, '');
    return null;
  }

  /** checkNativeReserve, with the offer to unwrap when it falls short. */
  async function reserveOrUnwrap(chainKey, to, data, opts, key, what) {
    try { return await checkNativeReserve(chainKey, to, data, opts); } catch (e) {
      if (!e.needNative || await coverGas(chainKey, e.needNative, key, what)) throw e;
      return checkNativeReserve(chainKey, to, data, opts);
    }
  }

  async function ensureAllowance(g, token, need, label) {
    if (need === 0n) return;
    const acct = state.account;
    const rpcs = Y.chainOf(g.chain).rpcs;
    const have = await Y.readAllowance(token.address, acct, g.nfpm, rpcs);
    if (have >= need) return;
    const amount = state.prefs.approve === 'unlimited' ? Y.MAX256 : need;
    const approveData = Y.SEL.approve + Y.addrWord(g.nfpm) + Y.word(amount);
    await checkNativeReserve(g.chain, token.address, approveData);
    setStatus(g.statusKey || g.key, `${label}: approve ${esc(token.symbol)} in your wallet…`);
    const hash = await sendTx(approveData, token.address);
    setStatus(g.statusKey || g.key, `${label}: approving ${esc(token.symbol)} ${txLink(hash, g.chain)}…`);
    const rc = await waitReceipt(hash, rpcs);
    if (rc.status !== '0x1') throw new Error(token.symbol + ' approval failed');
  }

  async function gasQuote(to, data, chainKey) {
    const chain = Y.chainOf(chainKey);
    try {
      const [gas, price] = await Promise.all([
        Y.rpcCall('eth_estimateGas', [{ from: state.account, to, data }], chain.rpcs),
        Y.rpcCall('eth_gasPrice', [], chain.rpcs),
      ]);
      const native = (Number(BigInt(gas)) * Number(BigInt(price))) / 1e18;
      return { native, symbol: chain.native, usd: native * (state.nativeUsd[chain.key] || 0), units: BigInt(gas), price: BigInt(price) };
    } catch (_) { return null; }
  }

  /**
   * Compound (or just collect) one pair group.
   *   1. Re-read fees from chain, from the connected wallet.
   *   2. Approve the position manager for the fee amounts if needed.
   *   3. Simulate collect-all + increaseLiquidity to learn what actually fits
   *      the target's range, then set minimums from that less slippage.
   *   4. Confirm on the page, then in the wallet; wait for the receipt.
   * Everything goes to the owner's own wallet; the page never holds funds.
   */
  /**
   * Collect-as-native plan for a pair, or null when the pair has no wrapped
   * native side (WPLS/WETH) or the option is off. `f0`/`f1` are the fees
   * just read, used as the unwrap/sweep minimums.
   */
  function unwrapPlan(g, f0, f1, on) {
    const wrapped = Y.chainOf(g.chain).wrapped;
    if (!on || !wrapped) return null;
    if (g.token0.address === wrapped) return { dex: g.dex, other: g.token1.address, minWrapped: f0, minOther: f1 };
    if (g.token1.address === wrapped) return { dex: g.dex, other: g.token0.address, minWrapped: f1, minOther: f0 };
    return null;
  }
  const hasWrappedSide = (g) => !!unwrapPlan(g, 0n, 0n, true);

  /**
   * What the wallet could add on top of the fees, read fresh: its balances of
   * both tokens and, for a wrapped side, native above the reserve and the
   * chain's other wrappers (see walletPlan).
   */
  async function topUpContext(g, f0, f1, gas) {
    const chain = Y.chainOf(g.chain), rpcs = chain.rpcs, acct = state.account, t = g.target;
    const wraps = [g.token0, g.token1].some((k) => Y.wrapperOf(g.chain, k.address));
    const addrs = [...new Set([g.token0.address, g.token1.address, ...chain.wrappers.map((w) => w.address)])];
    const bal = (tok) => Y.ethCall(tok, Y.SEL.balanceOf + Y.addrWord(acct), null, rpcs).then((h) => Y.wordsOf(h)[0]);
    const [ps, nativeHex, priceHex, wrapGasHex, ...bals] = await Promise.all([
      Y.ethCall(t.poolId, Y.SEL[Y.DEXES[g.dex].poolState || 'slot0'], null, rpcs),
      Y.rpcCall('eth_getBalance', [acct, 'latest'], rpcs),
      Y.rpcCall('eth_gasPrice', [], rpcs),
      wraps ? Y.rpcCall('eth_estimateGas', [{ from: acct, to: chain.wrapped, data: Y.SEL.deposit, value: '0x1' }], rpcs).catch(() => '0x' + WRAP_GAS.toString(16)) : '0x0',
      ...addrs.map(bal),
    ]);
    const w = Y.wordsOf(ps), price = BigInt(priceHex), compoundGas = gas && gas.units ? gas.units : COMPOUND_GAS;
    // An unwrap costs about what a wrap does; never cost either below the default.
    const wrapGas = BigInt(wrapGasHex) > WRAP_GAS ? BigInt(wrapGasHex) : WRAP_GAS, nativeBal = BigInt(nativeHex);
    const plan = walletPlan({ ...t, sqrtPrice: w[0].toString(), tick: Number(BigInt.asIntN(24, w[1])) },
      { tokens: Object.fromEntries(addrs.map((a, i) => [a, bals[i]])), native: nativeBal, price }, { fee0: f0, fee1: f1, compoundGas, wrapGas });
    return { ...plan, compoundGas, nativeBal, price, reserve: reserveWei(price, compoundGas), stepCost: 2n * wrapGas * price };
  }
  /** Native spent by a top-up's conversions: what is wrapped less what is unwrapped, and their gas. */
  const conversionSpend = (tu, x) => x.wrapped - x.unwrapped + tu.stepCost * BigInt(x.steps);
  const convertLabel = (x) => (!x.steps ? 'Confirm in wallet' : !x.unwraps.length ? 'Wrap, then confirm in wallet' : 'Convert, then confirm in wallet');

  async function runGroup(g, mode, opts = {}) {
    const label = `${esc(g.token0.symbol)}/${esc(g.token1.symbol)}`;
    const acct = state.account;
    try {
      if (!acct || g.owner !== acct) throw new Error('Connect the wallet that owns these positions');
      const chain = Y.chainOf(g.chain), rpcs = chain.rpcs;
      if (state.chainId !== chain.id) {
        setStatus(g.statusKey || g.key, `Switch your wallet to ${esc(chain.name)}…`);
        await switchChain(g.chain);
        renderConnect();
      }

      setStatus(g.statusKey || g.key, 'Reading fees from chain…');
      const ids = g.positions.map((p) => p.id);
      const fees = await Y.fetchFees(ids.map((id) => ({ id, owner: acct, nfpm: g.nfpm, chain: g.chain })));
      const bad = fees.find((f) => f.error);
      if (bad) throw new Error('Fee read failed: ' + bad.error);
      const f0 = fees.reduce((s, f) => s + f.fee0, 0n);
      const f1 = fees.reduce((s, f) => s + f.fee1, 0n);
      if (f0 === 0n && f1 === 0n) { setStatus(g.statusKey || g.key, 'Nothing to claim right now.', 'ok'); return true; }
      const d0 = g.token0.decimals, d1 = g.token1.decimals;
      const u0 = Y.toUnits(f0, d0), u1 = Y.toUnits(f1, d1);
      const claimUsd = u0 * g.token0.usd + u1 * g.token1.usd;

      let data, summary;
      if (mode === 'compound') {
        // Before any approval: can the wallet pay for a compound at all (its
        // gas at twice the price, plus the reserve of two more)? Otherwise an
        // approval goes through and the compound is refused after it.
        const [balHex, priceHex] = await Promise.all([Y.rpcCall('eth_getBalance', [acct, 'latest'], rpcs), Y.rpcCall('eth_gasPrice', [], rpcs)]);
        const need = 4n * COMPOUND_GAS * BigInt(priceHex);
        const short = BigInt(balHex) < need && await coverGas(g.chain, need, g.statusKey || g.key, 'A compound');
        if (short) {
          const f = (w) => fmtAmt(Number(w) / 1e18);
          throw new Error(`A compound needs about ${f(need / 2n)} ${chain.native} for gas and at least as much again must stay in the wallet (${f(need)} ${chain.native} in all); `
            + `${short}. Add ${chain.native} and try again.`);
        }
        const t = g.target;
        const onchain = await Y.readPosition(g.nfpm, t.id, rpcs);
        if (onchain.token0 !== g.token0.address || onchain.token1 !== g.token1.address) throw new Error('Target position does not match this pair');
        await ensureAllowance(g, g.token0, f0, label);
        await ensureAllowance(g, g.token1, f1, label);

        setStatus(g.statusKey || g.key, 'Simulating…');
        const deadline = Math.floor(Date.now() / 1000) + 20 * 60;
        const sim = await Y.ethCall(g.nfpm, Y.buildCompoundData({ ids, owner: acct, targetId: t.id, amount0: f0, amount1: f1, deadline }), acct, rpcs);
        const r = Y.decodeIncreaseResult(sim);
        const bps = state.prefs.slippageBps;
        data = Y.buildCompoundData({ ids, owner: acct, targetId: t.id, amount0: f0, amount1: f1,
          min0: Y.withSlippage(r.used0, bps), min1: Y.withSlippage(r.used1, bps), deadline });
        const used0 = Y.toUnits(r.used0, d0), used1 = Y.toUnits(r.used1, d1);
        const usedUsd = used0 * g.token0.usd + used1 * g.token1.usd;
        // From the exact integers: float subtraction left crumbs like
        // "0.000000000000000187 PAXG" on the confirm screen.
        const left0 = Y.toUnits(f0 - r.used0, d0), left1 = Y.toUnits(f1 - r.used1, d1);
        summary = { t, used0, used1, usedUsd, left0, left1, leftUsd: Math.max(0, claimUsd - usedUsd) };
      } else {
        data = Y.buildCollectData({ ids, owner: acct, nfpm: g.nfpm, unwrap: unwrapPlan(g, f0, f1, state.prefs.unwrapNative) });
      }

      // Final dry run of the exact bytes the wallet will sign.
      await Y.ethCall(g.nfpm, data, acct, rpcs);
      const gas = await gasQuote(g.nfpm, data, g.chain);
      const native = await reserveOrUnwrap(g.chain, g.nfpm, data, { compoundGas: mode === 'compound' && gas ? gas.units : null },
        g.statusKey || g.key, mode === 'compound' ? 'A compound' : 'A collect');

      let unwrapped = mode === 'collect' && !!unwrapPlan(g, f0, f1, state.prefs.unwrapNative);
      let fromWalletUsd = 0;
      if (!opts.skipConfirm) {
        // Compound all stays fees-only: only a single compound offers the top-up.
        const topUp = mode === 'compound' ? await topUpContext(g, f0, f1, gas).catch(() => null) : null;
        const res = await confirmModal(g, mode, { u0, u1, claimUsd, summary, gas, native, count: ids.length, topUp, start: opts.start || 0 });
        if (!res.ok) { delete state.status[g.statusKey || g.key]; renderList(); return false; }
        if (mode === 'compound' && topUp && res.topUp > 0) {
          const x = Y.topUpAt(topUp, res.topUp);
          const deadline = Math.floor(Date.now() / 1000) + 20 * 60;
          // The position manager pays a side all in native or all in the wrapped
          // token, never a mix, so native and other wrappers are converted first.
          await runConversions(g.chain, x, topUp.compoundGas, g.statusKey || g.key, label);
          await ensureAllowance(g, g.token0, x.n0, label);
          await ensureAllowance(g, g.token1, x.n1, label);
          setStatus(g.statusKey || g.key, 'Simulating with the top-up…');
          const t = g.target;
          const sim2 = await Y.ethCall(g.nfpm, Y.buildCompoundData({ ids, owner: acct, targetId: t.id, amount0: x.n0, amount1: x.n1, deadline }), acct, rpcs);
          const r2 = Y.decodeIncreaseResult(sim2);
          const bps = state.prefs.slippageBps;
          data = Y.buildCompoundData({ ids, owner: acct, targetId: t.id, amount0: x.n0, amount1: x.n1,
            min0: Y.withSlippage(r2.used0, bps), min1: Y.withSlippage(r2.used1, bps), deadline });
          await Y.ethCall(g.nfpm, data, acct, rpcs);
          const used0 = Y.toUnits(r2.used0, d0), used1 = Y.toUnits(r2.used1, d1);
          summary.usedUsd = used0 * g.token0.usd + used1 * g.token1.usd;
          // Per token, what went in beyond its fees: the confirm panel's split.
          fromWalletUsd = Math.max(0, used0 - u0) * g.token0.usd + Math.max(0, used1 - u1) * g.token1.usd;
          summary.leftUsd = Math.max(0, claimUsd - summary.usedUsd);
        }
        // The checkbox on the confirm screen changes the transaction itself:
        // rebuild it and re-run the same dry run and reserve check.
        if (mode === 'collect' && hasWrappedSide(g) && res.unwrap !== state.prefs.unwrapNative) {
          state.prefs.unwrapNative = res.unwrap; savePrefs();
          data = Y.buildCollectData({ ids, owner: acct, nfpm: g.nfpm, unwrap: unwrapPlan(g, f0, f1, res.unwrap) });
          await Y.ethCall(g.nfpm, data, acct, rpcs);
          await checkNativeReserve(g.chain, g.nfpm, data);
          unwrapped = res.unwrap;
        }
      }

      // The wallet may have been moved off this chain while the modal was open.
      if (state.chainId !== chain.id) await switchChain(g.chain);
      // Re-check just before signing. Fees-only (the default, and always for
      // Compound all): the add is capped at the fees read above and the same
      // tx collects at least that much first, so the wallet's own tokens are
      // never drawn on. That only holds if nothing collected these fees since,
      // e.g. another tab. With a top-up the user chose the wallet amounts.
      if (mode === 'compound') {
        const now = await Y.fetchFees(ids.map((id) => ({ id, owner: acct, nfpm: g.nfpm, chain: g.chain })));
        if (now.some((f) => f.error)) throw new Error('Fee re-check failed; nothing was sent. Refresh and try again.');
        const n0 = now.reduce((s, f) => s + f.fee0, 0n), n1 = now.reduce((s, f) => s + f.fee1, 0n);
        if (n0 < f0 || n1 < f1) throw new Error('These fees were collected elsewhere since you confirmed; nothing was sent. Refresh and try again.');
      }
      await checkNativeReserve(g.chain, g.nfpm, data, { compoundGas: mode === 'compound' && gas ? gas.units : null });
      if (fromWalletUsd > 0) await Y.ethCall(g.nfpm, data, acct, rpcs); // the wallet's tokens are still there
      setStatus(g.statusKey || g.key, 'Confirm in your wallet…');
      const hash = await sendTx(data, g.nfpm);
      setStatus(g.statusKey || g.key, `Pending ${txLink(hash, g.chain)}…`);
      const rc = await waitReceipt(hash, rpcs);
      if (rc.status !== '0x1') throw new Error('Transaction reverted ' + hash);
      setStatus(g.statusKey || g.key, mode === 'compound'
        ? `Compounded ${fmtUsd(summary.usedUsd)} into #${esc(summary.t.id)}${fromWalletUsd >= 0.01 ? ` (${fmtUsd(fromWalletUsd)} from your wallet)` : ''} ${txLink(hash, g.chain)}${summary.leftUsd >= 0.01 ? ` · ${fmtUsd(summary.leftUsd)} left in wallet` : ''}`
        : `Collected ${fmtUsd(claimUsd)} to your wallet${unwrapped ? ` (W${esc(chain.native)} as ${esc(chain.native)})` : ''} ${txLink(hash, g.chain)}`, 'ok');
      return true;
    } catch (e) {
      const msg = e && e.code === 4001 ? 'Rejected in wallet.' : (e.message || String(e));
      setStatus(g.statusKey || g.key, esc(msg) + (mode === 'compound' && /reverted/i.test(msg) ? ' If only one token has fees, try Collect.' : ''), 'bad');
      return false;
    }
  }

  const conversionNote = (conv) => (!conv.length ? ''
    : `<div class="dep-from" style="text-align:left;margin-top:8px"><span class="w">First ${esc(conv.join(', then '))}: ${conv.length === 1 ? 'its own transaction' : conv.length + ' transactions'}</span></div>`);

  function confirmModal(g, mode, d) {
    const s = d.summary;
    const sym0 = esc(g.token0.symbol), sym1 = esc(g.token1.symbol);
    const rows = [
      ['From', `${d.count} position${d.count === 1 ? '' : 's'} · ${esc(walletName(g.owner))}`],
      ['Claimable', `${fmtAmt(d.u0)} ${sym0} + ${fmtAmt(d.u1)} ${sym1} <span class="sub">· <span style="color:var(--gold)">${fmtUsd(d.claimUsd)}</span></span>`],
    ];
    if (mode === 'compound') {
      rows.push(['Adds to', `#${esc(s.t.id)} · ${feePct(s.t.feeTier)}${s.t.estApr == null ? '' : ` · est. ${fmtPct(s.t.estApr)} APR`}`]);
      rows.push(['Fees left in wallet', `<span id="mLeft">${fmtAmt(Math.max(0, s.left0))} ${sym0} + ${fmtAmt(Math.max(0, s.left1))} ${sym1} <span class="sub">· ${fmtUsd(s.leftUsd)}</span></span>`]);
    }
    rows.push([`${esc(g.chainName)} fee`, d.gas ? `≈ ${fmtAmt(d.gas.native)} ${esc(d.gas.symbol)}${d.gas.usd ? ` (${fmtUsd(d.gas.usd)})` : ''}` : 'Your wallet will show it']);
    if (d.native) {
      const chain = Y.chainOf(g.chain);
      rows.push([`${esc(chain.native)} left after gas`, `≥ <span id="mNative">${fmtAmt(Number(d.native.after) / 1e18)}</span> ${esc(chain.native)}`
        + (d.native.reserve > 0n ? ` <span class="sub">· keeps at least ${fmtAmt(Number(d.native.reserve) / 1e18)}</span>` : '')]);
    }
    const leftShare = mode === 'compound' && d.claimUsd > 0 ? s.leftUsd / d.claimUsd : 0;
    const tu = mode === 'compound' ? d.topUp : null;
    const canTopUp = !!tu && tu.lMax > tu.lFees * 1.001;
    const nat = esc(Y.chainOf(g.chain).native);
    const units = (raw, dec) => Number(raw) / 10 ** dec;
    const usd0 = g.token0.usd || 0, usd1 = g.token1.usd || 0;
    /**
     * The panel at the top: everything going into the position, per token and
     * in total, split between the fees and the wallet. Amounts are token units;
     * w0/w1 include what is converted for that side; `conv` lists those steps;
     * l0/l1 are the fees that do not fit, which explain a total under the claim.
     */
    const deposit = ({ a0, a1, f0, f1, w0, w1, l0, l1, conv = [], approx }) => {
      const feesUsd = f0 * usd0 + f1 * usd1, walletUsd = w0 * usd0 + w1 * usd1, total = feesUsd + walletUsd;
      const fromWallet = w0 > 0 || w1 > 0;
      const from = (f, w, sym) => (!(f > 0 || w > 0) ? 'none at this range'
        : !(w > 0) ? 'all from fees'
          : `${fmtAmt(f)} from fees<br><span class="w">+ ${fmtAmt(w)} ${sym} from your wallet</span>`);
      const fp = total > 0 ? Math.round((feesUsd / total) * 100) : 100;
      const over = Y.leftoverFees({ left: [l0, l1], used: [a0, a1], usd: [usd0, usd1] });
      const spare = over && (over.spare ? sym1 : sym0), short = over && (over.spare ? sym0 : sym1);
      const stays = !over ? '' : `
        <div class="dep-sub dep-left"><b>${fmtUsd(over.usd)}</b> of your ${fmtUsd(d.claimUsd)} in fees stays in your wallet as ${spare}: ${over.oneSided
          ? `this position takes only ${short} at the current price` : `there is not enough ${short} going in to match it`}.</div>`;
      return { wallet: fromWallet, html: `
        <div class="dep-h"><span>Going into #${esc(s.t.id)}</span>${fromWallet ? `<span class="dep-badge">+ ${fmtUsd(walletUsd)} from your wallet</span>` : ''}</div>
        <div class="dep-total">${approx ? '≈ ' : ''}${fmtUsd(total)}</div>
        <div class="dep-sub">${fromWallet
          ? `<b>${fmtUsd(feesUsd)}</b> of fees + <b class="w">${fmtUsd(walletUsd)}</b> from your wallet`
          : 'All of it fees: nothing comes out of your wallet'}${usd0 > 0 && usd1 > 0 ? '' : ' · a token has no price, so the $ total leaves it out'}</div>${stays}
        <div class="dep-tok"><span class="dep-amt">${fmtAmt(a0)}<span class="sym">${sym0}</span></span><span class="dep-from">${from(f0, w0, sym0)}</span></div>
        <div class="dep-tok"><span class="dep-amt">${fmtAmt(a1)}<span class="sym">${sym1}</span></span><span class="dep-from">${from(f1, w1, sym1)}</span></div>
        ${conversionNote(conv)}
        ${fromWallet && total > 0 ? `<div class="dep-bar" aria-hidden="true"><span class="f" style="width:${fp}%"></span><span class="w" style="width:${100 - fp}%"></span></div>
          <div class="dep-legend"><span>Fees ${fp}%</span><span>Your wallet ${100 - fp}%</span></div>` : ''}` };
    };
    // Fees only, from the simulation: what the button sends as things stand.
    const dep0 = mode === 'compound' ? deposit({ a0: s.used0, a1: s.used1, f0: s.used0, f1: s.used1, w0: 0, w1: 0, l0: s.left0, l1: s.left1, approx: false }) : null;
    // The preview at slider position t (0..1); the simulation after Confirm sets the real amounts.
    const preview = (t) => {
      const x = Y.topUpAt(tu, t);
      const d0 = g.token0.decimals, d1 = g.token1.decimals;
      const l0 = units(tu.fee0 - x.s0.fromFees, d0), l1 = units(tu.fee1 - x.s1.fromFees, d1);
      return {
        dep: deposit({ a0: units(x.n0, d0), a1: units(x.n1, d1), f0: units(x.s0.fromFees, d0), f1: units(x.s1.fromFees, d1),
          w0: units(x.n0 - x.s0.fromFees, d0), w1: units(x.n1 - x.s1.fromFees, d1), l0, l1, conv: conversionWords(g.chain, x), approx: true }),
        left: `${fmtAmt(Math.max(0, l0))} ${sym0} + ${fmtAmt(Math.max(0, l1))} ${sym1} <span class="sub">· ${fmtUsd(Math.max(0, l0) * usd0 + Math.max(0, l1) * usd1)}</span>`,
        yes: convertLabel(x),
        nativeAfter: d.native ? Number(d.native.after - conversionSpend(tu, x)) / 1e18 : null,
      };
    };
    const slider = !canTopUp ? (tu ? `<p class="note">Your wallet has nothing more that fits this range, so only the fees go in.</p>` : '') : `
      <div class="topup">
        <div class="topup-h"><span>Add from your wallet too</span><span id="mPct">Fees only</span></div>
        <input type="range" id="mTop" min="0" max="1000" step="1" value="0" aria-label="How much to add from your wallet">
        <div class="topup-ends"><span>Fees only</span><span>Most that fits</span></div>
      </div>`;
    const gasHeavy = d.gas && d.gas.usd && d.gas.usd > d.claimUsd * 0.2;
    return new Promise((resolve) => {
      const root = $('modalRoot');
      root.innerHTML = `<div class="modal-bg" id="mbg"><div class="modal" role="dialog" aria-modal="true" aria-labelledby="mh">
        <h2 id="mh">${mode === 'compound' ? 'Compound' : 'Collect'} ${sym0} / ${sym1}</h2>
        ${dep0 ? `<div class="dep" id="mDep" aria-live="polite">${dep0.html}</div>` : ''}
        ${slider}
        ${rows.map(([k, v]) => `<div class="kv"><div class="k">${k}</div><div class="v">${v}</div></div>`).join('')}
        ${mode === 'collect' && hasWrappedSide(g) ? `<label class="modal-toggle"><input type="checkbox" id="mUnwrap"${state.prefs.unwrapNative ? ' checked' : ''}>
          Receive W${esc(Y.chainOf(g.chain).native)} as ${esc(Y.chainOf(g.chain).native)}</label>` : ''}
        ${leftShare > 0.25 ? `<p class="note warn" id="mLop">The fees are lopsided for this range, so a large share is left over${canTopUp ? '; the slider can use it up' : ''}.</p>` : ''}
        ${mode === 'compound' ? `<details class="note"><summary>How this works</summary><p>One transaction collects the fees to your wallet and adds what fits the target's range. ${canTopUp ? `By default only the fees go in. Move the slider to add ${sym0} and ${sym1} from your wallet as well, up to what fits the range at today's price${tu.wraps[0] || tu.wraps[1] ? `, counting ${esc(nativeForms(g.chain))}, which convert into each other 1:1 (each conversion is its own transaction first)` : ''}. At least ${fmtAmt(Number(tu.reserve) / 1e18)} ${nat}, twice the cost of this compound, always stays in the wallet.` : `Only these fees are added; tokens already in your wallet are not used.`} Fees that don't fit stay in your wallet. Minimums are set ${(state.prefs.slippageBps / 100).toFixed(2)}% under the simulation.</p></details>` : `<p class="note">Fees go to your wallet; nothing is re-added.${hasWrappedSide(g) ? ` With the box ticked, the W${esc(Y.chainOf(g.chain).native)} arrives unwrapped as ${esc(Y.chainOf(g.chain).native)} in the same transaction; the other token is unchanged.` : ''}</p>`}
        ${gasHeavy ? '<p class="note warn">The network fee is more than a fifth of what you are claiming.</p>' : ''}
        <div class="modal-actions"><button class="btn" type="button" id="mNo">Cancel</button><button class="btn primary" type="button" id="mYes">Confirm in wallet</button></div>
      </div></div>`;
      const done = (ok) => {
        const box = $('mUnwrap');
        const unwrap = box ? box.checked : state.prefs.unwrapNative;
        const range = $('mTop');
        const topUp = range ? Number(range.value) / 1000 : 0;
        root.innerHTML = ''; document.removeEventListener('keydown', onKey); resolve({ ok, unwrap, topUp });
      };
      const range = $('mTop');
      if (range) {
        const fresh = { left: $('mLeft').innerHTML, native: $('mNative') ? $('mNative').textContent : '' };
        const showDep = (dep) => { $('mDep').innerHTML = dep.html; $('mDep').classList.toggle('wallet', dep.wallet); };
        range.addEventListener('input', () => {
          const t = Number(range.value) / 1000;
          if (t === 0) {
            showDep(dep0); $('mLeft').innerHTML = fresh.left;
            if ($('mNative')) $('mNative').textContent = fresh.native;
            if ($('mLop')) $('mLop').hidden = false;
            $('mPct').textContent = 'Fees only'; $('mYes').textContent = 'Confirm in wallet';
            return;
          }
          const v = preview(t);
          showDep(v.dep); $('mLeft').innerHTML = v.left;
          if ($('mNative') && v.nativeAfter != null) $('mNative').textContent = fmtAmt(v.nativeAfter);
          if ($('mLop')) $('mLop').hidden = true;
          $('mPct').textContent = t === 1 ? 'Most that fits' : Math.round(t * 100) + '%';
          $('mYes').textContent = v.yes;
        });
        if (d.start > 0) { range.value = String(Math.round(d.start * 1000)); range.dispatchEvent(new Event('input')); }
      }
      const onKey = (e) => { if (e.key === 'Escape') done(false); };
      document.addEventListener('keydown', onKey);
      $('mNo').onclick = () => done(false);
      $('mYes').onclick = () => done(true);
      $('mbg').onclick = (e) => { if (e.target.id === 'mbg') done(false); };
      $('mYes').focus();
    });
  }

  async function compoundAll() {
    const rows = compoundAllTargets(state.positions.filter(passes).sort(sorter('position')));
    if (!rows.length) return;
    const total = rows.reduce((s, g) => s + g.claimUsd, 0);
    const unit = state.prefs.byPair ? 'pair' : 'position';
    const ok = await simpleConfirm(`Compound ${rows.length} ${unit}s`,
      `About ${fmtUsd(total)} of fees across ${rows.length} ${unit}s. Each ${unit} is its own transaction, so your wallet will ask ${rows.length} times (plus any approvals). You can reject any one to skip it.`);
    if (!ok) return;
    state.running = true; renderList();
    for (const g of rows) await runGroup(g, 'compound', { skipConfirm: true });
    state.running = false;
    await refresh();
  }

  // ---------- add the wallet's own tokens to a position ----------
  /**
   * Add (see addOffer for where it's offered). No fees are involved:
   *   1. Check the connected wallet still holds the position and can pay for
   *      gas with the reserve left, before any approval.
   *   2. Read balances and the pool price; the confirm screen picks how much.
   *   3. Wrap native for a WPLS/WETH side if needed, approve, simulate, and
   *      set minimums from the simulation less slippage.
   *   4. Final dry run and reserve check, then the wallet signs.
   */
  async function runAdd(p, opts) {
    const a = addOffer(p, opts);
    if (!a.ok) return false;
    const t = a.target, g = { ...soloGroup(t), statusKey: p.uid }, key = g.statusKey;
    const label = `${esc(g.token0.symbol)}/${esc(g.token1.symbol)}`, acct = state.account;
    try {
      const chain = Y.chainOf(g.chain), rpcs = chain.rpcs;
      if (state.chainId !== chain.id) {
        setStatus(key, `Switch your wallet to ${esc(chain.name)}…`);
        await switchChain(g.chain);
        renderConnect();
      }
      setStatus(key, 'Reading your balances…');
      const [ownerHex, onchain, balHex, priceHex] = await Promise.all([
        Y.ethCall(g.nfpm, Y.SEL.ownerOf + Y.word(t.id), null, rpcs),
        Y.readPosition(g.nfpm, t.id, rpcs),
        Y.rpcCall('eth_getBalance', [acct, 'latest'], rpcs),
        Y.rpcCall('eth_gasPrice', [], rpcs),
      ]);
      // increaseLiquidity adds the caller's tokens to any position, whoever
      // holds it, so one sent away since the last refresh would be a gift.
      if ('0x' + Y.wordsOf(ownerHex)[0].toString(16).padStart(40, '0') !== acct) throw new Error(`The connected wallet no longer holds #${t.id}. Refresh the page.`);
      if (onchain.token0 !== g.token0.address || onchain.token1 !== g.token1.address) throw new Error('Position does not match this pair');
      const need = 4n * COMPOUND_GAS * BigInt(priceHex);
      const short = BigInt(balHex) < need && await coverGas(g.chain, need, key, 'An add');
      if (short) {
        const f = (w) => fmtAmt(Number(w) / 1e18);
        throw new Error(`An add needs about ${f(need / 2n)} ${chain.native} for gas and at least as much again must stay in the wallet (${f(need)} ${chain.native} in all); `
          + `${short}. Add ${chain.native} and try again.`);
      }
      const tu = await topUpContext(g, 0n, 0n, null);
      if (tu.gasShort > 0n) throw new Error(`The wallet is ${fmtAmt(Number(tu.gasShort) / 1e18)} ${chain.native} short of what an add needs for gas and the reserve. Add ${chain.native} and try again.`);
      if (!(tu.lMax > 0)) throw new Error('Your wallet has nothing that fits this range at the current price.');
      const res = await addModal(g, tu);
      const x = res.ok ? Y.topUpAt(tu, res.t) : null;
      if (!x || (x.n0 === 0n && x.n1 === 0n)) { delete state.status[key]; renderList(); return false; }

      // The position manager pays a side all in native or all in the wrapped
      // token, never a mix, so native and other wrappers are converted first.
      await runConversions(g.chain, x, tu.compoundGas, key, label);
      await ensureAllowance(g, g.token0, x.n0, label);
      await ensureAllowance(g, g.token1, x.n1, label);

      setStatus(key, 'Simulating…');
      const deadline = Math.floor(Date.now() / 1000) + 20 * 60;
      const sim = await Y.ethCall(g.nfpm, Y.buildAddData({ targetId: t.id, amount0: x.n0, amount1: x.n1, deadline }), acct, rpcs);
      const r = Y.decodeIncreaseResult(sim);
      const bps = state.prefs.slippageBps;
      const data = Y.buildAddData({ targetId: t.id, amount0: x.n0, amount1: x.n1,
        min0: Y.withSlippage(r.used0, bps), min1: Y.withSlippage(r.used1, bps), deadline });

      // The wallet may have been moved off this chain while the modal was open.
      if (state.chainId !== chain.id) await switchChain(g.chain);
      await Y.ethCall(g.nfpm, data, acct, rpcs);
      const gas = await gasQuote(g.nfpm, data, g.chain);
      await checkNativeReserve(g.chain, g.nfpm, data, { compoundGas: gas ? gas.units : null });
      setStatus(key, 'Confirm in your wallet…');
      const hash = await sendTx(data, g.nfpm);
      setStatus(key, `Pending ${txLink(hash, g.chain)}…`);
      const rc = await waitReceipt(hash, rpcs);
      if (rc.status !== '0x1') throw new Error('Transaction reverted ' + hash);
      const used0 = Y.toUnits(r.used0, g.token0.decimals), used1 = Y.toUnits(r.used1, g.token1.decimals);
      const usd = used0 * g.token0.usd + used1 * g.token1.usd;
      setStatus(key, `Added ${fmtAmt(used0)} ${esc(g.token0.symbol)} + ${fmtAmt(used1)} ${esc(g.token1.symbol)}${usd > 0 ? ` (${fmtUsd(usd)})` : ''} from your wallet to #${esc(t.id)} ${txLink(hash, g.chain)}`, 'ok');
      return true;
    } catch (e) {
      setStatus(key, esc(e && e.code === 4001 ? 'Rejected in wallet.' : (e.message || String(e))), 'bad');
      return false;
    }
  }

  /**
   * How much to add: a slider from nothing to the most that fits (where it
   * starts), with the deposit panel showing what goes in per token and where
   * it comes from. Resolves { ok, t } with t in 0..1 for topUpAt.
   */
  function addModal(g, tu) {
    const t = g.target, chain = Y.chainOf(g.chain), nat = esc(chain.native);
    const sym0 = esc(g.token0.symbol), sym1 = esc(g.token1.symbol);
    const d0 = g.token0.decimals, d1 = g.token1.decimals, usd0 = g.token0.usd || 0, usd1 = g.token1.usd || 0;
    const units = (raw, dec) => Number(raw) / 10 ** dec;
    const view = (pos) => {
      const x = Y.topUpAt(tu, pos);
      const a0 = units(x.n0, d0), a1 = units(x.n1, d1), total = a0 * usd0 + a1 * usd1;
      const wrapNames = x.unwraps.map((c) => esc(c.name)).join(' and ');
      const from = (a, s, held, dec, sym) => {
        if (!(a > 0)) return 'none at this range';
        if (!(s.fromNative > 0n || s.fromOther > 0n)) return `of ${fmtAmt(units(held, dec))} in your wallet`;
        return [s.fromWallet > 0n ? `${fmtAmt(units(s.fromWallet, dec))} ${sym} you hold` : '',
          s.fromNative > 0n ? `<span class="w">+ ${fmtAmt(Number(s.fromNative) / 1e18)} from ${nat}</span>` : '',
          s.fromOther > 0n ? `<span class="w">+ ${fmtAmt(Number(s.fromOther) / 1e18)} from ${wrapNames}</span>` : ''].filter(Boolean).join('<br>');
      };
      const nativeAfter = tu.nativeBal - 2n * tu.compoundGas * tu.price - conversionSpend(tu, x);
      return {
        empty: x.n0 === 0n && x.n1 === 0n, yes: convertLabel(x), nativeAfter: Number(nativeAfter) / 1e18,
        html: `<div class="dep-h"><span>Going into #${esc(t.id)}</span><span class="dep-badge">all from your wallet</span></div>
          <div class="dep-total">≈ ${fmtUsd(total)}</div>
          <div class="dep-sub">${usd0 > 0 && usd1 > 0 ? 'Your own tokens, at the pool\'s current price' : 'A token has no price, so the $ total leaves it out'}</div>
          <div class="dep-tok"><span class="dep-amt">${fmtAmt(a0)}<span class="sym">${sym0}</span></span><span class="dep-from">${from(a0, x.s0, tu.wallet0, d0, sym0)}</span></div>
          <div class="dep-tok"><span class="dep-amt">${fmtAmt(a1)}<span class="sym">${sym1}</span></span><span class="dep-from">${from(a1, x.s1, tu.wallet1, d1, sym1)}</span></div>
          ${conversionNote(conversionWords(g.chain, x))}`,
      };
    };
    const v0 = view(1);
    const rows = [
      ['Into', `#${esc(t.id)} · ${feePct(t.feeTier)} · ${t.inRange ? 'in range' : 'out of range'}${t.estApr == null ? '' : ` · est. ${fmtPct(t.estApr)} APR`}`],
      ['From', esc(walletName(g.owner))],
      [`${esc(g.chainName)} fee`, 'Your wallet will show it, plus any approvals'],
      [`${nat} left after gas`, `≈ <span id="mNative">${fmtAmt(v0.nativeAfter)}</span> ${nat} <span class="sub">· keeps at least ${fmtAmt(Number(tu.reserve) / 1e18)}</span>`],
    ];
    const single = !t.inRange ? (t.tick < t.tickLower ? sym0 : sym1) : null;
    return new Promise((resolve) => {
      const root = $('modalRoot');
      root.innerHTML = `<div class="modal-bg" id="mbg"><div class="modal" role="dialog" aria-modal="true" aria-labelledby="mh">
        <h2 id="mh">Add to ${sym0} / ${sym1}</h2>
        <div class="dep wallet" id="mDep" aria-live="polite">${v0.html}</div>
        <div class="topup">
          <div class="topup-h"><span>How much</span><span id="mPct">Most that fits</span></div>
          <input type="range" id="mTop" min="0" max="1000" step="1" value="1000" aria-label="How much to add from your wallet">
          <div class="topup-ends"><span>Nothing</span><span>Most that fits</span></div>
        </div>
        ${rows.map(([k, v]) => `<div class="kv"><div class="k">${k}</div><div class="v">${v}</div></div>`).join('')}
        ${single ? `<p class="note warn">#${esc(t.id)} is out of range, so it takes only ${single} and earns no fees until the price comes back into its range.</p>` : ''}
        <details class="note"><summary>How this works</summary><p>Adds ${sym0} and ${sym1} from your wallet to #${esc(t.id)}. Its unclaimed fees are not touched (Compound or Collect does that). Nothing is swapped: the amounts are what fits the range at today's price, and the rest stays in your wallet.${tu.wraps[0] || tu.wraps[1] ? ` ${esc(nativeForms(g.chain))} convert into each other 1:1 through their own contracts, so any of them can pay the wrapped side; each conversion is a separate transaction first.` : ''} At least ${fmtAmt(Number(tu.reserve) / 1e18)} ${nat}, twice the cost of a compound, always stays in the wallet. A simulation after you confirm sets the exact amounts, with minimums ${(state.prefs.slippageBps / 100).toFixed(2)}% under it.</p></details>
        <div class="modal-actions"><button class="btn" type="button" id="mNo">Cancel</button><button class="btn primary" type="button" id="mYes">${v0.yes}</button></div>
      </div></div>`;
      const range = $('mTop');
      const done = (ok) => { const pos = Number(range.value) / 1000; root.innerHTML = ''; document.removeEventListener('keydown', onKey); resolve({ ok, t: pos }); };
      range.addEventListener('input', () => {
        const pos = Number(range.value) / 1000, v = view(pos);
        $('mDep').innerHTML = v.html;
        $('mNative').textContent = fmtAmt(v.nativeAfter);
        $('mPct').textContent = pos === 1 ? 'Most that fits' : Math.round(pos * 100) + '%';
        $('mYes').disabled = v.empty;
        $('mYes').textContent = v.yes;
      });
      const onKey = (e) => { if (e.key === 'Escape') done(false); };
      document.addEventListener('keydown', onKey);
      $('mNo').onclick = () => done(false);
      $('mYes').onclick = () => done(true);
      $('mbg').onclick = (e) => { if (e.target.id === 'mbg') done(false); };
      $('mYes').focus();
    });
  }

  // ---------- send a position (the V3 NFT) to another address ----------
  /**
   * Check a typed destination for position p: { to, cs, warn } when it can
   * go there, { error } when not. Mixed case must pass EIP-55; an address in
   * one case carries no checksum, so it passes with a warning.
   */
  function checkDest(raw, p) {
    const s = raw.trim();
    if (!s) return { error: '' };
    if (!Y.isAddress(s)) return { error: 'Not an address: it needs 0x followed by 40 hex characters.' };
    const to = s.toLowerCase(), cs = Y.toChecksum(to), body = s.slice(2);
    const mixed = body !== body.toLowerCase() && body !== body.toUpperCase();
    if (mixed && s !== cs) return { error: "The checksum doesn't match, so a character is wrong. Copy the address again from where it came from." };
    if (/^0x0{40}$/.test(to)) return { error: 'That is the zero address: the position would be lost for good.' };
    if (to === p.nfpm) return { error: "That is this DEX's position manager: the position would be stuck in it." };
    if (Object.values(Y.DEXES).some((d) => d.nfpm === to)) return { error: "That is a DEX's position manager, not a wallet." };
    if (to === p.owner) return { error: 'That is the wallet that already holds it.' };
    if (to === p.token0.address || to === p.token1.address || to === (p.poolId || '').toLowerCase()) return { error: "That is this pair's token or pool contract, not a wallet." };
    return { to, cs, warn: mixed ? '' : 'This address is all one case, so it has no checksum to catch a typo: compare every character with where you copied it from.' };
  }

  /**
   * Everything checked before a send can be signed: the connected wallet still
   * owns the position, the exact transaction dry-runs (safeTransferFrom reverts
   * on a contract that can't take ERC-721s), and the native reserve survives
   * the gas. Throws with the reason; nothing has been sent at that point.
   */
  async function preflightSend(p, to) {
    const chain = Y.chainOf(p.chain), rpcs = chain.rpcs, acct = state.account;
    if (!acct || p.owner !== acct) throw new Error('Connect the wallet that holds this position.');
    const [ownerHex, code] = await Promise.all([
      Y.ethCall(p.nfpm, Y.SEL.ownerOf + Y.word(p.id), null, rpcs),
      Y.rpcCall('eth_getCode', [to, 'latest'], rpcs),
    ]);
    const owner = '0x' + Y.wordsOf(ownerHex)[0].toString(16).padStart(40, '0');
    if (owner !== acct) throw new Error(`The connected wallet no longer holds #${p.id}. Refresh the page.`);
    // EIP-7702 wallets carry a 0xef0100… delegation as code but are still wallets.
    const contract = !!code && code !== '0x' && !/^0xef0100/i.test(code);
    const data = Y.buildSendData({ owner: acct, to, tokenId: p.id });
    try {
      await Y.ethCall(p.nfpm, data, acct, rpcs);
    } catch (e) {
      throw new Error(`The dry run failed, so nothing was sent (${Y.revertReason(e)}).${contract ? ' That address is a contract that probably cannot receive V3 positions.' : ''}`);
    }
    const gas = await gasQuote(p.nfpm, data, p.chain);
    await checkNativeReserve(p.chain, p.nfpm, data);
    return { data, gas, contract };
  }

  /** The address step, then the review step. Resolves { to } or null. */
  function sendModal(p) {
    const chain = Y.chainOf(p.chain);
    const s0 = esc(p.token0.symbol), s1 = esc(p.token1.symbol);
    const posLine = `${s0} / ${s1} #${esc(p.id)}<br><span style="color:var(--dim)">${esc(p.dexLabel)} · ${feePct(p.feeTier)} · ${esc(chain.name)}</span>`;
    return new Promise((resolve) => {
      const root = $('modalRoot');
      const onKey = (e) => { if (e.key === 'Escape') close(null); };
      const close = (v) => { root.innerHTML = ''; document.removeEventListener('keydown', onKey); resolve(v); };
      document.addEventListener('keydown', onKey);
      const frame = (inner) => {
        root.innerHTML = `<div class="modal-bg" id="mbg"><div class="modal" role="dialog" aria-modal="true" aria-labelledby="mh">${inner}</div></div>`;
        $('mbg').onclick = (e) => { if (e.target.id === 'mbg') close(null); };
      };
      const ask = (value = '', failure = '') => {
        frame(`<h2 id="mh">Send position</h2>
          <div class="kv"><div class="k">Position</div><div class="v">${posLine}</div></div>
          <div class="kv"><div class="k">Value</div><div class="v">${fmtUsd(p.value)}${p.claimUsd >= 0.01 ? `<br><span style="color:var(--dim)">+ ${fmtUsd(p.claimUsd)} unclaimed fees</span>` : ''}</div></div>
          <label for="sTo" class="note" style="display:block;color:var(--text);font-weight:600">Send to (an address on ${esc(chain.name)})</label>
          <input id="sTo" class="send-in mono" type="text" spellcheck="false" autocomplete="off" autocapitalize="off" placeholder="0x…" value="${esc(value)}">
          <div class="send-msg" id="sMsg" aria-live="polite"></div>
          <p class="note">Moves the position NFT itself, with its liquidity and any unclaimed fees, to that address. Nothing is swapped or withdrawn.</p>
          <div class="modal-actions"><button class="btn" type="button" id="mNo">Cancel</button><button class="btn primary" type="button" id="mYes" disabled>Review</button></div>`);
        const input = $('sTo'), msg = $('sMsg'), yes = $('mYes');
        const validate = () => {
          const r = checkDest(input.value, p);
          input.classList.toggle('bad', !!r.error);
          msg.className = 'send-msg' + (r.error ? ' bad' : r.to && !r.warn ? ' ok' : '');
          msg.textContent = r.error || (r.to ? (r.warn || 'Valid address, checksum matches.') + (walletIndex(r.to) >= 0 ? ` Tracked here as ${walletName(r.to)}.` : '') : '');
          yes.disabled = !r.to;
          return r;
        };
        input.addEventListener('input', validate);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !yes.disabled) yes.click(); });
        if (value) validate();
        if (failure) { msg.className = 'send-msg bad'; msg.textContent = failure; }
        $('mNo').onclick = () => close(null);
        yes.onclick = async () => {
          const r = validate();
          if (!r.to) return;
          yes.disabled = true; input.disabled = true; yes.textContent = 'Checking…';
          try { review(input.value.trim(), r, await preflightSend(p, r.to)); } catch (e) { ask(input.value, e.message || String(e)); }
        };
        input.focus();
      };
      const review = (typed, r, chk) => {
        frame(`<h2 id="mh">Send ${s0} / ${s1} #${esc(p.id)}?</h2>
          <div class="kv"><div class="k">Position</div><div class="v">${posLine}</div></div>
          <div class="kv"><div class="k">Holds</div><div class="v">${fmtAmt(p.amt0)} ${s0} + ${fmtAmt(p.amt1)} ${s1}<br>${fmtUsd(p.value)}</div></div>
          <div class="kv"><div class="k">Unclaimed fees, sent with it</div><div class="v">${fmtAmt(p.fee0)} ${s0} + ${fmtAmt(p.fee1)} ${s1}<br>${fmtUsd(p.claimUsd)}</div></div>
          <div class="kv"><div class="k">From</div><div class="v">${esc(walletName(p.owner))}</div></div>
          <div class="note" style="color:var(--text);font-weight:600">To</div>
          <div class="send-to mono">${esc(r.cs)}</div>
          ${walletIndex(r.to) >= 0 ? `<p class="note">Tracked on this page as <b>${esc(walletName(r.to))}</b>.</p>` : ''}
          ${r.warn ? `<p class="note warn">${esc(r.warn)}</p>` : ''}
          ${chk.contract ? '<p class="note warn">This address is a contract, not a plain wallet. It accepted the position in the dry run, but only send if you know who controls it (a Safe multisig, for example).</p>' : ''}
          <div class="kv"><div class="k">Network fee</div><div class="v">${chk.gas ? `≈ ${fmtAmt(chk.gas.native)} ${esc(chk.gas.symbol)}${chk.gas.usd ? ` (${fmtUsd(chk.gas.usd)})` : ''}` : 'Your wallet will show it'}</div></div>
          <div class="send-warn">This cannot be undone. The position and its unclaimed fees will belong to the address above, and only whoever controls that address can send them back.</div>
          <label class="modal-toggle"><input type="checkbox" id="sOk"> I've checked the address character by character</label>
          <div class="modal-actions"><button class="btn" type="button" id="mBack">Back</button><button class="btn danger" type="button" id="mYes" disabled>Send position</button></div>`);
        $('sOk').onchange = (e) => { $('mYes').disabled = !e.target.checked; };
        $('mBack').onclick = () => ask(typed);
        $('mYes').onclick = () => close({ to: r.to });
      };
      ask();
    });
  }

  /**
   * Before the address is typed: if the wallet can't pay for a send and keep
   * the reserve, offer to unwrap. False only when that was turned down or
   * failed; a shortage it can't cover is reported by the send's own check.
   */
  async function gasForSend(p) {
    try {
      const price = BigInt(await Y.rpcCall('eth_gasPrice', [], Y.chainOf(p.chain).rpcs));
      await coverGas(p.chain, reserveWei(price) + 2n * SEND_GAS * price, p.uid, 'A send');
      return true;
    } catch (e) {
      setStatus(p.uid, esc(e && e.code === 4001 ? 'Rejected in wallet.' : (e.message || String(e))), 'bad');
      return false;
    }
  }

  async function runSend(p, to) {
    const key = p.uid, chain = Y.chainOf(p.chain);
    try {
      if (state.chainId !== chain.id) {
        setStatus(key, `Switch your wallet to ${esc(chain.name)}…`);
        await switchChain(p.chain);
        renderConnect();
      }
      // Again just before signing: the review may have sat open a while.
      setStatus(key, 'Checking…');
      const { data } = await preflightSend(p, to);
      setStatus(key, 'Confirm the transfer in your wallet…');
      const hash = await sendTx(data, p.nfpm);
      setStatus(key, `Sending ${txLink(hash, p.chain)}…`);
      const rc = await waitReceipt(hash, chain.rpcs);
      if (rc.status !== '0x1') throw new Error('Transaction reverted ' + hash);
      // The row leaves the list on the refresh that follows, so say it up top
      // too; it stays on the row while the 9mm data lags the chain.
      const sent = `Sent ${esc(p.token0.symbol)} / ${esc(p.token1.symbol)} #${esc(p.id)} to <span class="mono">${esc(Y.toChecksum(to))}</span> ${txLink(hash, p.chain)}`;
      state.noticeHtml = sent;
      setStatus(key, sent, 'ok');
      return true;
    } catch (e) {
      setStatus(key, esc(e && e.code === 4001 ? 'Rejected in wallet.' : (e.message || String(e))), 'bad');
      return false;
    }
  }

  function simpleConfirm(title, text) {
    return new Promise((resolve) => {
      const root = $('modalRoot');
      root.innerHTML = `<div class="modal-bg" id="mbg"><div class="modal" role="dialog" aria-modal="true">
        <h2>${esc(title)}</h2><p class="note" style="margin-top:0">${esc(text)}</p>
        <div class="modal-actions"><button class="btn" type="button" id="mNo">Cancel</button><button class="btn primary" type="button" id="mYes">Continue</button></div>
      </div></div>`;
      const done = (v) => { root.innerHTML = ''; resolve(v); };
      $('mNo').onclick = () => done(false);
      $('mYes').onclick = () => done(true);
      $('mbg').onclick = (e) => { if (e.target.id === 'mbg') done(false); };
    });
  }

  function settingsModal() {
    const f = state.prefs;
    const root = $('modalRoot');
    root.innerHTML = `<div class="modal-bg" id="mbg"><div class="modal" role="dialog" aria-modal="true">
      <h2>Settings</h2>
      <div class="settings-grid">
        <label>Slippage tolerance (%)<input type="number" id="sSlip" min="0.1" max="5" step="0.1" value="${(f.slippageBps / 100).toFixed(1)}"></label>
        <label>Token approvals
          <select id="sAppr">
            <option value="exact"${f.approve === 'exact' ? ' selected' : ''}>Exact amount each time</option>
            <option value="unlimited"${f.approve === 'unlimited' ? ' selected' : ''}>Unlimited (fewer prompts)</option>
          </select>
        </label>
        <label>Collected WPLS / WETH
          <select id="sUnwrap">
            <option value="keep"${f.unwrapNative ? '' : ' selected'}>Keep wrapped</option>
            <option value="native"${f.unwrapNative ? ' selected' : ''}>Receive as PLS / ETH</option>
          </select>
        </label>
      </div>
      <p class="note">Approvals go to each DEX's own position manager (${Object.values(Y.DEXES).map((d) => `${esc(d.label)} <span class="mono">${d.nfpm.slice(0, 8)}…</span>`).join(', ')}), so a token approved on one DEX still needs approving on another. Exact approvals cost an extra prompt per token each time; unlimited ones are remembered by the token until you revoke them.
        "Receive as PLS / ETH" applies to Collect only: compounding always re-adds the fees as WPLS / WETH.</p>
      <div class="modal-actions"><button class="btn" type="button" id="mNo">Cancel</button><button class="btn primary" type="button" id="mYes">Save</button></div>
    </div></div>`;
    const done = () => { root.innerHTML = ''; };
    $('mNo').onclick = done;
    $('mbg').onclick = (e) => { if (e.target.id === 'mbg') done(); };
    $('mYes').onclick = () => {
      const slip = Math.min(5, Math.max(0.1, parseFloat($('sSlip').value) || 1));
      f.slippageBps = Math.round(slip * 100);
      f.approve = $('sAppr').value === 'unlimited' ? 'unlimited' : 'exact';
      f.unwrapNative = $('sUnwrap').value === 'native';
      savePrefs(); done(); renderList();
    };
  }

  /** A short-lived message about an action (wallet, network), not a load failure. */
  function showError(msg) { state.notice = msg; renderBanner(); setTimeout(() => { if (state.notice === msg) { state.notice = null; renderBanner(); } }, 8000); }

  // ---------- wallet list ----------
  function addWallets(text) {
    const found = (text.match(/0x[0-9a-fA-F]{40}/g) || []).map((a) => a.toLowerCase());
    let added = 0;
    for (const a of found) {
      if (walletIndex(a) >= 0) continue;
      state.wallets.push({ address: a, label: '' });
      added++;
    }
    if (!found.length) { showError('No 0x addresses found in that text.'); return; }
    saveWallets();
    $('addInput').value = '';
    if (added) refresh(); else render();
  }

  // ---------- events ----------
  document.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    const addr = el.dataset.addr;
    const find = () => state.groups.find((g) => g.key === el.dataset.key);
    if (act === 'filterWallet') {
      state.prefs.wallet = state.prefs.wallet === addr ? 'all' : addr; savePrefs(); render();
    } else if (act === 'rename') {
      e.stopPropagation();
      const w = state.wallets[walletIndex(addr)];
      const name = prompt('Label for ' + shortAddr(addr), w.label || '');
      if (name != null) { w.label = name.trim().slice(0, 40); saveWallets(); render(); }
    } else if (act === 'remove') {
      e.stopPropagation();
      if (!confirm('Stop tracking ' + walletName(addr) + '?')) return;
      state.wallets = state.wallets.filter((w) => w.address !== addr);
      if (state.prefs.wallet === addr) state.prefs.wallet = 'all';
      saveWallets(); savePrefs();
      state.positions = state.positions.filter((p) => p.owner !== addr);
      state.groups = Y.buildGroups(state.positions);
      render();
    } else if (act === 'sort') {
      const k = el.dataset.key;
      if (state.prefs.sort === k) state.prefs.dir = state.prefs.dir === 'desc' ? 'asc' : 'desc';
      else { state.prefs.sort = k; state.prefs.dir = k === 'pair' || k === 'wallet' ? 'asc' : 'desc'; }
      savePrefs(); render();
    } else if (act === 'connect') {
      e.stopPropagation();
      const list = availableProviders();
      if (list.length === 1) connect(list[0]);
      else { state.pickerOpen = !state.pickerOpen; renderConnect(); }
    } else if (act === 'pick') {
      e.stopPropagation();
      connect(availableProviders()[Number(el.dataset.i)]);
    } else if (act === 'disconnect') {
      disconnect();
    } else if (act === 'netMenu') {
      state.netMenuOpen = !state.netMenuOpen; renderConnect();
    } else if (act === 'pickNet') {
      const key = el.dataset.chain;
      state.netMenuOpen = false;
      if (!Y.CHAINS[key] || Y.CHAINS[key].id === state.chainId) { renderConnect(); return; }
      state.switching = true; renderConnect();
      try {
        await switchChain(key);
      } catch (err) {
        showError(err && err.code === 4001 ? 'Network switch rejected in wallet.' : 'Could not switch network: ' + (err.message || err));
      } finally {
        state.switching = false; render();
      }
    } else if (act === 'trackMe') {
      addWallets(state.account);
    } else if (act === 'compound' || act === 'collect') {
      const p = state.positions.find((x) => x.uid === el.dataset.uid);
      if (!p || state.running) return;
      const g = actionGroup(p, act);
      state.running = true; renderList();
      const ok = await runGroup(g, act);
      state.running = false;
      if (ok) await refresh(); else { renderList(); renderIdeas(); }
    } else if (act === 'copyNum') {
      try { await navigator.clipboard.writeText(el.dataset.v); } catch (_) { return; }
      el.classList.add('copied'); setTimeout(() => el.classList.remove('copied'), 1200);
    } else if (act === 'ideaHide' || act === 'ideaUnhide') {
      setHidden(el.dataset.key, act === 'ideaUnhide' ? undefined : el.dataset.gain === '' ? null : Number(el.dataset.gain));
      renderIdeas();
    } else if (act === 'ideasOpen') {
      state.ideasOpen[el.dataset.sec] = !state.ideasOpen[el.dataset.sec]; renderIdeas();
    } else if (act === 'ideasMore') {
      state.ideasOpen.more = state.ideasOpen.more === el.dataset.sec ? null : el.dataset.sec; renderIdeas();
    } else if (act === 'ideaAdd' || act === 'ideaTopup' || act === 'ideaCollect') {
      const idea = (state.walletIdeas || []).find((x) => x.key === el.dataset.idea);
      if (!idea || state.running) return;
      state.running = true; renderList(); renderIdeas();
      // Straight at the position the idea names, whatever Compound by pair says.
      const pairOf = (p) => ({ ...(pairGroupOf(p) || soloGroup(p)), statusKey: p.uid });
      const ok = act === 'ideaAdd' ? await runAdd(idea.p, { direct: true })
        : act === 'ideaTopup' ? await runGroup(pairOf(idea.p), 'compound', { start: 1 })
          : await runGroup({ ...idea.g, statusKey: idea.g.positions[0].uid }, 'collect');
      state.running = false;
      if (ok) await refresh(); else { renderList(); renderIdeas(); }
    } else if (act === 'add') {
      const p = state.positions.find((x) => x.uid === el.dataset.uid);
      if (!p || state.running) return;
      state.running = true; renderList();
      const ok = await runAdd(p);
      state.running = false;
      if (ok) await refresh(); else { renderList(); renderIdeas(); }
    } else if (act === 'send') {
      const p = state.positions.find((x) => x.uid === el.dataset.uid);
      if (!p || state.running) return;
      state.running = true; renderList();
      const covered = await gasForSend(p);
      const res = covered ? await sendModal(p) : null;
      if (!res) { state.running = false; renderList(); renderIdeas(); return; }
      const ok = await runSend(p, res.to);
      state.running = false;
      if (ok) await refresh(); else { renderList(); renderIdeas(); }
    } else if (act === 'compoundAll') {
      compoundAll();
    } else if (act === 'net') {
      const p = state.positions.find((x) => x.uid === el.dataset.uid);
      if (!p || state.netPopUid === p.uid) closeNetPop();
      else openNetPop(el, p);
    }
  });
  document.addEventListener('click', (e) => {
    // A click that re-rendered its own button leaves e.target detached; that
    // click belonged to the picker, so it must not close it.
    if (state.pickerOpen && e.target.isConnected && !e.target.closest('#connectArea')) { state.pickerOpen = false; renderConnect(); }
    if (state.netMenuOpen && e.target.isConnected && !e.target.closest('.net-switch')) { state.netMenuOpen = false; renderConnect(); }
    if (state.netPopUid && e.target.isConnected && !e.target.closest('#netPop, [data-act="net"]')) closeNetPop();
  });

  $('addBtn').addEventListener('click', () => addWallets($('addInput').value));
  $('addInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); addWallets($('addInput').value); } });
  $('maskBtn').addEventListener('click', () => { state.prefs.mask = !state.prefs.mask; savePrefs(); render(); });
  $('settingsBtn').addEventListener('click', settingsModal);
  $('forgetBtn').addEventListener('click', () => {
    if (!confirm('Forget every tracked wallet and setting stored by this page in this browser?')) return;
    store.del(K.wallets); store.del(K.prefs); store.del(K.rdns); store.del(K.hidden);
    state.hiddenIdeas = {}; state.wallets = []; state.prefs = Object.assign({}, DEFAULT_PREFS);
    state.positions = []; state.groups = []; state.updatedAt = null; state.status = {};
    render();
  });
  $('byPairChk').addEventListener('change', (e) => { state.prefs.byPair = e.target.checked; savePrefs(); render(); });
  $('sortSel').addEventListener('change', (e) => { state.prefs.sort = e.target.value; savePrefs(); render(); });
  $('dirBtn').addEventListener('click', () => { state.prefs.dir = state.prefs.dir === 'desc' ? 'asc' : 'desc'; savePrefs(); render(); });
  $('qInput').addEventListener('input', (e) => { state.prefs.q = e.target.value.trim(); savePrefs(); renderSummary(); renderList(); });
  $('dexSel').addEventListener('change', (e) => { state.prefs.dex = e.target.value; savePrefs(); render(); });
  $('chainSel').addEventListener('change', (e) => { state.prefs.chain = e.target.value; savePrefs(); render(); });
  $('inRangeChk').addEventListener('change', (e) => { state.prefs.inRange = e.target.checked; savePrefs(); render(); });
  $('minClaim').addEventListener('input', (e) => { state.prefs.minClaim = Math.max(0, parseFloat(e.target.value) || 0); savePrefs(); renderSummary(); renderList(); });

  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.netPopUid) closeNetPop(); });

  // site menu
  const nb = $('siteNavBtn'), nm = $('siteNavMenu');
  nb.addEventListener('click', (e) => { e.stopPropagation(); const open = nm.classList.toggle('hidden') === false; nb.setAttribute('aria-expanded', open); });
  document.addEventListener('click', () => { nm.classList.add('hidden'); nb.setAttribute('aria-expanded', 'false'); });
  // The iOS app opens the arcade at ?embed=1 in a web view, and its links drop
  // the param, so remember it for the session. LP Yield stays hidden in there:
  // App Review objects to in-app links to wallet tools that sign transactions.
  let embedded = new URLSearchParams(location.search).get('embed') === '1';
  try { if (embedded) sessionStorage.setItem('ccEmbed', '1'); else embedded = sessionStorage.getItem('ccEmbed') === '1'; } catch (_) { /* storage blocked */ }
  if (!embedded) nm.querySelectorAll('a[data-app-hide]').forEach((a) => { a.hidden = false; });

  setInterval(() => { const u = $('updatedAt'); if (u) u.textContent = 'Updated ' + ago(state.updatedAt); }, 15000);

  // ---------- boot ----------
  if (state.prefs.wallet !== 'all' && walletIndex(state.prefs.wallet) < 0) state.prefs.wallet = 'all';
  // The DEX filter matches by name; older saved values were DEX keys, and
  // "9mm" on Ethereum is now Watergun, so anything that is not a current name
  // resets.
  if (state.prefs.dex !== 'all' && !Object.values(Y.DEXES).some((d) => d.label === state.prefs.dex)) state.prefs.dex = 'all';
  render();
  refresh();
  setTimeout(silentReconnect, 400); // give EIP-6963 wallets a moment to announce
})();
