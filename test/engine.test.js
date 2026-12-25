// Tests for js/engine.js. Run with `npm test`.
// Checks on the real dataset assert properties (determinism, constraints, "at least as
// good as …"), never specific values, so the monthly data refresh cannot break them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as E from '../js/engine.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const data = JSON.parse(readFileSync(join(ROOT, 'data', 'monthly_returns.json'), 'utf8'));
const TICKERS = Object.keys(data.returns);
const N = data.numMonths;
const cum = E.buildCum(data.returns, TICKERS, N);
const idx = (y, m) => (y - 2004) * 12 + (m - 1);
const START = idx(2012, 1);            // every ticker has data from here
const LEN = N - START;
const close = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b)), `${a} vs ${b}`);

// Tiny synthetic universe: A doubles every month, B is flat. 24 months from January.
const synth = E.buildCum({ A: new Array(24).fill(100), B: new Array(24).fill(0) }, ['A', 'B'], 24);

test('buildCum compounds returns and treats null as 0%', () => {
  const c = E.buildCum({ X: [10, null, -50] }, ['X'], 3).X;
  close(c[0], 1); close(c[1], 1.1); close(c[2], 1.1); close(c[3], 0.55);
});

test('simulate: buy & hold is the weighted sum of each ticker\'s growth', () => {
  const w = TICKERS.map((_, i) => i + 1);
  const total = w.reduce((s, x) => s + x, 0);
  const sim = E.simulate(cum, TICKERS, w, START, LEN, { detail: true });
  for (const m of [0, 1, 37, LEN]) {
    const expected = TICKERS.reduce((s, t, i) => s + w[i] / total * cum[t][START + m] / cum[t][START], 0);
    close(sim.path[m], expected);
    close(sim.positions.reduce((s, p) => s + p[m], 0), expected);
  }
  assert.equal(sim.rebalances, 0);
  // contributions add up to the total gain
  close(sim.contrib.reduce((s, c) => s + c[LEN], 0), sim.path[LEN] - 1);
});

test('simulate: annual rebalance resets weights each January and charges costs on trades', () => {
  // 50/50 A (doubling) and B (flat): year 1 ends at 0.5·2^12 + 0.5.
  const y1 = 0.5 * 2 ** 12 + 0.5;
  const free = E.simulate(synth, ['A', 'B'], [50, 50], 0, 24, { every: 12 });
  close(free.path[12], y1);
  close(free.path[24], y1 * y1);                 // same again after resetting to 50/50
  assert.equal(free.rebalances, 1);
  const traded = 2 * Math.abs(0.5 * y1 - 0.5);   // sell A down to half, buy B up to half
  close(free.turnover, traded / (2 * y1));
  const costly = E.simulate(synth, ['A', 'B'], [50, 50], 0, 24, { every: 12, costRate: 0.01 });
  close(costly.path[12], y1 - 0.01 * traded);
  close(costly.costPaid, 0.01 * traded);
  // buy & hold never trades
  close(E.simulate(synth, ['A', 'B'], [50, 50], 0, 24, { costRate: 0.01 }).path[24], 0.5 * 2 ** 24 + 0.5);
});

test('isRebalanceBoundary follows the calendar', () => {
  assert.equal(E.isRebalanceBoundary(idx(2015, 1), 12), true);
  assert.equal(E.isRebalanceBoundary(idx(2015, 4), 12), false);
  assert.equal(E.isRebalanceBoundary(idx(2015, 4), 3), true);
  assert.equal(E.isRebalanceBoundary(idx(2015, 5), 3), false);
  assert.equal(E.isRebalanceBoundary(idx(2015, 1), 0), false);
});

test('pathStats on a hand-checked path', () => {
  // +10%, -20%, +25% (back to 1.1), -10%, +30%
  const path = Float64Array.from([1, 1.1, 0.88, 1.1, 0.99, 1.287]);
  const s = E.pathStats(path);
  close(s.totalReturn, 28.7, 1e-9);
  close(s.cagr, (1.287 ** (12 / 5) - 1) * 100);
  close(s.dd, 20);
  assert.equal(s.ddPeak, 1); assert.equal(s.ddTrough, 2); assert.equal(s.ddRecovery, 3);
  assert.equal(s.underwaterMonths, 1);           // each dip recovered the following month
  close(s.ulcer, Math.sqrt((0.2 ** 2 + 0.1 ** 2) / 5) * 100);
  const r = [0.1, -0.2, 0.25, -0.1, 0.3], mean = r.reduce((a, b) => a + b) / 5;
  const sd = Math.sqrt(r.reduce((a, b) => a + (b - mean) ** 2, 0) / 4);
  close(s.vol, sd * Math.sqrt(12) * 100);
  close(s.sharpe, mean / sd * Math.sqrt(12));
  close(s.sortino, mean / Math.sqrt((0.04 + 0.01) / 5) * Math.sqrt(12));
  close(s.worstMonth, -20); close(s.bestMonth, 30);
  assert.equal(s.worst12, null);
});

