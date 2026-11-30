// P9/S-66 (REQ-6.5, D-112, D-125): what a benchmark run may spend. `bench.cap` in
// .slicekit/config.json is the cap in US dollars; with none set a run is refused. The estimate is
// the mean cost of a trial of the same agent in the earlier run files under
// <docsRoot>/benchmark/runs/, times the trials the run plans.
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_TRIALS = 3;
export const DEFAULT_TIMEOUT_MINUTES = 30;

export const usd = (n) => `$${n.toFixed(2)}`;

export function trialsOf(cfg) {
  return cfg.bench?.trials ?? DEFAULT_TRIALS;
}

// The minutes a trial or model-check run may take (bench.timeout), 30 when unset.
export function timeoutOf(cfg) {
  return cfg.bench?.timeout ?? DEFAULT_TIMEOUT_MINUTES;
}

// The cap, or null when none is set.
export function capOf(cfg) {
  const cap = cfg.bench?.cap;
  return typeof cap === 'number' ? cap : null;
}

export const NO_CAP =
  'bench.cap is not set in .slicekit/config.json: a run spends nothing until a person sets a spending cap in US dollars, such as "bench": { "cap": 20 }';

export const runsDir = (root, cfg) => path.join(root, ...cfg.docsRoot.split('/'), 'benchmark', 'runs');

// The cost of each earlier trial, by agent: { <agent>: [cost, …] }. A file that does not parse is
// left out, and so is a trial killed at bench.timeout: its cost is unknown (review r3, H-3).
export function earlierCosts(root, cfg) {
  const dir = runsDir(root, cfg);
  const out = {};
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    let record;
    try {
      record = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    } catch {
      continue;
    }
    for (const t of Array.isArray(record?.trials) ? record.trials : []) {
      if (typeof t?.agent !== 'string' || t.timedOut === true || typeof t.costUsd !== 'number' || !Number.isFinite(t.costUsd)) continue;
      (out[t.agent] ??= []).push(t.costUsd);
    }
  }
  return out;
}

// The estimate for the planned trials ([{ agent }]): { total, from, missing } where total is null
// when no planned agent has an earlier trial, from counts the earlier trials used and missing names
// the planned agents with none.
export function estimate(root, cfg, planned) {
  const costs = earlierCosts(root, cfg);
  let total = 0;
  let known = 0;
  let from = 0;
  const missing = new Set();
  const used = new Set();
  for (const t of planned) {
    const c = costs[t.agent];
    if (!c || c.length === 0) {
      missing.add(t.agent);
      continue;
    }
    total += c.reduce((s, x) => s + x, 0) / c.length;
    known += 1;
    if (!used.has(t.agent)) {
      used.add(t.agent);
      from += c.length;
    }
  }
  return { total: known > 0 ? total : null, from, missing: [...missing].sort() };
}
