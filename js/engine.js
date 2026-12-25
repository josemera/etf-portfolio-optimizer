// ══════════════════════════════════════════════════════════════════════════
// Calculation engine — pure functions, no DOM. Loaded by index.html and by the
// Node test suite (test/engine.test.js).
//
// Conventions
//   cum[t]      Float64Array(numMonths + 1), cum[t][0] = 1, cum[t][i] = growth of $1
//               after the first i monthly returns. Index i is a month *boundary*:
//               i = 0 is the open of the first data month.
//   weights     integer units per ticker summing to UNITS (1 unit = 1%).
//   path        Float64Array(len + 1), portfolio value at each boundary, path[0] = 1.
//   percentages CAGR, drawdown, volatility … are returned in percent (12.3 = 12.3%).
// ══════════════════════════════════════════════════════════════════════════

export const UNITS = 100;
export const REBALANCE_EVERY = { none: 0, annual: 12, quarterly: 3 };

export function buildCum(returns, tickers, numMonths) {
  const cum = {};
  for (const t of tickers) {
    const c = new Float64Array(numMonths + 1);
    c[0] = 1;
    const r = returns[t] || [];
    for (let i = 0; i < numMonths; i++) c[i + 1] = c[i] * (1 + (r[i] == null ? 0 : r[i]) / 100);
    cum[t] = c;
  }
  return cum;
}

/**
 * Risk-adjusted score. For CAGR >= 0 this is CAGR / DD^w. A plain ratio ranks losing
 * portfolios backwards (a deeper drawdown makes a negative score *less* negative), so
 * for CAGR < 0 the drawdown multiplies instead of divides. The function is continuous
 * at 0, always increasing in CAGR and always decreasing in drawdown.
 */
export function scoreFunc(cagr, dd, w) {
  const d = Math.pow(Math.max(dd, 0.01), w);
  return cagr >= 0 ? cagr / d : cagr * d;
}