test('pathStats: underwater stretch and rolling 12-month extremes', () => {
  const path = new Float64Array(31);
  for (let i = 0; i <= 30; i++) path[i] = i <= 5 ? 1 + i * 0.1 : i < 25 ? 1.2 : 1.6;   // peak 1.5 at i=5, below it until i=25
  const s = E.pathStats(path);
  assert.equal(s.underwaterMonths, 19);
  close(s.dd, 20);
  close(s.worst12, (1.2 / 1.5 - 1) * 100);
  close(s.best12, (1.6 / 1.2 - 1) * 100);
});

test('scoreFunc always rewards CAGR and penalizes drawdown, including for losses', () => {
  for (const w of [0.5, 1, 2]) {
    assert.ok(E.scoreFunc(10, 10, w) > E.scoreFunc(10, 20, w));
    assert.ok(E.scoreFunc(12, 20, w) > E.scoreFunc(10, 20, w));
    assert.ok(E.scoreFunc(-10, 10, w) > E.scoreFunc(-10, 20, w), 'smaller drawdown must win when losing');
    assert.ok(E.scoreFunc(-5, 20, w) > E.scoreFunc(-10, 20, w));
    assert.ok(E.scoreFunc(0.01, 50, w) > E.scoreFunc(-0.01, 1, w));
  }
  close(E.scoreFunc(12, 30, 0), 12);
  close(E.scoreFunc(12, 30, 1), 0.4);
});

test('paretoFront keeps exactly the non-dominated points', () => {
  const pts = [{ cagr: 5, dd: 10 }, { cagr: 8, dd: 12 }, { cagr: 7, dd: 15 }, { cagr: 12, dd: 30 }, { cagr: 11, dd: 35 }, { cagr: 4, dd: 9 }];
  assert.deepEqual(E.paretoFront(pts).map(p => p.cagr), [4, 5, 8, 12]);
  const rng = E.makeRng(7);
  const rand = Array.from({ length: 300 }, () => ({ cagr: rng() * 20, dd: rng() * 40 }));
  const brute = rand.filter(p => !rand.some(q => q !== p && q.cagr >= p.cagr && q.dd <= p.dd && (q.cagr > p.cagr || q.dd < p.dd)));
  assert.deepEqual(new Set(E.paretoFront(rand)), new Set(brute));
});

test('sampler: valid, symmetric across tickers, reproducible', () => {
  const n = 14, count = 20000;
  const samples = E.samplePortfolios(n, count, { seed: 1 });
  const mean = new Array(n).fill(0), big = new Array(n).fill(0);
  for (const w of samples) {
    assert.equal(w.reduce((s, x) => s + x, 0), 100);
    w.forEach((x, i) => { assert.ok(x >= 0 && Number.isInteger(x)); mean[i] += x / count; if (x >= 30) big[i]++; });
  }
  // The old sampler averaged 50% for the first ticker and ~0% for the last eight.
  for (let i = 0; i < n; i++) {
    assert.ok(Math.abs(mean[i] - 100 / n) < 0.6, `ticker ${i} mean weight ${mean[i].toFixed(2)}`);
    assert.ok(big[i] > count * 0.03, `ticker ${i} is rarely given a large weight`);
  }
  assert.deepEqual(E.samplePortfolios(n, 50, { seed: 1 }), samples.slice(0, 50));
  for (const w of E.samplePortfolios(8, 2000, { cap: 25, floor: 5, seed: 2 })) {
    assert.equal(w.reduce((s, x) => s + x, 0), 100);
    assert.ok(w.every(x => x >= 5 && x <= 25));
  }
});

test('roundToUnits sums to 100 within the limits', () => {
  assert.deepEqual(E.roundToUnits([1, 1, 1]), [34, 33, 33]);
  const w = E.roundToUnits([0.5, 12.25, 30.1, 57.15]);
  assert.equal(w.reduce((s, x) => s + x, 0), 100);
  const capped = E.roundToUnits([90, 5, 5], 40, 0);
  assert.equal(capped.reduce((s, x) => s + x, 0), 100);
  assert.ok(capped.every(x => x <= 40));
});

