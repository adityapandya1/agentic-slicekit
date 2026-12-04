// P9/S-68 (REQ-6.6, REQ-6.1, D-108, D-118, D-126): <docsRoot>/benchmark/report.md, generated from
// every run file under <docsRoot>/benchmark/runs/ and from nothing else, so the same run files give
// the same bytes: no date, path or version of this machine is written, and every line ends in LF.
//
// For each agent, a matrix with one row per full model ID: pass rate with its 95% Wilson interval,
// pass^k, mean time, tokens, cost and iterations per trial, reviews needed after the task (the
// blockers a review raised on the result) and code quality (frozen tests, `slicekit check`
// findings, frozen tests changed). Below it, each task with its kind, and the suggested model: the
// cheapest model whose interval does not lie wholly below the best model's (D-126). A model counts
// toward the suggestion only when it ran at least MIN_TASKS tasks of the agent; with none that did,
// the report names no model and says there were too few tasks to tell.
//
// Only trials holding a `score` count; a run file that does not parse is named and left out.
import fs from 'node:fs';
import path from 'node:path';
import { readText, writeText } from '../fs.js';
import { runsDir } from './cap.js';
import { clearlyWorse, mean, passK, wilson } from './stats.js';

export const MIN_TASKS = 5;

const AGENT_ORDER = ['developer', 'fixer', 'reviewer', 'auditor', 'ops', 'designer'];

export const reportPath = (cfg) => `${cfg.docsRoot}/benchmark/report.md`;

// -> { files: [{ name, record }], unread: [{ name, error }] }, in name order.
export function readRuns(root, cfg) {
  const dir = runsDir(root, cfg);
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : [];
  const files = [];
  const unread = [];
  // The reason is a fixed phrase, not the parser's message: that message is worded by the Node
  // version and quotes the file, and the report must be the same bytes from the same files.
  for (const name of names) {
    let record;
    try {
      record = JSON.parse(readText(path.join(dir, name)));
    } catch {
      unread.push({ name, error: 'not valid JSON' });
      continue;
    }
    if (!record || typeof record !== 'object' || !Array.isArray(record.trials)) {
      unread.push({ name, error: 'no trials list' });
      continue;
    }
    files.push({ name, record });
  }
  return { files, unread };
}

const pct = (x) => (x === null ? 'none' : `${Math.round(x * 100)}%`);
const fixed = (x, d) => (x === null ? 'unknown' : x.toFixed(d));
const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

function duration(ms) {
  if (ms === null) return 'unknown';
  const s = ms / 1000;
  return s < 120 ? `${s.toFixed(0)} s` : `${(s / 60).toFixed(1)} min`;
}

const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

// One row's numbers from the scored trials of one agent and one model.
export function modelRow(model, trials) {
  const passes = trials.filter((t) => t.score.passed === true).length;
  const n = trials.length;
  const byTask = new Map();
  for (const t of trials) {
    if (!byTask.has(t.task)) byTask.set(t.task, []);
    byTask.get(t.task).push(t.score.passed === true);
  }
  const at = (t, key) => num(t.score[key]) ?? num(t[key]);
  const reviewed = trials.map((t) => num(t.score.reviews?.blockers)).filter((x) => x !== null);
  const tested = trials.filter((t) => typeof t.score.tests?.passed === 'boolean');
  const checked = trials.map((t) => num(t.score.check?.findings)).filter((x) => x !== null);
  const changed = trials.filter((t) => Array.isArray(t.score.changedTests) && t.score.changedTests.length > 0).length;
  return {
    model,
    n,
    passes,
    rate: n > 0 ? passes / n : null,
    interval: wilson(passes, n),
    passK: passK(byTask),
    tasks: byTask.size,
    durationMs: mean(trials.map((t) => at(t, 'durationMs'))),
    tokens: mean(trials.map((t) => at(t, 'tokens'))),
    costUsd: mean(trials.map((t) => at(t, 'costUsd'))),
    turns: mean(trials.map((t) => at(t, 'turns'))),
    reviews: { reviewed: reviewed.length, blockers: reviewed.reduce((a, b) => a + b, 0) },
    quality: {
      tested: tested.length,
      testsPassed: tested.filter((t) => t.score.tests.passed).length,
      checked: checked.length,
      findings: checked.reduce((a, b) => a + b, 0),
      changed,
    },
  };
}