/** Deterministic PRNG (mulberry32) so every run of the app gives the same answer. */
export function makeRng(seed) {
  let a = seed | 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * True if boundary index `idx` is a rebalance point: the open of a calendar period
 * (January for annual, Jan/Apr/Jul/Oct for quarterly), i.e. trades happen at the
 * prior month's close.
 */
export function isRebalanceBoundary(idx, every, dataStartMonth = 1) {
  if (!every) return false;
  return ((dataStartMonth - 1 + idx) % 12) % every === 0;
}

// ── Simulation ───────────────────────────────────────────────────────────────

/**
 * Month-by-month simulation of fixed target weights.
 *   every     0 = buy & hold (weights drift), 12 = annual, 3 = quarterly rebalance
 *   costRate  cost per dollar traded (0.001 = 10 bps), charged on buys + sells
 * Returns the portfolio path plus, with detail, per-ticker position values (before
 * any rebalance at that boundary) and cumulative P&L contribution.
 */
export function simulate(cum, tickers, weights, startIdx, len, opts = {}) {
  const { every = 0, costRate = 0, dataStartMonth = 1, detail = false } = opts;
  const n = tickers.length;
  const total = weights.reduce((s, x) => s + x, 0);
  const path = new Float64Array(len + 1);
  path[0] = 1;
  const positions = detail ? tickers.map(() => new Float64Array(len + 1)) : null;
  const contrib = detail ? tickers.map(() => new Float64Array(len + 1)) : null;
  const out = { path, positions, contrib, turnover: 0, rebalances: 0, costPaid: 0 };
  if (!(total > 0) || len <= 0) return out;
  const target = weights.map(x => x / total);
  const h = target.slice();
  if (detail) for (let i = 0; i < n; i++) positions[i][0] = h[i];
  for (let m = 1; m <= len; m++) {
    const idx = startIdx + m;
    let v = 0;
    for (let i = 0; i < n; i++) {
      if (h[i] !== 0) {
        const grown = h[i] * cum[tickers[i]][idx] / cum[tickers[i]][idx - 1];
        if (detail) contrib[i][m] = contrib[i][m - 1] + (grown - h[i]);
        h[i] = grown;
        v += grown;
      } else if (detail) contrib[i][m] = contrib[i][m - 1];
    }
    if (detail) for (let i = 0; i < n; i++) positions[i][m] = h[i];
    if (m < len && isRebalanceBoundary(idx, every, dataStartMonth)) {
      let traded = 0;
      for (let i = 0; i < n; i++) traded += Math.abs(v * target[i] - h[i]);
      const cost = costRate * traded;
      out.turnover += traded / (2 * v);
      out.rebalances++;
      out.costPaid += cost;
      v -= cost;
      for (let i = 0; i < n; i++) h[i] = v * target[i];
    }
    path[m] = v;
  }
  return out;
}

// ── Path statistics ──────────────────────────────────────────────────────────

/**
 * Full metric set for a value path (monthly boundaries).
 * Sharpe and Sortino use the arithmetic mean of monthly returns, annualized by sqrt(12),
 * against `rfAnnual` (percent per year, default 0).
 */
export function pathStats(path, opts = {}) {
  const { rfAnnual = 0 } = opts;
  const n = path.length - 1;
  const empty = { months: Math.max(n, 0), cagr: 0, totalReturn: 0, dd: 0, vol: 0, sharpe: 0, sortino: 0, ulcer: 0,
    underwaterMonths: 0, ddPeak: 0, ddTrough: 0, ddRecovery: null, worst12: null, best12: null, worstMonth: 0, bestMonth: 0 };
  if (n <= 0 || !(path[0] > 0)) return empty;
  const rf = rfAnnual / 100 / 12;
  let peak = path[0], peakIdx = 0, maxDD = 0, ddPeak = 0, ddTrough = 0;
  let sum = 0, sumSq = 0, downSq = 0, ddSq = 0;
  let worstMonth = Infinity, bestMonth = -Infinity;
  let underwaterStart = 0, underwater = 0;
  for (let i = 1; i <= n; i++) {
    const r = path[i] / path[i - 1] - 1;
    sum += r; sumSq += r * r;
    const ex = r - rf;
    if (ex < 0) downSq += ex * ex;
    if (r < worstMonth) worstMonth = r;
    if (r > bestMonth) bestMonth = r;
    if (path[i] >= peak) { peak = path[i]; peakIdx = i; underwaterStart = i; }
    else {
      const d = (peak - path[i]) / peak;
      ddSq += d * d;
      if (d > maxDD) { maxDD = d; ddPeak = peakIdx; ddTrough = i; }
      if (i - underwaterStart > underwater) underwater = i - underwaterStart;
    }
  }
  const mean = sum / n;
  const variance = n > 1 ? Math.max((sumSq - n * mean * mean) / (n - 1), 0) : 0;
  const sd = Math.sqrt(variance);
  const downDev = Math.sqrt(downSq / n);
  let ddRecovery = null;
  if (maxDD > 0) {
    for (let i = ddTrough + 1; i <= n; i++) if (path[i] >= path[ddPeak]) { ddRecovery = i; break; }
  }
  let worst12 = null, best12 = null;
  if (n >= 12) {
    worst12 = Infinity; best12 = -Infinity;
    for (let i = 12; i <= n; i++) {
      const r = path[i] / path[i - 12] - 1;
      if (r < worst12) worst12 = r;
      if (r > best12) best12 = r;
    }
    worst12 *= 100; best12 *= 100;
  }
  return {
    months: n,
    cagr: (Math.pow(path[n] / path[0], 12 / n) - 1) * 100,
    totalReturn: (path[n] / path[0] - 1) * 100,
    dd: maxDD * 100,
    vol: sd * Math.sqrt(12) * 100,
    sharpe: sd > 0 ? (mean - rf) / sd * Math.sqrt(12) : 0,
    sortino: downDev > 0 ? (mean - rf) / downDev * Math.sqrt(12) : 0,
    ulcer: Math.sqrt(ddSq / n) * 100,
    underwaterMonths: underwater,
    ddPeak, ddTrough, ddRecovery,
    worst12, best12,
    worstMonth: worstMonth * 100, bestMonth: bestMonth * 100,
  };
}

/** Pearson correlation of monthly returns over [startIdx, startIdx + len). */
export function correlationMatrix(cum, tickers, startIdx, len) {
  const n = tickers.length;
  const rets = tickers.map(t => {
    const r = new Float64Array(len);
    for (let m = 0; m < len; m++) r[m] = cum[t][startIdx + m + 1] / cum[t][startIdx + m] - 1;
    return r;
  });
  const mean = rets.map(r => r.reduce((s, x) => s + x, 0) / Math.max(len, 1));
  const matrix = tickers.map(() => new Array(n).fill(1));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      let sxy = 0, sxx = 0, syy = 0;
      for (let m = 0; m < len; m++) {
        const a = rets[i][m] - mean[i], b = rets[j][m] - mean[j];
        sxy += a * b; sxx += a * a; syy += b * b;
      }
      const c = sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0;
      matrix[i][j] = c; matrix[j][i] = c;
    }
  }
  return matrix;
}