const MODES = [
  ['buy & hold', {}],
  ['annual', { every: 12 }],
  ['quarterly + 10 bps', { every: 3, costRate: 0.001 }],
  ['annual + 200 bps', { every: 12, costRate: 0.02 }],
];

test('kernel.evaluate agrees with the month-by-month simulation', () => {
  const rng = E.makeRng(11);
  for (const [name, opts] of MODES) {
    for (const [start, len] of [[START, LEN], [idx(2016, 5), 60], [idx(2019, 11), 37]]) {
      const K = E.makeKernel(cum, TICKERS, start, len, opts);
      for (let i = 0; i < 5; i++) {
        const w = E.randomUnits(TICKERS.length, 100, 0, rng);
        const s = E.pathStats(E.simulate(cum, TICKERS, w, start, len, opts).path);
        const k = K.evaluate(w);
        close(k.cagr, s.cagr, 1e-9); close(k.dd, s.dd, 1e-9);
      }
    }
    assert.ok(name);
  }
});

test('optimizer: deterministic, feasible, self-consistent and at least as good as naive portfolios', () => {
  const n = TICKERS.length;
  for (const [name, opts] of MODES) {
    const K = E.makeKernel(cum, TICKERS, START, LEN, opts);
    for (const [w, cap, floor] of [[1, 100, 0], [2, 100, 0], [1, 30, 0], [0.5, 40, 5]]) {
      const settings = { cap, floor, randomStarts: 12, kicks: 60 };
      const a = E.optimizeScore(K, w, settings);
      const b = E.optimizeScore(K, w, settings);
      assert.deepEqual(a, b, `${name}: same inputs must give the same answer`);
      assert.equal(a.w.reduce((s, x) => s + x, 0), 100);
      assert.ok(a.w.every(x => x >= floor && x <= cap && Number.isInteger(x)), `${name}: limits respected`);
      // the incrementally tracked result must match a fresh evaluation of the weights
      const fresh = K.evaluate(a.w);
      close(a.cagr, fresh.cagr, 1e-8); close(a.dd, fresh.dd, 1e-8);
      const score = u => { const r = K.evaluate(u); return E.scoreFunc(r.cagr, r.dd, w); };
      if (cap >= 8 && floor <= 7) assert.ok(a.score >= score(E.roundToUnits(new Array(n).fill(1), cap, floor)) - 1e-9, `${name}: beats equal weight`);
      for (const u of E.samplePortfolios(n, 1500, { cap, floor, seed: 5 })) {
        assert.ok(a.score >= score(u) - 1e-9, `${name} w=${w} cap=${cap}: a random portfolio beat the optimizer`);
      }
    }
  }
});

test('optimizer: w=0 buy & hold puts everything in the best-performing ticker', () => {
  const K = E.makeKernel(cum, TICKERS, START, LEN);
  const best = TICKERS.map(t => cum[t][N] / cum[t][START]).reduce((bi, g, i, a) => (g > a[bi] ? i : bi), 0);
  const r = E.optimizeScore(K, 0);
  assert.equal(r.w[best], 100);
});

test('optimizer: max-drawdown ceiling is a hard constraint', () => {
  const K = E.makeKernel(cum, TICKERS, START, LEN);
  const free = E.optimizeScore(K, 0);
  const ceiling = free.dd * 0.6;
  const capped = E.optimizeScore(K, 0, { maxDD: ceiling });
  assert.ok(capped && capped.dd <= ceiling);
  assert.ok(capped.cagr < free.cagr);
  assert.equal(E.optimizeScore(K, 1, { maxDD: 0.01 }), null);   // nothing can satisfy this
});

test('optimizer: minimum CAGR is a hard constraint', () => {
  const K = E.makeKernel(cum, TICKERS, START, LEN);
  const top = E.optimizeScore(K, 0);          // highest CAGR available
  const calm = E.optimizeScore(K, 3);         // drawdown-averse: gives up return
  const floor = (calm.cagr + top.cagr) / 2;
  assert.ok(calm.cagr < floor);
  const held = E.optimizeScore(K, 3, { minCagr: floor });
  assert.ok(held && held.cagr >= floor);
  assert.ok(held.dd > calm.dd);               // the floor costs drawdown
  assert.equal(E.optimizeScore(K, 1, { minCagr: top.cagr + 5 }), null);   // out of reach
  // Combined with a drawdown ceiling that the floor cannot live under
  assert.equal(E.optimizeScore(K, 1, { minCagr: floor, maxDD: calm.dd * 0.9 }), null);
  const front = E.efficientFrontier(K, { points: 8, randomStarts: 4, kicks: 20, minCagr: floor });
  assert.ok(front.length >= 1);
  for (const p of front) assert.ok(p.cagr >= floor);
  assert.deepEqual(E.efficientFrontier(K, { points: 6, randomStarts: 2, kicks: 10, minCagr: top.cagr + 5 }), []);
});