// The rows of one agent ordered by pass rate, highest first, then by model ID.
const byRate = (a, b) => (b.rate ?? -1) - (a.rate ?? -1) || b.interval.low - a.interval.low || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0);

// -> { model, best, enough } where model is the suggested full model ID or null.
export function suggest(rows, minTasks = MIN_TASKS) {
  const enough = rows.filter((r) => r.tasks >= minTasks && r.n > 0);
  if (enough.length === 0) return { model: null, best: null, enough };
  const best = [...enough].sort(byRate)[0];
  const cost = (r) => (r.costUsd === null ? Infinity : r.costUsd);
  const fit = enough.filter((r) => !clearlyWorse(r.interval, best.interval));
  fit.sort((a, b) => cost(a) - cost(b) || byRate(a, b));
  return { model: fit[0].model, best: best.model, enough };
}

function qualityCell(q) {
  if (q.tested === 0 && q.checked === 0) return 'not coding work';
  const parts = [];
  if (q.tested > 0) parts.push(`frozen tests passed ${q.testsPassed}/${q.tested}`);
  if (q.checked > 0) parts.push(`check findings ${fixed(q.findings / q.checked, 1)} per trial`);
  parts.push(`frozen tests changed in ${q.changed} trials`);
  return parts.join(', ');
}

function reviewsCell(r) {
  if (r.reviewed === 0) return 'not reviewed';
  return `${fixed(r.blockers / r.reviewed, 1)} blockers per review (${r.reviewed} reviewed)`;
}

function passKCell(p) {
  if (p.share === null) return 'none';
  const k = p.kMin === p.kMax ? `k=${p.kMax}` : `k=${p.kMin} to ${p.kMax}`;
  return `${pct(p.share)} of ${p.tasks} tasks, ${k}`;
}

const orderAgents = (agents) =>
  [...agents].sort((a, b) => {
    const ia = AGENT_ORDER.indexOf(a);
    const ib = AGENT_ORDER.indexOf(b);
    if (ia !== ib) return (ia < 0 ? AGENT_ORDER.length : ia) - (ib < 0 ? AGENT_ORDER.length : ib);
    return a < b ? -1 : a > b ? 1 : 0;
  });

