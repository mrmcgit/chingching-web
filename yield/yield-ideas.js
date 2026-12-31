/* LP Yield recommendations: what the connected wallet could add or compound, and
 * which positions would earn more in another pool of the same two tokens.
 *
 * No DOM here, so it can be run from Node (tools/test-lp-yield.js).
 *
 * How pools are compared. Every V3 pool keeps a running total of fees paid per
 * unit of liquidity (feeGrowthGlobal). Its change over the last 24 hours and 7
 * days, read from the chain, says exactly what a unit of in-range liquidity
 * earned, after the protocol's cut, on every DEX alike. No indexer's TVL or fee
 * figures are involved, which matters because each DEX's mean something else.
 * New liquidity thins that out, so an estimate for money moving in is scaled by
 * L / (L + what you add).
 */
(function (root) {
  'use strict';
  const Y = typeof module !== 'undefined' && module.exports ? require('./yield-core.js') : root.YieldCore;
  const { num, toAddr, word, addrWord, wordsOf, SEL, DEXES, chainOf, wrapperOf } = Y;

  const Q96 = 2 ** 96, Q128 = 2 ** 128;
  const MAX_TICK = 887272;
  const WINDOWS = [1, 7]; // days

  // What makes an idea worth showing.
  const RULES = {
    minMoveUsd: 10,        // a smaller position isn't worth the clicks
    minTvlUsd: 1000,       // thinner pools' fees come in one-off spikes
    maxShare: 0.5,         // past half the active liquidity you'd be earning mostly from yourself
    maxApr: 1000,          // the page's own ceiling: above it the estimate is noise
    maxPriceGap: 0.03,     // a pool this far off the position's own is stale
    minBetter: 1.2,        // 20% more than now
    minGainYear: 1,        // dollars
    maxPaybackDays: 30,
    minIdeaUsd: 1,         // smallest amount an add or compound idea is about
    minNewPoolUsd: 10,
    minNewPoolTvl: 5000,
    minNewPoolApr: 5,
    hiddenReturns: 2,      // a hidden idea comes back at this many times its worth
  };
  // Gas for a full move, on the high side: remove and collect 300k, two
  // approvals 120k, open 480k (an add alone measured 209k to 504k).
  const MOVE_GAS = 900000;

  // PulseX V1 and V2, where most PulseChain swaps go (the same factories the
  // app reads: FallbackPriceFeeds.swift). Only used to price a swap.
  const V2 = { pulsechain: { factories: ['0x1715a3e4a142d8b698131108995174f37aeba10d', '0x29ea7545def87022badc76323f373ea1e707c523'], fee: 0.0029 } };
  const GET_PAIR = '0xe6a43905', GET_RESERVES = '0x0902f1ac'; // getPair(address,address), getReserves()

  // The only tokens a pool may hold to be suggested as a new one. Anyone can
  // airdrop a token, open a pool for it, trade with themselves and so give it a
  // price, a TVL and fees; its symbol can be anything too. So this goes by
  // address, never by what a list or a pool says. Each symbol() and name() read
  // on-chain 2026-12-28; the app uses the same addresses. `bridged` ones share
  // their symbol with a PulseChain token.
  const KNOWN = { pulsechain: {
    '0xa1077a294dde1b09bb078844df40758a5d0f9a27': { symbol: 'WPLS' },
    '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2': { symbol: 'native WETH' },
    '0x2b591e99afe9f32eaa6214f7b7629768c40eeb39': { symbol: 'HEX' },
    '0x95b303987a60c71504d99aa1b13b4da07b0790ab': { symbol: 'PLSX' },
    '0x2fa878ab3f87cc1c9737fc071108f904c0b0c95d': { symbol: 'INC' },
    '0x57fde0a71132198bbec939b98976993d8d89d225': { symbol: 'HEX', bridged: true },
    '0x02dcdd04e3f455d838cd1249292c58f3b79e3c3c': { symbol: 'WETH', bridged: true },
    '0xefd766ccb38eaf1dfd701853bfce31359239f305': { symbol: 'DAI', bridged: true },
    '0x15d38573d2feeb82e7ad5187ab8c1d52810b1f07': { symbol: 'USDC', bridged: true },
    '0x0cb6f5a34ad42ec934882a05265a7d5f59b51a2f': { symbol: 'USDT', bridged: true },
    '0xb17d901469b9208b17d916112988a3fed19b5ca1': { symbol: 'WBTC', bridged: true },
  } };
  const known = (chain, addr) => (KNOWN[chain] && KNOWN[chain][String(addr).toLowerCase()]) || null;

  // ---------- pairs ----------
  /** WPLS, native WETH and PLS are one asset here; anything else is itself. */
  const norm = (chain, addr) => (wrapperOf(chain, addr) ? 'native' : addr);
  const pairKey = (chain, a, b) => chain + '|' + [norm(chain, a), norm(chain, b)].sort().join('|');
  const pairKeyOf = (p) => pairKey(p.chain, p.token0.address, p.token1.address);
  const sorted = (a, b) => (BigInt(a) < BigInt(b) ? [a, b] : [b, a]);

  /** The same pair written with each of the chain's native wrappers. */
  function variants(chain, a, b) {
    const forms = (x) => (wrapperOf(chain, x) ? chainOf(chain).wrappers.map((w) => w.address) : [x]);
    // Both sides native (native WETH / WPLS): only that exact pair makes sense.
    if (wrapperOf(chain, a) && wrapperOf(chain, b)) return [sorted(a, b)];
    return forms(a).flatMap((x) => forms(b).map((y) => sorted(x, y)));
  }

  // ---------- reads ----------
  async function reads(list, chain, block, rpcs) {
    const chunks = [];
    for (let i = 0; i < list.length; i += 100) chunks.push(list.slice(i, i + 100));
    const out = await Promise.all(chunks.map((c) => Y.multiRead(c, chain, block, rpcs)));
    return out.flat();
  }

  /** Every pool of these pairs on the chain's DEXes: [{ id, dex, fee }]. */
  async function findPools(chainKey, pairs) {
    const chain = chainOf(chainKey), list = [], meta = [], seen = new Set();
    for (const [a, b] of pairs.flatMap(([x, y]) => variants(chainKey, x, y))) {
      if (seen.has(a + b)) continue;
      seen.add(a + b);
      for (const [dex, d] of Object.entries(DEXES)) {
        if (d.chain !== chainKey) continue;
        const args = addrWord(a) + addrWord(b);
        if (!d.tiers) { list.push([d.factory, SEL.poolByPair + args]); meta.push({ dex, fee: null }); }
        else for (const t of d.tiers) { list.push([d.factory, SEL.getPool + args + word(t)]); meta.push({ dex, fee: t }); }
      }
    }
    const res = await reads(list, chain, 'latest', chain.rpcs);
    const pools = [];
    res.forEach((r, i) => {
      if (!r) return;
      const w = wordsOf(r)[0];
      if (w) pools.push({ id: toAddr(w), ...meta[i], chain: chainKey });
    });
    return pools;
  }

  /**
   * Live state and fee growth for pools [{ id, dex, chain, fee }], as
   * { poolId: { ...pool, token0, token1, sqrtPrice, tick, liquidity, spacing,
   * bal0, bal1, growth: { 1: { d0, d1, days }, 7: {...} } } }. A pool younger
   * than a window has no entry for it. Two reads into the past, in one
   * Multicall3 batch each; if either fails this throws, since without both
   * nothing can be compared.
   */
  async function readPools(chainKey, pools) {
    const chain = chainOf(chainKey);
    const uniq = [...new Map(pools.map((p) => [p.id, p])).values()];
    if (!uniq.length) return {};
    const growthSel = (p) => (DEXES[p.dex].feeGrowth || ['feeGrowth0', 'feeGrowth1']).map((k) => SEL[k]);
    const first = await reads(uniq.flatMap((p) => [
      [p.id, SEL[DEXES[p.dex].poolState || 'slot0']], [p.id, SEL.liquidity],
      [p.id, '0x0dfe1681'], [p.id, '0xd21220a7'], [p.id, SEL.tickSpacing], // token0(), token1()
    ]), chain, 'latest', chain.rpcs);
    const live = [];
    uniq.forEach((p, i) => {
      const [st, liq, t0, t1, sp] = first.slice(i * 5, i * 5 + 5);
      if (!st || !liq || !t0 || !t1 || !sp) return;
      const w = wordsOf(st), L = wordsOf(liq)[0];
      if (!w[0] || L === 0n) return;
      live.push({ ...p, token0: toAddr(wordsOf(t0)[0]), token1: toAddr(wordsOf(t1)[0]), sqrtPrice: w[0].toString(),
        tick: Number(BigInt.asIntN(24, w[1])), liquidity: L.toString(), spacing: Number(wordsOf(sp)[0]),
        // Algebra's fee moves; its state carries the one in force.
        fee: p.fee == null ? Number(w[2]) : p.fee, growth: {} });
    });
    if (!live.length) return {};
    const growthReads = live.flatMap((p) => growthSel(p).map((s) => [p.id, s]));
    const nowBlock = await Y.rpcCall('eth_blockNumber', [], chain.archiveRpcs);
    const head = parseInt(nowBlock, 16);
    // The clock is read in the same batches, so a window is as long as it really was.
    const at = (block) => reads([[chain.multicall3, SEL.blockTime], ...growthReads], chain, block, chain.archiveRpcs);
    const [bals, now, ...past] = await Promise.all([
      reads(live.flatMap((p) => [[p.token0, SEL.balanceOf + addrWord(p.id)], [p.token1, SEL.balanceOf + addrWord(p.id)]]), chain, 'latest', chain.rpcs),
      at(nowBlock),
      ...WINDOWS.map((d) => at('0x' + (head - d * chain.blocksPerDay).toString(16))),
    ]);
    const out = {};
    live.forEach((p, i) => {
      p.bal0 = bals[2 * i] ? wordsOf(bals[2 * i])[0] : 0n;
      p.bal1 = bals[2 * i + 1] ? wordsOf(bals[2 * i + 1])[0] : 0n;
      WINDOWS.forEach((d, k) => {
        const old = past[k];
        const get = (set, j) => (set && set[j] ? wordsOf(set[j])[0] : null);
        const vals = [get(now, 1 + 2 * i), get(now, 2 + 2 * i), get(old, 1 + 2 * i), get(old, 2 + 2 * i), get(now, 0), get(old, 0)];
        if (vals.some((v) => v == null)) return;
        p.growth[d] = { d0: BigInt.asUintN(256, vals[0] - vals[2]), d1: BigInt.asUintN(256, vals[1] - vals[3]),
          days: Number(vals[4] - vals[5]) / 86400 };
      });
      out[p.id] = p;
    });
    return out;
  }

  // ---------- maths ----------
  /** { usd0, usd1, d0, d1 } for a pool from one shared price and decimals table. */
  function pricing(pool, tokens) {
    const t0 = tokens[pool.chain + '|' + pool.token0], t1 = tokens[pool.chain + '|' + pool.token1];
    if (!t0 || !t1 || !(t0.usd > 0) || !(t1.usd > 0)) return null;
    return { usd0: t0.usd, usd1: t1.usd, d0: t0.decimals, d1: t1.decimals };
  }

  /** Dollars a day one unit of in-range liquidity earned over the window, or null. */
  function ratePerL(pool, px, days) {
    const g = pool.growth[days];
    if (!g || !(g.days > 0)) return null;
    return ((Number(g.d0) / Q128 / 10 ** px.d0) * px.usd0 + (Number(g.d1) / Q128 / 10 ** px.d1) * px.usd1) / g.days;
  }

  /** Dollars one unit of liquidity is worth in a range at the pool's price. */
  function valuePerL(pool, px, lo, hi) {
    const u = Y.positionAmounts('1000000000000000000', pool.sqrtPrice, pool.tick, lo, hi);
    const v0 = (u.a0 / 1e18 / 10 ** px.d0) * px.usd0, v1 = (u.a1 / 1e18 / 10 ** px.d1) * px.usd1;
    return { v0, v1, total: v0 + v1 };
  }

  const tvlOf = (pool, px) => (Number(pool.bal0) / 10 ** px.d0) * px.usd0 + (Number(pool.bal1) / 10 ** px.d1) * px.usd1;

  /**
   * What `usd` more in a range of this pool would earn a day, per window:
   * { d1, d7, share, addL }. Null when the pool has no 7-day history.
   *
   * `own` is liquidity the same wallet already has active there. New money takes
   * its share of the fees from everyone in the pool, that included, so only what
   * comes from the others counts: with the whole pool yours, adding earns nothing.
   */
  function earning(pool, px, lo, hi, usd, own = 0) {
    const per = valuePerL(pool, px, lo, hi).total, L = num(pool.liquidity);
    const r1 = ratePerL(pool, px, 1), r7 = ratePerL(pool, px, 7);
    if (!(per > 0) || !(L > 0) || r1 == null || r7 == null) return null;
    const addL = usd / per, dilute = Math.max(0, L - own) / (L + addL);
    return { d1: r1 * addL * dilute, d7: r7 * addL * dilute, share: addL / (L + addL), addL };
  }

  /** The wallet's positions active in this pool, biggest first, leaving out `except`. */
  const ownActive = (pool, positions, owner, except) => positions
    .filter((q) => q.owner === owner && q.uid !== except && String(q.poolId).toLowerCase() === pool.id && pool.tick >= q.tickLower && pool.tick < q.tickUpper)
    .sort((a, b) => num(b.liquidity) - num(a.liquidity));
  const liquidityOf = (list) => list.reduce((s, q) => s + num(q.liquidity), 0);

  /** A position's range carried over to a pool that may list the tokens the other way round. */
  function carryRange(p, pool) {
    const same = norm(p.chain, p.token0.address) === norm(p.chain, pool.token0);
    return same ? [p.tickLower, p.tickUpper] : [-p.tickUpper, -p.tickLower];
  }

  function snap(lo, hi, spacing) {
    const lim = Math.floor(MAX_TICK / spacing) * spacing;
    const a = Math.max(-lim, Math.floor(lo / spacing) * spacing), b = Math.min(lim, Math.ceil(hi / spacing) * spacing);
    return [a, Math.max(b, a + spacing)];
  }

  const humanPrice = (pool, px) => Math.pow(num(pool.sqrtPrice) / Q96, 2) * 10 ** (px.d0 - px.d1);

  /** An address for swapping: every native wrapper trades as the main one. */
  const swapToken = (chain, addr) => (wrapperOf(chain, addr) ? chainOf(chain).wrapped : addr);

  /**
   * PulseX reserves for each pair and for each token against WPLS, as
   * { 'tokenA|tokenB' (sorted): [[reserveA, reserveB], ...] }. Empty on a chain
   * with none listed.
   */
  async function readSwapDepth(chainKey, pairs) {
    const v2 = V2[chainKey], chain = chainOf(chainKey), out = {};
    if (!v2 || !pairs.length) return out;
    const keys = new Set();
    for (const [x, y] of pairs) {
      const a = swapToken(chainKey, x), b = swapToken(chainKey, y);
      for (const [m, n] of [[a, b], [a, chain.wrapped], [b, chain.wrapped]]) if (m !== n) keys.add(sorted(m, n).join('|'));
    }
    const ask = [...keys].flatMap((k) => v2.factories.map((f) => ({ k, call: [f, GET_PAIR + k.split('|').map(addrWord).join('')] })));
    const found = await reads(ask.map((x) => x.call), chain, 'latest', chain.rpcs);
    const live = ask.map((x, i) => ({ k: x.k, w: found[i] && wordsOf(found[i])[0] })).filter((x) => x.w);
    const res = await reads(live.map((x) => [toAddr(x.w), GET_RESERVES]), chain, 'latest', chain.rpcs);
    live.forEach((x, i) => { if (res[i]) { const w = wordsOf(res[i]); (out[x.k] ||= []).push([Number(w[0]), Number(w[1])]); } });
    return out;
  }

  /**
   * Cost, as a fraction, of swapping `usd` of `sell` into `buy` by the cheapest
   * route seen: a V3 pool of the pair, PulseX directly, or PulseX through WPLS.
   * Each is its fee plus how far the trade moves the price. The page never
   * swaps; this prices the one the user would make elsewhere, which an
   * aggregator can only better. Null when there is no route.
   */
  function swapCost({ chain, pools, depth, tokens, sell, buy, usd }) {
    const costs = [];
    for (const pool of pools) {
      const px = pricing(pool, tokens);
      if (!px) continue;
      const sp = num(pool.sqrtPrice) / Q96, L = num(pool.liquidity);
      const sell0 = norm(chain, pool.token0) === norm(chain, sell);
      const raw = (usd / (sell0 ? px.usd0 : px.usd1)) * 10 ** (sell0 ? px.d0 : px.d1);
      costs.push(pool.fee / 1e6 + (sell0 ? (raw * sp) / L : raw / (L * sp)));
    }
    const leg = (from, to) => {
      const k = sorted(from, to), t = tokens[chain + '|' + from];
      if (!t || !(t.usd > 0)) return null;
      const raw = (usd / t.usd) * 10 ** t.decimals;
      const each = ((depth && depth[k.join('|')]) || []).map((r) => (k[0] === from ? r[0] : r[1])).filter((r) => r > 0)
        .map((r) => V2[chain].fee + raw / (r + raw));
      return each.length ? Math.min(...each) : null;
    };
    if (V2[chain]) {
      const a = swapToken(chain, sell), b = swapToken(chain, buy), w = chainOf(chain).wrapped;
      costs.push(leg(a, b));
      if (a !== w && b !== w) { const x = leg(a, w), y = leg(w, b); if (x != null && y != null) costs.push(x + y); }
    }
    const ok = costs.filter((c) => c != null && Number.isFinite(c));
    return ok.length ? Math.min(...ok) : null;
  }

  /** How far the price must move to bring an out-of-range position back, as a fraction of today's. */
  function distance(p) {
    if (p.inRange) return 0;
    const below = p.tick < p.tickLower;
    // In terms of token0's price in token1: it must rise when below the range.
    return Math.pow(1.0001, (below ? p.tickLower : p.tickUpper) - p.tick) - 1;
  }

  // ---------- moving to a better pool ----------
  /**
   * For each position, the pool of the same two tokens where the same money
   * would have earned the most, if moving is worth it.
   *
   * In range: the same price range in every other pool, so the only thing that
   * differs is what the pool pays. Out of range: earning nothing, so a range of
   * the same width around today's price, in this pool or another, and the
   * wallet's own in-range positions of the pair.
   *
   * Worth it means: at least 20% more than now over 7 days and more over the
   * last 24 hours too, at least $1 a year, and the cost of moving (gas, plus a
   * swap for an out-of-range position, which holds one token) back in 30 days.
   *
   * Returns { moves, stays, checked, skipped }; moves are sorted by gain, and
   * `stays` are the out-of-range positions not worth moving, with why:
   * 'share' (your money would be most of the pool), 'thin', 'cost', 'low', or
   * 'own' (the wallet's other positions already collect most of the fees). A
   * stay also carries `twin`, those other positions, when there are any:
   * { list, share, week, tvl }.
   */
  function moveIdeas({ positions, pools, tokens, gasUsd, depth = {} }) {
    const byPair = {};
    for (const pool of Object.values(pools)) (byPair[pairKey(pool.chain, pool.token0, pool.token1)] ||= []).push(pool);
    const moves = [], stays = [];
    let checked = 0;
    const skipped = [];
    for (const p of positions) {
      if (!(p.value >= RULES.minMoveUsd)) { skipped.push({ p, why: 'small' }); continue; }
      const family = byPair[pairKeyOf(p)] || [];
      const home = pools[String(p.poolId).toLowerCase()], hpx = home && pricing(home, tokens);
      const homeR7 = hpx && ratePerL(home, hpx, 7), homeR1 = hpx && ratePerL(home, hpx, 1);
      if (homeR7 == null || homeR1 == null) { skipped.push({ p, why: 'nodata' }); continue; }
      checked++;
      const nowInRange = home.tick >= p.tickLower && home.tick < p.tickUpper;
      const now = nowInRange ? { d1: homeR1 * num(p.liquidity), d7: homeR7 * num(p.liquidity) } : { d1: 0, d7: 0 };
      const homePrice = humanPrice(home, hpx);
      const options = [], no = new Set();
      const consider = (pool, lo, hi, into) => {
        const px = pricing(pool, tokens);
        if (!px) return;
        if (tvlOf(pool, px) < RULES.minTvlUsd) { no.add('thin'); return; }
        const flip = norm(p.chain, p.token0.address) !== norm(p.chain, pool.token0);
        const price = flip ? 1 / humanPrice(pool, px) : humanPrice(pool, px);
        if (Math.abs(price / homePrice - 1) > RULES.maxPriceGap) return;
        if (!(pool.tick >= lo && pool.tick < hi)) return;
        const e = earning(pool, px, lo, hi, p.value, liquidityOf(ownActive(pool, positions, p.owner, p.uid)));
        if (!e) return;
        if (e.share > RULES.maxShare) { no.add('share'); return; }
        const apr = (e.d7 * 365 / p.value) * 100;
        if (!Number.isFinite(apr) || apr > RULES.maxApr) return;
        // An out-of-range position holds one token; the new range needs both.
        let swapUsd = 0, needNorm = null, swapFee = 0;
        if (!nowInRange) {
          const v = valuePerL(pool, px, lo, hi);
          const holds0 = home.tick < p.tickLower; // all token0 when the price is under the range
          const heldNorm = norm(p.chain, holds0 ? p.token0.address : p.token1.address);
          const need = norm(p.chain, pool.token0) === heldNorm ? v.v1 : v.v0;
          needNorm = norm(p.chain, holds0 ? p.token1.address : p.token0.address);
          swapUsd = p.value * (need / v.total);
          const [sell, buy] = holds0 ? [p.token0, p.token1] : [p.token1, p.token0];
          const frac = swapCost({ chain: p.chain, pools: family, depth: depth[p.chain], tokens, sell: sell.address, buy: buy.address, usd: swapUsd });
          if (frac == null || frac > 0.1) { no.add('cost'); return; }
          swapFee = frac * swapUsd;
        }
        options.push({ pool, lo, hi, into, apr, d1: e.d1, d7: e.d7, share: e.share, swapUsd, swapFee, needNorm,
          cost: gasUsd(p.chain) * MOVE_GAS + swapFee });
      };
      for (const pool of family) {
        if (nowInRange) {
          if (pool.id === home.id) continue;
          consider(pool, ...snap(...carryRange(p, pool), pool.spacing), null);
        } else {
          const half = (p.tickUpper - p.tickLower) / 2;
          consider(pool, ...snap(pool.tick - half, pool.tick + half, pool.spacing), null);
        }
      }
      if (!nowInRange) {
        for (const q of positions) {
          if (q.uid === p.uid || q.owner !== p.owner || pairKeyOf(q) !== pairKeyOf(p)) continue;
          const pool = pools[String(q.poolId).toLowerCase()];
          if (pool) consider(pool, q.tickLower, q.tickUpper, q);
        }
      }
      // Best over a quarter after paying for the move; an existing position wins a near tie.
      const net = (o) => (o.d7 * 90 - o.cost) * (o.into ? 1.05 : 1);
      const best = options.sort((a, b) => net(b) - net(a))[0];
      // Where the wallet already earns on this pair, the pool it has the most of.
      const twin = nowInRange ? null : family.map((pool) => {
        const list = ownActive(pool, positions, p.owner, p.uid), px = pricing(pool, tokens), r7 = px && ratePerL(pool, px, 7);
        return list.length && r7 != null ? { pool, list, share: Math.min(1, liquidityOf(list) / num(pool.liquidity)), week: r7 * 7 * num(pool.liquidity), tvl: tvlOf(pool, px) } : null;
      }).filter(Boolean).sort((a, b) => b.share - a.share)[0] || null;
      const stay = (why) => { if (!nowInRange) stays.push({ p, twin, why: why !== 'cost' && twin && twin.share > RULES.maxShare ? 'own' : why, distance: distance({ ...p, tick: home.tick, inRange: false }) }); };
      if (!best) { stay(['share', 'cost', 'thin'].find((w) => no.has(w)) || 'thin'); continue; }
      const gain = best.d7 - now.d7, aprNow = (now.d7 * 365 / p.value) * 100;
      if (!(gain * 365 >= RULES.minGainYear) || best.d7 < now.d7 * RULES.minBetter || best.d1 <= now.d1) { stay('low'); continue; }
      const payback = best.cost / gain;
      if (payback > RULES.maxPaybackDays) { stay('cost'); continue; }
      // For an in-range move: a position of the wallet's own already in that pool.
      const mine = !best.into && positions.find((q) => q.uid !== p.uid && q.owner === p.owner && q.inRange
        && String(q.poolId).toLowerCase() === best.pool.id);
      moves.push({ p, ...best, inRange: nowInRange, aprNow, apr1: (best.d1 * 365 / p.value) * 100, apr1Now: (now.d1 * 365 / p.value) * 100,
        gainYear: gain * 365, payback, mine: mine || null, samePool: best.pool.id === home.id,
        sameTokens: best.pool.token0 === home.token0 && best.pool.token1 === home.token1, distance: distance({ ...p, tick: home.tick, inRange: nowInRange }) });
    }
    moves.sort((a, b) => b.gainYear - a.gainYear);
    return { moves, stays, checked, skipped, poolCount: Object.keys(pools).length };
  }

  // ---------- pools the wallet could join ----------
  /**
   * The bigger V3 pools on PulseChain, from each DEX's public list, as
   * [{ id, dex, fee, chain, tokens: [{ address, symbol, decimals, usd }] }].
   * The lists only say which pools exist: what they pay is read on-chain, and
   * only pools of two KNOWN tokens are kept.
   * A DEX whose list fails is left out.
   */
  async function topPools() {
    const json = async (url, opts) => {
      const r = await Y.fetchT(url, opts || { method: 'GET' }, 15000);
      if (!r.ok) throw new Error(new URL(url).host + ' HTTP ' + r.status);
      return r.json();
    };
    const tok = (address, decimals, usd) => ({ address: String(address).toLowerCase(), decimals: num(decimals), usd: num(usd) });
    const lists = await Promise.allSettled([
      json(Y.CFG.nineMmApi + '/pools?sort=tvl&protocol=v3&limit=100').then((j) => (j.data || []).map((p) => ({
        id: p.address.toLowerCase(), dex: '9mm', fee: p.feeTier,
        tokens: [p.token0, p.token1].map((t) => tok(t.address, t.decimals, t.priceUsd && t.priceUsd.value)) }))),
      json(Y.CFG.lbsPools).then((j) => (j.rows || []).map((p) => ({
        id: p.id.toLowerCase(), dex: 'lbs', fee: p.feeTier,
        tokens: [p.token0, p.token1].map((t) => tok(t.id, t.decimals, 0)) }))),
      Y.gql(`{ bundles(first: 1) { maticPriceUSD } pools(first: 60, orderBy: totalValueLockedUSD, orderDirection: desc) {
        id token0 { id symbol decimals derivedMatic } token1 { id symbol decimals derivedMatic } } }`, Y.CFG.switchSubgraph).then((d) => {
        const pls = num(d.bundles[0] && d.bundles[0].maticPriceUSD);
        return d.pools.map((p) => ({ id: p.id.toLowerCase(), dex: 'switch', fee: null,
          tokens: [p.token0, p.token1].map((t) => tok(t.id, t.decimals, num(t.derivedMatic) * pls)) }));
      }),
    ]);
    return lists.flatMap((r) => (r.status === 'fulfilled' ? r.value : []))
      .filter((p) => p.tokens.every((t) => known('pulsechain', t.address)))
      .map((p) => ({ ...p, chain: 'pulsechain', tokens: p.tokens.map((t) => ({ ...t, ...known('pulsechain', t.address) })) }));
  }

  /**
   * Pools the wallet could join with tokens it holds on both sides, that it has
   * no position in yet. `held(chain, address)` is the dollars it could put in
   * for that token (every wrapper and spare native counted for a wrapped side).
   * Rated by what the pool's liquidity earned on average, since there's no range
   * to go by. One per pair.
   */
  function newPoolIdeas({ pools, tokens, held, have }) {
    const best = {};
    for (const pool of Object.values(pools)) {
      const key = pairKey(pool.chain, pool.token0, pool.token1), px = pricing(pool, tokens);
      if (!known(pool.chain, pool.token0) || !known(pool.chain, pool.token1)) continue; // as the pool itself reports them
      if (have.has(key) || !px || wrapperOf(pool.chain, pool.token0) && wrapperOf(pool.chain, pool.token1)) continue;
      const tvl = tvlOf(pool, px), r7 = ratePerL(pool, px, 7), r1 = ratePerL(pool, px, 1);
      if (tvl < RULES.minNewPoolTvl || r7 == null || !(r1 > 0)) continue;
      // Our prices must agree with the pool's own, or one of the tokens is mispriced.
      if (Math.abs((px.usd0 / px.usd1) / humanPrice(pool, px) - 1) > 0.05) continue;
      const usd = 2 * Math.min(held(pool.chain, pool.token0), held(pool.chain, pool.token1));
      if (!(usd >= RULES.minNewPoolUsd)) continue;
      const day = r7 * num(pool.liquidity), apr = (day * 365 / (tvl + usd)) * 100;
      if (!(apr >= RULES.minNewPoolApr) || apr > RULES.maxApr) continue;
      const idea = { pool, tvl, usd, apr, gainYear: (usd * apr) / 100 };
      if (!best[key] || idea.gainYear > best[key].gainYear) best[key] = idea;
    }
    return Object.values(best).filter((x) => x.gainYear >= RULES.minGainYear).sort((a, b) => b.gainYear - a.gainYear);
  }

  /**
   * Whether an idea the user hid stays hidden: until it's worth twice what it
   * was then. `entry` is { gain }, dollars a year, or a null gain for a note
   * with no figure, which stays hidden.
   */
  const stillHidden = (entry, gain) => !!entry && (entry.gain == null || !(gain >= entry.gain * RULES.hiddenReturns));

  const api = { stillHidden, RULES, MOVE_GAS, KNOWN, known, norm, pairKey, pairKeyOf, variants, findPools, readPools, topPools,
    pricing, ratePerL, valuePerL, tvlOf, earning, ownActive, liquidityOf, carryRange, snap, readSwapDepth, swapCost, distance, moveIdeas, newPoolIdeas };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.YieldIdeas = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