// ── Optimization kernel ──────────────────────────────────────────────────────

/**
 * Pre-computes per-ticker growth since the last rebalance for one window, so a
 * portfolio's value at every month is linear in its weights within each period.
 * That lets the solver score a 1%-swap in O(months) instead of O(months × tickers).
 */
export function makeKernel(cum, tickers, startIdx, len, opts = {}) {
  const { every = 0, costRate = 0, dataStartMonth = 1 } = opts;
  const n = tickers.length;
  const isEnd = new Uint8Array(len + 1);
  const ends = [];
  for (let m = 1; m < len; m++) {
    if (isRebalanceBoundary(startIdx + m, every, dataStartMonth)) { isEnd[m] = 1; ends.push(m); }
  }
  const G = tickers.map(t => {
    const c = cum[t], g = new Float64Array(len + 1);
    g[0] = 1;
    let base = c[startIdx];
    for (let m = 1; m <= len; m++) {
      g[m] = c[startIdx + m] / base;
      if (isEnd[m]) base = c[startIdx + m];
    }
    return g;
  });
  const hasEnds = ends.length > 0;
  const useCost = costRate > 0 && hasEnds;
  const exponent = 12 / len;

  /** Σ|drifted weight − target weight| at period end m; relUnits = Σ w_k · G_k[m]. */
  function turnoverAt(w, m, relUnits) {
    let s = 0;
    for (let k = 0; k < n; k++) if (w[k]) s += w[k] * Math.abs(G[k][m] / relUnits - 1 / UNITS);
    return s;
  }

  /** {cagr, dd} for integer weights w (units summing to UNITS). withCost=false ignores trading costs. */
  function evaluate(w, withCost = true) {
    const charge = useCost && withCost;
    let base = 1, peak = 1, maxDD = 0, v = 1;
    for (let m = 1; m <= len; m++) {
      let rel = 0;
      for (let k = 0; k < n; k++) if (w[k]) rel += w[k] * G[k][m];
      rel /= UNITS;
      v = base * rel;
      if (isEnd[m]) {
        if (charge) v *= 1 - costRate * turnoverAt(w, m, rel * UNITS);
        base = v;
      }
      if (v > peak) peak = v;
      else { const d = (peak - v) / peak; if (d > maxDD) maxDD = d; }
    }
    return { cagr: (Math.pow(v, exponent) - 1) * 100, dd: maxDD * 100 };
  }

  return { n, len, G, isEnd, ends, hasEnds, useCost, costRate, exponent, tickers, evaluate, turnoverAt };
}