test('efficientFrontier is ordered, non-dominated and spans min-drawdown to max-CAGR', () => {
  const K = E.makeKernel(cum, TICKERS, START, LEN);
  const front = E.efficientFrontier(K, { points: 8, randomStarts: 4, kicks: 20 });
  assert.ok(front.length >= 4);
  for (let i = 1; i < front.length; i++) {
    assert.ok(front[i].cagr > front[i - 1].cagr && front[i].dd > front[i - 1].dd);
  }
  close(front.at(-1).cagr, E.optimizeScore(K, 0).cagr, 1e-9);
  for (const p of front) { const r = K.evaluate(p.w); close(r.cagr, p.cagr, 1e-8); close(r.dd, p.dd, 1e-8); }
  // no random portfolio lies beyond the frontier
  for (const u of E.samplePortfolios(TICKERS.length, 1500, { seed: 9 })) {
    const r = K.evaluate(u);
    const better = front.filter(p => p.dd <= r.dd + 1e-9);
    assert.ok(better.length === 0 ? r.dd >= front[0].dd - 1e-9 : true);
    if (better.length && better.length < front.length) {
      // between two rungs: the sample must not beat the next rung up at a lower drawdown
      assert.ok(r.cagr <= front[better.length].cagr + 1e-9);
    }
  }
});

test('chainSteps: one step equals simulate; yearly steps equal an annual rebalance', () => {
  const w = TICKERS.map((_, i) => (i % 4) + 1);
  for (const opts of [{}, { every: 3, costRate: 0.002 }, { every: 12, costRate: 0.002 }]) {
    const one = E.chainSteps(cum, TICKERS, [{ holdStart: START, holdMonths: LEN }], () => w, opts);
    const sim = E.simulate(cum, TICKERS, w, START, LEN, opts);
    for (const m of [1, 12, 13, 50, LEN]) close(one.path[m], sim.path[m]);
  }
  const steps = [];
  for (let h = START; h < N; h += 12) steps.push({ holdStart: h, holdMonths: Math.min(12, N - h) });
  const chained = E.chainSteps(cum, TICKERS, steps, () => w, { costRate: 0.002 });
  const annual = E.simulate(cum, TICKERS, w, START, LEN, { every: 12, costRate: 0.002 });
  for (const m of [1, 12, 13, 100, LEN]) close(chained.path[m], annual.path[m]);
  close(chained.costPaid, annual.costPaid);
  close(chained.turnover / 100, annual.turnover / annual.rebalances);
  // step bookkeeping chains: each end value = previous end × (1 + hold return)
  let v = 1;
  chained.stepStats.forEach(s => { v *= 1 + s.holdReturn / 100; close(s.endValue, v, 1e-9); });
});

test('chainSteps: switching allocation pays for the trade', () => {
  const steps = [{ holdStart: 0, holdMonths: 12 }, { holdStart: 12, holdMonths: 12 }];
  const pick = (st, k) => (k === 0 ? [100, 0] : [0, 100]);       // all A, then all B
  const free = E.chainSteps(synth, ['A', 'B'], steps, pick);
  close(free.path[24], 2 ** 12);
  close(free.turnover, 100);
  const costly = E.chainSteps(synth, ['A', 'B'], steps, pick, { costRate: 0.01 });
  close(costly.path[24], 2 ** 12 * (1 - 0.02));                   // sold 100%, bought 100%
});

test('correlationMatrix is symmetric with a unit diagonal and sane values', () => {
  const m = E.correlationMatrix(cum, TICKERS, START, LEN);
  const i = TICKERS.indexOf('VTI'), j = TICKERS.indexOf('IVV'), b = TICKERS.indexOf('BND');
  for (let a = 0; a < TICKERS.length; a++) {
    assert.equal(m[a][a], 1);
    for (let c = 0; c < TICKERS.length; c++) { close(m[a][c], m[c][a]); assert.ok(m[a][c] <= 1 + 1e-12 && m[a][c] >= -1 - 1e-12); }
  }
  assert.ok(m[i][j] > 0.95, 'total market and S&P 500 move together');
  assert.ok(m[i][b] < m[i][j], 'bonds are less correlated with stocks than stocks are with each other');
});