// -> { text, suggestions: [{ agent, model }] } from the run files read by readRuns.
export function renderReport(cfg, { files, unread }) {
  const cli = String(cfg?.cli ?? '').trim() || 'slicekit';
  const runs = `${cfg.docsRoot}/benchmark/runs/`;
  // Each task's kind and slice: the last run file (in name order) that records the task wins.
  const taskInfo = new Map();
  const scored = [];
  for (const { record } of files) {
    for (const t of Array.isArray(record.tasks) ? record.tasks : []) if (t && t.id) taskInfo.set(t.id, t);
    for (const t of record.trials) if (t && t.score && typeof t.score === 'object' && t.agent && t.model && t.task) scored.push(t);
  }
  const agents = orderAgents(new Set(scored.map((t) => t.agent)));

  const out = [];
  const suggestions = [];
  out.push('# Model benchmark report');
  out.push('');
  out.push(`Generated by \`${cli} bench report\` from the run files under \`${runs}\`, and from nothing else. Each row is one full model ID; each number is over the scored trials of every run file.`);
  out.push('');
  out.push(`A suggestion sets no model. A person sets the models with \`${cli} models apply\` in a pull request, like any other change, and may choose a model other than the one suggested.`);
  out.push('');
  out.push('## Run files');
  out.push('');
  if (files.length === 0) out.push('None.');
  for (const { name, record } of files) {
    const version = record.claudeVersion ? String(record.claudeVersion).trim() : 'unknown';
    out.push(`- \`${name}\`: ${record.trials.length} trials, Claude Code ${version}`);
  }
  for (const u of unread) out.push(`- \`${u.name}\`: not read: ${u.error}`);
  out.push('');
  out.push('## Columns');
  out.push('');
  out.push('- pass rate: the share of trials that passed, with its 95% Wilson interval.');
  out.push('- pass^k: the share of tasks for which all k trials passed.');
  out.push('- time, tokens, cost, iterations: the mean per trial; iterations are the turns of the run.');
  out.push('- reviews needed: the blockers a review raised on the result after the task.');
  out.push('- code quality: the frozen tests, the `slicekit check` findings and the frozen tests changed.');
  out.push(`- Suggested model: the cheapest model whose interval does not lie wholly below the best model's. A model counts only with at least ${MIN_TASKS} tasks of the agent.`);
  if (agents.length === 0) {
    out.push('');
    out.push('No scored trial: there is no agent to report.');
  }

  for (const agent of agents) {
    const trials = scored.filter((t) => t.agent === agent);
    const models = [...new Set(trials.map((t) => t.model))];
    const rows = models.map((m) => modelRow(m, trials.filter((t) => t.model === m))).sort(byRate);
    out.push('');
    out.push(`## ${agent}`);
    out.push('');
    out.push('| Model | Pass rate (95% interval) | pass^k | Time | Tokens | Cost | Iterations | Reviews needed | Code quality |');
    out.push('|---|---|---|---|---|---|---|---|---|');
    for (const r of rows) {
      const rate = r.rate === null ? 'none' : `${pct(r.rate)} (${pct(r.interval.low)} to ${pct(r.interval.high)}), ${r.passes}/${r.n} trials`;
      const cells = [
        `\`${r.model}\``,
        rate,
        passKCell(r.passK),
        duration(r.durationMs),
        r.tokens === null ? 'unknown' : String(Math.round(r.tokens)),
        r.costUsd === null ? 'unknown' : `$${r.costUsd.toFixed(2)}`,
        fixed(r.turns, 1),
        reviewsCell(r.reviews),
        qualityCell(r.quality),
      ];
      out.push(`| ${cells.map(cell).join(' | ')} |`);
    }
    out.push('');
    out.push('Tasks:');
    out.push('');
    const ids = [...new Set(trials.map((t) => t.task))].sort();
    for (const id of ids) {
      const info = taskInfo.get(id);
      const kind = info?.kind ? String(info.kind) : 'kind not recorded';
      const slice = info?.slice ? ` (${info.slice})` : '';
      out.push(`- \`${id}\`${slice}: ${kind}`);
    }
    out.push('');
    const s = suggest(rows);
    suggestions.push({ agent, model: s.model });
    if (s.model === null) {
      const most = Math.max(...rows.map((r) => r.tasks));
      out.push(`Suggested model: none. There were too few tasks to tell: a model needs at least ${MIN_TASKS} tasks of this agent, and the most any model ran is ${most}.`);
    } else {
      out.push(`Suggested model: \`${s.model}\` (best pass rate: \`${s.best}\`).`);
      const few = rows.filter((r) => !s.enough.includes(r));
      if (few.length > 0) {
        const named = few.map((r) => `\`${r.model}\` (${r.tasks} tasks)`).join(', ');
        out.push('');
        out.push(`Not compared, too few tasks to tell: ${named}. A model needs at least ${MIN_TASKS} tasks of this agent to count toward the suggestion.`);
      }
    }
  }
  return { text: `${out.join('\n')}\n`, suggestions };
}

// Writes the report; -> { path, files, unread, suggestions: [{ agent, model }] }.
export function writeReport(root, cfg) {
  const runs = readRuns(root, cfg);
  const { text, suggestions } = renderReport(cfg, runs);
  const rel = reportPath(cfg);
  writeText(path.join(root, ...rel.split('/')), text);
  return { path: rel, files: runs.files.length, unread: runs.unread, suggestions };
}