/**
 * Best-improvement local search from one starting portfolio. Each pass scores every
 * move of `step` units from ticker i to ticker j (large and 1% steps together) and
 * takes the best one; it stops when no move improves. Deterministic for a given start.
 * withCost=false scores moves without trading costs (much cheaper per move).
 */
function localSearch(K, start, objective, cap, floor, steps, withCost = true) {
  const { n, len, G, isEnd, hasEnds, costRate, exponent } = K;
  const useCost = K.useCost && withCost;
  const w = start.slice();
  const rel = new Float64Array(len + 1);       // Σ w_k · G_k[m], in units
  for (let k = 0; k < n; k++) {
    if (!w[k]) continue;
    const g = G[k], x = w[k];
    for (let m = 1; m <= len; m++) rel[m] += x * g[m];
  }
  const cur = K.evaluate(w, withCost);
  let best = objective(cur.cagr, cur.dd), bestCagr = cur.cagr, bestDD = cur.dd;

  for (let guard = 0; guard < 5000; guard++) {
    let mi = -1, mj = -1, ms = 0, mScore = best, mCagr = 0, mDD = 0;
    for (let si = 0; si < steps.length; si++) {
      const st = steps[si];
      for (let i = 0; i < n; i++) {
        if (w[i] - st < floor) continue;
        const gi = G[i];
        for (let j = 0; j < n; j++) {
          if (j === i || w[j] + st > cap) continue;
          const gj = G[j];
          let v = 1, peak = 1, maxDD = 0;
          if (!hasEnds) {
            // Buy & hold: one period, value is linear in the weights.
            for (let m = 1; m <= len; m++) {
              v = (rel[m] + st * (gj[m] - gi[m])) / UNITS;
              if (v > peak) peak = v;
              else { const d = (peak - v) / peak; if (d > maxDD) maxDD = d; }
            }
          } else {
            let base = 1;
            if (useCost) { w[i] -= st; w[j] += st; }
            for (let m = 1; m <= len; m++) {
              const r = rel[m] + st * (gj[m] - gi[m]);
              v = base * r / UNITS;
              if (isEnd[m]) {
                if (useCost) v *= 1 - costRate * K.turnoverAt(w, m, r);
                base = v;
              }
              if (v > peak) peak = v;
              else { const d = (peak - v) / peak; if (d > maxDD) maxDD = d; }
            }
            if (useCost) { w[i] += st; w[j] -= st; }
          }
          const cagr = (Math.pow(v, exponent) - 1) * 100, dd = maxDD * 100;
          const sc = objective(cagr, dd);
          if (sc > mScore + 1e-12) { mScore = sc; mi = i; mj = j; ms = st; mCagr = cagr; mDD = dd; }
        }
      }
    }
    if (mi < 0) break;
    const gi = G[mi], gj = G[mj];
    for (let m = 1; m <= len; m++) rel[m] += ms * (gj[m] - gi[m]);
    w[mi] -= ms; w[mj] += ms;
    best = mScore; bestCagr = mCagr; bestDD = mDD;
  }
  return { w, score: best, cagr: bestCagr, dd: bestDD };
}

export function isFeasible(n, cap, floor) {
  return floor <= cap && n * floor <= UNITS && n * cap >= UNITS;
}

/** Equal weights as integer units, remainder spread over the first tickers. */
export function equalUnits(n) {
  const base = Math.floor(UNITS / n), rem = UNITS - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < rem ? 1 : 0));
}

