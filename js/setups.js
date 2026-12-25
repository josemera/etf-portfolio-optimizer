// Saved setups: named snapshots of the portfolio and every input, kept in browser storage.
// No DOM access here; index.html captures and applies the settings.
//
// A setup is {id, name, savedAt (ms), settings}. Settings are
//   {tickers: [...], weights: {ticker: whole %}, label, wfUniverseMode, controls: {elementId: value}}
// Only inputs are stored, never results, so a setup follows the monthly data refresh.

export const STORAGE_KEY = 'etf-optimizer-setups';
export const UNREADABLE_KEY = STORAGE_KEY + '-unreadable';
export const VERSION = 1;
export const NAME_MAX = 80;

const isObject = v => typeof v === 'object' && v !== null && !Array.isArray(v);
const cleanName = name => String(name ?? '').trim().replace(/\s+/g, ' ').slice(0, NAME_MAX).trim();
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

function isSetup(s) {
  return isObject(s) && typeof s.id === 'string' && s.id !== '' && typeof s.name === 'string'
    && Number.isFinite(s.savedAt) && isObject(s.settings);
}

/**
 * `getStorage` returns a localStorage-like object and may throw (storage blocked).
 * Every change re-reads storage first, so tabs do not overwrite each other's setups.
 * Changes throw an Error with a message fit for the user when they cannot be stored.
 */
export function createStore(getStorage, now = Date.now) {
  function read() {
    let raw;
    try { raw = getStorage().getItem(STORAGE_KEY); }
    catch { return {setups: [], lastId: null, problem: 'blocked'}; }
    if (raw === null) return {setups: [], lastId: null};
    let doc;
    try { doc = JSON.parse(raw); } catch { /* handled below */ }
    if (isObject(doc) && doc.version > VERSION) return {setups: [], lastId: null, problem: 'newer'};
    if (!isObject(doc) || !Array.isArray(doc.setups)) return {setups: [], lastId: null, unreadable: raw};
    return {setups: doc.setups.filter(isSetup), lastId: typeof doc.lastId === 'string' ? doc.lastId : null};
  }
  function change(fn) {
    const doc = read();
    if (doc.problem === 'newer') throw new Error('Your setups were saved by a newer version of this page. Reload to get it.');
    const result = fn(doc);
    try {
      const storage = getStorage();
      // Keep a copy of data we could not read rather than overwriting it.
      if (doc.unreadable !== undefined) storage.setItem(UNREADABLE_KEY, doc.unreadable);
      storage.setItem(STORAGE_KEY, JSON.stringify({version: VERSION, lastId: doc.lastId, setups: doc.setups}));
    } catch {
      throw new Error('Could not save: browser storage is full or blocked.');
    }
    return result;
  }
  const find = (doc, id) => {
    const s = doc.setups.find(x => x.id === id);
    if (!s) throw new Error('That setup no longer exists. It may have been deleted in another tab.');
    return s;
  };
  const checkedName = name => {
    const clean = cleanName(name);
    if (!clean) throw new Error('Enter a name.');
    return clean;
  };

  return {
    /** All setups, most recently saved first. */
    list: () => read().setups.sort((a, b) => b.savedAt - a.savedAt),
    get: id => read().setups.find(s => s.id === id) || null,
    findByName: name => read().setups.find(s => sameName(s.name, cleanName(name))) || null,
    lastId: () => read().lastId,
    /** Why saved setups cannot be shown, or null. */
    problem() {
      const {problem, unreadable} = read();
      if (problem === 'blocked') return 'Browser storage is blocked, so setups cannot be saved.';
      if (problem === 'newer') return 'Your setups were saved by a newer version of this page. Reload to get it.';
      return unreadable !== undefined ? 'Your saved setups could not be read.' : null;
    },
    setLast: id => change(doc => { doc.lastId = id; }),
    /** Saves under `name`, replacing the setup that already has it. */
    save: (name, settings) => change(doc => {
      const clean = checkedName(name);
      let s = doc.setups.find(x => sameName(x.name, clean));
      if (!s) {
        s = {id: now().toString(36) + Math.random().toString(36).slice(2, 8)};
        doc.setups.push(s);
      }
      return Object.assign(s, {name: clean, savedAt: now(), settings});
    }),
    update: (id, settings) => change(doc => Object.assign(find(doc, id), {savedAt: now(), settings})),
    rename: (id, name) => change(doc => {
      const clean = checkedName(name);
      const s = find(doc, id);
      if (doc.setups.some(x => x.id !== id && sameName(x.name, clean))) throw new Error('Another setup already has that name.');
      s.name = clean;
      return s;
    }),
    remove: id => change(doc => {
      doc.setups = doc.setups.filter(s => s.id !== id);
      if (doc.lastId === id) doc.lastId = null;
    }),
  };
}

