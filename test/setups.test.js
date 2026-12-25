// Tests for js/setups.js. Run with `npm test`.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../js/setups.js';

const TICKERS = ['AAA', 'BBB', 'CCC', 'DDD'];
const settings = (weights, controls = {}) => ({
  tickers: TICKERS.slice(), weights, label: 'Custom weights', wfUniverseMode: 'fixed',
  controls: {startMonth: '1', startYear: '2012', rebalanceFreq: 'none', wfBench: true, ...controls},
});
const DEFAULTS = settings({AAA: 25, BBB: 25, CCC: 25, DDD: 25});

function setup(initial) {
  const data = new Map(initial === undefined ? [] : [[S.STORAGE_KEY, initial]]);
  const storage = {getItem: k => data.get(k) ?? null, setItem: (k, v) => { data.set(k, String(v)); }};
  let clock = 1000;
  return {data, storage, store: S.createStore(() => storage, () => ++clock)};
}

test('saved setups survive a new store and list newest first', () => {
  const {store, storage} = setup();
  const one = store.save('One', settings({AAA: 100}));
  const two = store.save('  Two  ', settings({BBB: 100}));
  store.setLast(one.id);
  const again = S.createStore(() => storage);
  assert.deepEqual(again.list().map(s => s.name), ['Two', 'One']);
  assert.equal(again.lastId(), one.id);
  assert.equal(again.get(two.id).settings.weights.BBB, 100);
  store.update(one.id, settings({CCC: 100}));
  assert.deepEqual(again.list().map(s => s.name), ['One', 'Two']);
});

test('saving under an existing name replaces it, ignoring case', () => {
  const {store} = setup();
  const a = store.save('Mix', settings({AAA: 100}));
  const b = store.save('mix', settings({BBB: 100}));
  assert.equal(a.id, b.id);
  assert.equal(store.list().length, 1);
  assert.equal(store.get(a.id).settings.weights.BBB, 100);
});

test('rename and remove', () => {
  const {store} = setup();
  const a = store.save('A', DEFAULTS), b = store.save('B', DEFAULTS);
  assert.throws(() => store.rename(a.id, 'b'), /already has that name/);
  assert.throws(() => store.rename(a.id, '  '), /Enter a name/);
  assert.equal(store.rename(a.id, 'a').name, 'a');
  store.setLast(b.id);
  store.remove(b.id);
  assert.equal(store.lastId(), null);
  assert.throws(() => store.update(b.id, DEFAULTS), /no longer exists/);
});

test('blocked or full storage reads as empty and reports failed saves', () => {
  const blocked = S.createStore(() => { throw new Error('SecurityError'); });
  assert.deepEqual(blocked.list(), []);
  assert.match(blocked.problem(), /blocked/);
  assert.throws(() => blocked.save('x', DEFAULTS), /full or blocked/);
  const full = S.createStore(() => ({getItem: () => null, setItem() { throw new Error('Quota'); }}));
  assert.equal(full.problem(), null);
  assert.throws(() => full.save('x', DEFAULTS), /full or blocked/);
});

test('unreadable data is kept aside, and newer data is never overwritten', () => {
  const bad = setup('{oops');
  assert.match(bad.store.problem(), /could not be read/);
  bad.store.save('x', DEFAULTS);
  assert.equal(bad.data.get(S.UNREADABLE_KEY), '{oops');
  assert.equal(bad.store.list().length, 1);
  const raw = JSON.stringify({version: S.VERSION + 1, setups: {}});
  const newer = setup(raw);
  assert.throws(() => newer.store.save('x', DEFAULTS), /newer version/);
  assert.equal(newer.data.get(S.STORAGE_KEY), raw);
});

test('resolveSettings fills gaps, drops unknown ETFs and rejects bad values', () => {
  const {settings: r, missing} = S.resolveSettings({
    tickers: ['CCC', 'AAA', 'GONE'], weights: {AAA: 60, CCC: 'x', GONE: 40, BBB: 900},
    controls: {startYear: '2015', wfBench: 'yes', extra: 1},
  }, DEFAULTS, TICKERS);
  assert.deepEqual(r.tickers, ['AAA', 'CCC']);
  assert.deepEqual(missing, ['GONE']);
  assert.deepEqual(r.weights, {AAA: 60, BBB: 100, CCC: 0, DDD: 0});
  assert.deepEqual(r.controls, {...DEFAULTS.controls, startYear: '2015'});
  assert.ok(S.sameSettings(S.resolveSettings({}, DEFAULTS, TICKERS).settings, {...DEFAULTS, weights: {}}));
});

test('sameSettings ignores order, zero weights and the label', () => {
  const a = settings({AAA: 60, BBB: 40, CCC: 0});
  assert.ok(S.sameSettings(a, {...settings({BBB: 40, AAA: 60}), tickers: TICKERS.slice().reverse(), label: 'x'}));
  assert.ok(!S.sameSettings(a, settings({AAA: 61, BBB: 39})));
  assert.ok(!S.sameSettings(a, settings(a.weights, {wfBench: false})));
});

test('suggested names describe the settings and stay unique', () => {
  const name = S.suggestName(settings({AAA: 25, BBB: 40, CCC: 35}, {rebalanceFreq: 'annual'}));
  assert.equal(name, 'BBB 40 / CCC 35 / AAA 25 · 2012 · Annual');
  assert.equal(S.suggestName(DEFAULTS), 'Equal weight, 4 ETFs · 2012 · Buy & hold');
  assert.equal(S.suggestName(settings({AAA: 40, BBB: 30, CCC: 20, DDD: 10}, {startMonth: '3'})), 'AAA 40 / BBB 30 / CCC 20 +1 · Mar 2012 · Buy & hold');
  assert.equal(S.suggestName(DEFAULTS, [S.suggestName(DEFAULTS)]), 'Equal weight, 4 ETFs · 2012 · Buy & hold (2)');
});