/** Largest-remainder rounding of non-negative reals to integer units within [floor, cap]. */
export function roundToUnits(x, cap = UNITS, floor = 0) {
  const n = x.length;
  const sum = x.reduce((s, v) => s + v, 0);
  const budget = UNITS - n * floor;
  const raw = x.map(v => (sum > 0 ? v / sum : 1 / n) * budget);
  const w = raw.map(v => Math.min(Math.floor(v), cap - floor));
  let rem = budget - w.reduce((s, v) => s + v, 0);
  const order = raw.map((v, i) => [v - Math.floor(v), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let pass = 0; rem > 0 && pass < UNITS; pass++) {
    for (const [, i] of order) {
      if (rem === 0) break;
      if (w[i] < cap - floor) { w[i]++; rem--; }
    }
  }
  return w.map(v => v + floor);
}

/**
 * One random integer portfolio. A random subset of tickers shares the budget (so both
 * concentrated and diversified portfolios are covered); every ticker is equally likely
 * to be in it, which makes the sample symmetric across tickers regardless of list order.
 */
export function randomUnits(n, cap, floor, rng) {
  const room = cap - floor;
  const budget = UNITS - n * floor;
  const w = new Array(n).fill(floor);
  if (budget <= 0 || room <= 0) return w;
  const kMin = Math.min(n, Math.ceil(budget / room));
  const k = kMin + Math.floor(rng() * (n - kMin + 1));
  const idx = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); const t = idx[i]; idx[i] = idx[j]; idx[j] = t; }
  const subset = idx.slice(0, k);
  const e = subset.map(() => -Math.log(1 - rng()));
  const total = e.reduce((s, v) => s + v, 0);
  const raw = e.map(v => v / total * budget);
  const add = raw.map(v => Math.min(Math.floor(v), room));
  let rem = budget - add.reduce((s, v) => s + v, 0);
  while (rem > 0) {
    const open = [];
    for (let q = 0; q < k; q++) if (add[q] < room) open.push(q);
    const q = open[Math.floor(rng() * open.length)];
    add[q]++; rem--;
  }
  subset.forEach((ti, q) => { w[ti] += add[q]; });
  return w;
}

export function samplePortfolios(n, count, opts = {}) {
  const { cap = UNITS, floor = 0, seed = 12345 } = opts;
  const rng = makeRng(seed);
  const out = [];
  for (let i = 0; i < count; i++) out.push(randomUnits(n, cap, floor, rng));
  return out;
}

/** Structured starting points: equal weight plus one "as concentrated as allowed" seed per ticker. */
function structuredSeeds(n, cap, floor) {
  const seeds = [roundToUnits(new Array(n).fill(1), cap, floor)];
  for (let i = 0; i < n; i++) {
    const w = new Array(n).fill(floor);
    let rem = UNITS - n * floor, j = i;
    for (let guard = 0; rem > 0 && guard < 2 * n; guard++) {
      const add = Math.min(cap - w[j], rem);
      w[j] += add; rem -= add; j = (j + 1) % n;
    }
    seeds.push(w);
  }
  return seeds;
}

const DEFAULT_STEPS = [20, 10, 5, 2, 1];
const POLISH_STEPS = [2, 1];
const COST_FINALISTS = 4;

/**
 * Deterministic multi-start optimizer: maximizes objective(cagr, dd) over integer
 * weights with per-ticker cap/floor. Starts = structured seeds + caller-supplied warm
 * starts + seeded random portfolios; the best local optimum wins.
 */