/**
 * Turns stored settings into a complete, valid set for the current page. Anything missing or
 * malformed falls back to `defaults`; ETFs no longer in `tickers` are left out and reported.
 */
export function resolveSettings(saved, defaults, tickers) {
  const savedWeights = isObject(saved.weights) ? saved.weights : {};
  const picked = Array.isArray(saved.tickers) ? saved.tickers : defaults.tickers;
  const weights = {};
  for (const t of tickers) {
    const w = Math.round(Number(savedWeights[t]));
    weights[t] = Number.isFinite(w) ? Math.max(0, Math.min(100, w)) : 0;
  }
  const controls = {...defaults.controls};
  for (const id of Object.keys(controls)) {
    const v = isObject(saved.controls) ? saved.controls[id] : undefined;
    if (typeof v === typeof controls[id]) controls[id] = v;
  }
  return {
    settings: {
      tickers: tickers.filter(t => picked.includes(t)),
      weights,
      label: typeof saved.label === 'string' ? saved.label : 'Custom weights',
      wfUniverseMode: saved.wfUniverseMode === 'dynamic' ? 'dynamic' : 'fixed',
      controls,
    },
    missing: picked.filter(t => typeof t === 'string' && !tickers.includes(t)),
  };
}

/** Whether two complete settings hold the same inputs. The label is only a description. */
export function sameSettings(a, b) {
  const key = s => JSON.stringify([
    [...s.tickers].sort(),
    Object.entries(s.weights).filter(([, w]) => w > 0).sort(([x], [y]) => (x < y ? -1 : 1)),
    s.wfUniverseMode,
    Object.entries(s.controls).sort(([x], [y]) => (x < y ? -1 : 1)),
  ]);
  return key(a) === key(b);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const REBALANCE = {none: 'Buy & hold', annual: 'Annual', quarterly: 'Quarterly'};

/** A name such as "SMH 40 / SCHD 35 / BND 25 · 2012 · Annual", made unique among `taken`. */
export function suggestName(settings, taken = []) {
  const held = Object.entries(settings.weights).filter(([, w]) => w > 0).sort((a, b) => b[1] - a[1]);
  const values = held.map(([, w]) => w);
  const even = held.length > 3 && values[0] - values[values.length - 1] <= 1;
  const mix = !held.length ? 'Nothing invested'
    : even ? `Equal weight, ${held.length} ETFs`
    : held.slice(0, 3).map(([t, w]) => `${t} ${w}`).join(' / ') + (held.length > 3 ? ` +${held.length - 3}` : '');
  const {startMonth, startYear, rebalanceFreq} = settings.controls;
  const start = startMonth === '1' ? startYear : `${MONTHS[startMonth - 1]} ${startYear}`;
  const base = `${mix} · ${start} · ${REBALANCE[rebalanceFreq] || rebalanceFreq}`;
  let name = base;
  for (let n = 2; taken.some(t => sameName(t, name)); n++) name = `${base} (${n})`;
  return name;
}