export function optimize(K, objective, opts = {}) {
  const { cap = UNITS, floor = 0, randomStarts = 40, kicks = 200, seed = 20240501, warm = [], steps = DEFAULT_STEPS } = opts;
  const n = K.n;
  if (!isFeasible(n, cap, floor)) return null;
  const rng = makeRng(seed);
  const starts = [...warm.filter(Boolean).map(w => w.slice()), ...structuredSeeds(n, cap, floor)];
  for (let i = 0; i < randomStarts; i++) starts.push(randomUnits(n, cap, floor, rng));
  let best = null;
  if (!K.useCost) {
    for (const s of starts) {
      const r = localSearch(K, s, objective, cap, floor, steps);
      if (!best || r.score > best.score + 1e-12) best = r;
    }
  } else {
    // Trading costs make every move several times dearer to score and barely change
    // which portfolios are good, so search cost-free first, then re-descend the best
    // few distinct candidates with costs charged.
    const found = starts.map(s => localSearch(K, s, objective, cap, floor, steps, false))
      .sort((a, b) => b.score - a.score);
    const seen = new Set();
    for (const f of found) {
      const key = f.w.join(",");
      if (seen.has(key)) continue;
      seen.add(key);
      const r = localSearch(K, f.w, objective, cap, floor, POLISH_STEPS);
      if (!best || r.score > best.score + 1e-12) best = r;
      if (seen.size >= COST_FINALISTS) break;
    }
  }
  // Polish: the drawdown term makes the surface kinked, so pair swaps can stall just
  // short of the optimum. Shake the incumbent with a few random multi-ticker moves and
  // re-descend; keep anything better.
  for (let k = 0; k < kicks; k++) {
    const w = best.w.slice();
    const moves = 2 + Math.floor(rng() * 3);
    for (let q = 0; q < moves; q++) {
      const i = Math.floor(rng() * n), j = Math.floor(rng() * n);
      if (i === j) continue;
      const st = Math.min(1 + Math.floor(rng() * 6), w[i] - floor, cap - w[j]);
      if (st > 0) { w[i] -= st; w[j] += st; }
    }
    const r = localSearch(K, w, objective, cap, floor, POLISH_STEPS);
    if (r.score > best.score + 1e-12) best = r;
  }
  return best;
}

const INFEASIBLE = -1e12;

/** How far a portfolio is outside the hard limits, in percentage points (0 when inside). */
function violation(cagr, dd, maxDD, minCagr) {
  return Math.max(0, dd - maxDD) + Math.max(0, minCagr - cagr);
}

/**
 * Objective for CAGR / DD^w with optional hard limits: a drawdown ceiling and a CAGR
 * floor. Feasibility comes first; outside the limits, closer to them scores higher.
 */
export function scoreObjective(w, maxDD = Infinity, minCagr = -Infinity) {
  return (cagr, dd) => {
    const v = violation(cagr, dd, maxDD, minCagr);
    return v > 0 ? INFEASIBLE - v : scoreFunc(cagr, dd, w);
  };
}

/**
 * Optimize the app's score. Returns {w, cagr, dd, score}, or null if nothing satisfies
 * both maxDD and minCagr.
 */
export function optimizeScore(K, w, opts = {}) {
  const { maxDD = Infinity, minCagr = -Infinity } = opts;
  const r = optimize(K, scoreObjective(w, maxDD, minCagr), opts);
  if (!r || violation(r.cagr, r.dd, maxDD, minCagr) > 0) return null;
  return { w: r.w, cagr: r.cagr, dd: r.dd, score: scoreFunc(r.cagr, r.dd, w) };
}

/**
 * The true efficient frontier of the window: for a ladder of drawdown ceilings, the
 * highest-CAGR portfolio that stays under each one. Runs from the minimum-drawdown
 * portfolio to the maximum-CAGR portfolio; dominated results are dropped. With maxDD
 * or minCagr set, only the part of the frontier inside those limits is returned.
 */
export function efficientFrontier(K, opts = {}) {
  const { points = 12, maxDD = Infinity, minCagr = -Infinity, randomStarts = 8 } = opts;
  const solve = (objective, warm) => optimize(K, objective, { ...opts, randomStarts, warm });
  const feasible = r => violation(r.cagr, r.dd, maxDD, minCagr) === 0;
  const capped = (cagr, dd) => (dd > maxDD ? INFEASIBLE - (dd - maxDD) : cagr);
  const top = solve(capped, []);
  if (!top || !feasible(top)) return [];
  // Lowest drawdown that still earns the CAGR floor; the top portfolio is a feasible start.
  const low = solve((cagr, dd) => (cagr < minCagr ? INFEASIBLE - (minCagr - cagr) : -dd + 1e-6 * cagr), [top.w]);
  if (!feasible(low)) return paretoFront([{ w: top.w, cagr: top.cagr, dd: top.dd }]);
  const found = [low, top];
  let warm = low.w;
  for (let k = 1; k < points - 1; k++) {
    const ceiling = low.dd + (top.dd - low.dd) * k / (points - 1);
    const r = solve((cagr, dd) => (dd > ceiling ? INFEASIBLE - (dd - ceiling) : cagr), [warm, top.w]);
    if (r && r.dd <= ceiling + 1e-9 && r.cagr >= minCagr) { found.push(r); warm = r.w; }
  }
  return paretoFront(found.map(r => ({ w: r.w, cagr: r.cagr, dd: r.dd })));
}

/** Non-dominated subset (higher CAGR and lower drawdown are better), sorted by CAGR ascending. */
export function paretoFront(points) {
  const sorted = [...points].sort((a, b) => b.cagr - a.cagr || a.dd - b.dd);
  const front = [];
  let minDD = Infinity;
  for (const p of sorted) {
    if (p.dd < minDD - 1e-12) { minDD = p.dd; front.push(p); }
  }
  return front.reverse();
}

// ── Walk-forward chaining ────────────────────────────────────────────────────

/**
 * Chains per-step target weights into one equity curve. Each step holds its weights
 * for step.holdMonths (drifting, or rebalanced inside the hold when `every` is set);
 * moving from one step's drifted holdings to the next step's targets is a trade that
 * pays `costRate` per dollar traded.
 *   steps      [{holdStart, holdMonths}]  contiguous
 *   weightsFor (step, k) => array of weights aligned to `tickers` (any units)
 */
export function chainSteps(cum, tickers, steps, weightsFor, opts = {}) {
  const { every = 0, costRate = 0, dataStartMonth = 1 } = opts;
  const n = tickers.length;
  const totalMonths = steps.reduce((s, st) => s + st.holdMonths, 0);
  const path = new Float64Array(totalMonths + 1);
  path[0] = 1;
  const h = new Array(n).fill(0);
  const stepStats = [];
  let v = 1, off = 0, turnoverSum = 0, turnoverCount = 0, costPaid = 0;
  const retarget = (target, count) => {
    let traded = 0;
    for (let i = 0; i < n; i++) traded += Math.abs(v * target[i] - h[i]);
    const turnover = traded / (2 * v), cost = costRate * traded;
    if (count) { turnoverSum += turnover; turnoverCount++; }
    costPaid += cost;
    v -= cost;
    for (let i = 0; i < n; i++) h[i] = v * target[i];
    return turnover;
  };
  steps.forEach((st, k) => {
    const raw = weightsFor(st, k);
    const tot = raw.reduce((s, x) => s + x, 0);
    const target = raw.map(x => x / tot);
    // Entry trade happens at the boundary: the path shows the value after costs there,
    // and the step's hold return is measured from the value before them.
    const startVal = v;
    let turnover = 0;
    if (k === 0) { for (let i = 0; i < n; i++) h[i] = target[i]; }
    else { turnover = retarget(target, true); path[off] = v; }
    for (let m = 1; m <= st.holdMonths; m++) {
      const idx = st.holdStart + m;
      v = 0;
      for (let i = 0; i < n; i++) {
        if (h[i] !== 0) { h[i] *= cum[tickers[i]][idx] / cum[tickers[i]][idx - 1]; v += h[i]; }
      }
      if (m < st.holdMonths && isRebalanceBoundary(idx, every, dataStartMonth)) retarget(target, false);
      path[off + m] = v;
    }
    off += st.holdMonths;
    stepStats.push({ holdReturn: (v / startVal - 1) * 100, endValue: v, turnover: turnover * 100 });
  });
  return { path, stepStats, turnover: turnoverCount ? turnoverSum / turnoverCount * 100 : 0, costPaid };
}
