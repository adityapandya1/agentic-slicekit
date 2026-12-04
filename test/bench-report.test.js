// P9/S-68 (REQ-6.6, REQ-6.1, D-108, D-118, D-126): `slicekit bench report` writes
// `<docsRoot>/benchmark/report.md` from every run file under `<docsRoot>/benchmark/runs/` and from
// nothing else.
//
// Each test writes its own run files into a project holding only `.slicekit/config.json`. A run
// file, as these tests write it:
//   { claudeVersion, startedAt, trialsPerModel, models: [{ given, model }],
//     tasks: [{ id, agent, slice, kind }],
//     trials: [{ task, agent, model, given, trial, durationMs, tokens, costUsd, turns, exitCode,
//                score: { passed, reason, durationMs, tokens, costUsd, turns,
//                         reviews: { blockers }, tests: { passed }, check: { findings }, changedTests } }],
//     notRun: [] }
//
// The report, as these tests read it:
// - each agent's part starts with a line `## <agent>` and runs to the next line starting `## `;
// - its matrix is the first Markdown table of the part: a header row naming the model, pass rate,
//   pass^k, time, tokens, cost, iterations, reviews needed and code quality columns, then one row
//   per full model ID, the ID in its first cell; a share is written as a whole percentage (`83%`),
//   the pass rate cell holding the rate and its interval's two ends;
// - below the matrix's header, each task of the agent on a line (or table row) holding its ID and
//   its kind;
// - a line `Suggested model: <full model ID>`, or, with too few tasks to tell, no model named and
//   the words "too few tasks to tell".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from './helpers/run-cli.js';
import { defaultConfig } from '../src/config.js';

const OPUS = 'claude-opus-4-1-20250805';
const SONNET = 'claude-sonnet-4-5-20250929';
const HAIKU = 'claude-haiku-4-5-20251001';
const RUNS_DIR = 'docs/benchmark/runs';
const REPORT = 'docs/benchmark/report.md';
const COLUMNS = [/pass rate/i, /pass\^k/i, /time/i, /tokens/i, /cost/i, /iterations/i, /reviews needed/i, /code quality/i];

function writeJson(root, rel, value) {
  const file = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// A folder holding only .slicekit/config.json, with `models` set when given.
function project({ models } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'slicekit-bench-report-')));
  const cfg = defaultConfig({ name: 'demo', shape: 'backend' });
  if (models !== undefined) cfg.models = models;
  writeJson(root, '.slicekit/config.json', cfg);
  return root;
}

// One trial record with its score. passed: the score's result; cost: its costUsd.
function trial({ task, agent, model, n, passed, cost }) {
  const numbers = { durationMs: 60000, tokens: 20000, costUsd: cost, turns: 5 };
  return {
    task,
    agent,
    model,
    given: model,
    trial: n,
    ...numbers,
    exitCode: 0,
    isError: false,
    timedOut: false,
    score: {
      passed,
      reason: passed ? null : 'the frozen tests failed (exit 1)',
      ...numbers,
      reviews: { blockers: passed ? 0 : null },
      tests: { passed },
      check: { findings: 0, blocking: 0 },
      changedTests: [],
    },
  };
}

// A run file's record. tasks: [{ id, agent, kind }]; results: [{ task, agent, model, passes: [bool per trial], cost }].
function runRecord(startedAt, tasks, results) {
  const models = [...new Set(results.map((r) => r.model))];
  const trials = [];
  for (const r of results) r.passes.forEach((passed, i) => trials.push(trial({ task: r.task, agent: r.agent, model: r.model, n: i + 1, passed, cost: r.cost })));
  return {
    claudeVersion: '2.0.99 (Claude Code)',
    startedAt,
    cap: 1000,
    trialsPerModel: Math.max(...results.map((r) => r.passes.length)),
    models: models.map((m) => ({ given: m, model: m })),
    tasks: tasks.map((t) => ({ id: t.id, agent: t.agent, slice: t.id.replace(/^(P\d+)-(S-\d+)-.*$/, '$1/$2'), kind: t.kind })),
    trials,
    notRun: [],
  };
}

const report = (root) => runCli(['bench', 'report'], { cwd: root });
const said = (r) => `${r.stdout}\n${r.stderr}`;
const readReport = (root) => fs.readFileSync(path.join(root, ...REPORT.split('/')), 'utf8').replace(/\r\n/g, '\n');

// The agent's part of the report: from its `## <agent>` line to the next line starting `## `.
function part(text, agent) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^## .*\\b${agent}\\b`).test(l));
  assert.ok(start >= 0, `a "## ${agent}" heading in the report:\n${text}`);
  let end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  if (end < 0) end = lines.length;
  return lines.slice(start, end).join('\n');
}

const cells = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

// The first Markdown table of the part: { header: [cell], rows: [[cell]] }.
function matrix(section) {
  const lines = section.split('\n');
  const at = lines.findIndex((l) => l.trim().startsWith('|'));
  assert.ok(at >= 0, `a table in:\n${section}`);
  const header = cells(lines[at]);
  const rows = [];
  for (let i = at + 2; i < lines.length && lines[i].trim().startsWith('|'); i++) rows.push(cells(lines[i]));
  return { header, rows };
}

function suggested(section) {
  const m = section.match(/suggested model:?\s*`?(claude-[\w.-]+)/i);
  return m ? m[1] : null;
}

// Twenty tasks of the developer agent, one trial each; each model passes the first `pass` of them.
function twentyTasks(root, models) {
  const tasks = Array.from({ length: 20 }, (_, i) => ({ id: `P1-S-${String(i + 1).padStart(2, '0')}-developer`, agent: 'developer', kind: 'code' }));
  models.forEach(({ model, pass, cost }, j) => {
    const results = tasks.map((t, i) => ({ task: t.id, agent: 'developer', model, passes: [i < pass], cost }));
    writeJson(root, `${RUNS_DIR}/2026-12-0${j + 1}T10-00-00Z.json`, runRecord(`2026-12-0${j + 1}T10:00:00.000Z`, tasks, results));
  });
}

test('the report has one matrix per agent with a row per model and every column', () => {
  const root = project();
  const D1 = 'P1-S-01-developer';
  const D2 = 'P1-S-02-developer';
  const R1 = 'P1-S-03-reviewer';
  const R2 = 'P1-S-04-reviewer';
  const devTasks = [
    { id: D1, agent: 'developer', kind: 'code' },
    { id: D2, agent: 'developer', kind: 'tests' },
  ];
  const revTasks = [
    { id: R1, agent: 'reviewer', kind: 'defect planted' },
    { id: R2, agent: 'reviewer', kind: 'no defect' },
  ];
  // Two run files: the developer with opus in one, the developer with sonnet and the reviewer with
  // haiku in the other. Opus passes D1 three times of three and D2 two of three: pass rate 5/6 = 83%,
  // pass^k 1/2 = 50%.
  writeJson(
    root,
    `${RUNS_DIR}/2026-12-01T10-00-00Z.json`,
    runRecord('2026-12-01T10:00:00.000Z', devTasks, [
      { task: D1, agent: 'developer', model: OPUS, passes: [true, true, true], cost: 1 },
      { task: D2, agent: 'developer', model: OPUS, passes: [true, false, true], cost: 1 },
    ]),
  );
  writeJson(
    root,
    `${RUNS_DIR}/2026-12-02T10-00-00Z.json`,
    runRecord('2026-12-02T10:00:00.000Z', [...devTasks, ...revTasks], [
      { task: D1, agent: 'developer', model: SONNET, passes: [true, true, true], cost: 0.3 },
      { task: D2, agent: 'developer', model: SONNET, passes: [true, true, true], cost: 0.3 },
      { task: R1, agent: 'reviewer', model: HAIKU, passes: [true, true, false], cost: 0.05 },
      { task: R2, agent: 'reviewer', model: HAIKU, passes: [true, true, true], cost: 0.05 },
    ]),
  );

  const r = report(root);
  assert.equal(r.code, 0, said(r));
  const text = readReport(root);

  const expected = { developer: [OPUS, SONNET], reviewer: [HAIKU] };
  for (const [agent, models] of Object.entries(expected)) {
    const section = part(text, agent);
    const { header, rows } = matrix(section);
    assert.match(header[0], /model/i, `the first column is the model: ${header.join(' | ')}`);
    for (const col of COLUMNS) assert.ok(header.some((h) => col.test(h)), `the ${agent} matrix has a column matching ${col}: ${header.join(' | ')}`);
    assert.equal(rows.length, models.length, `${agent}: one row per model:\n${section}`);
    for (const m of models) assert.equal(rows.filter((row) => row[0].includes(m)).length, 1, `${agent}: one row for ${m}`);
    for (const other of [OPUS, SONNET, HAIKU].filter((m) => !models.includes(m))) {
      assert.ok(!rows.some((row) => row[0].includes(other)), `${agent}: no row for ${other}`);
    }
  }

  const dev = matrix(part(text, 'developer'));
  const opus = dev.rows.find((row) => row[0].includes(OPUS));
  const rate = dev.header.findIndex((h) => /pass rate/i.test(h));
  const passK = dev.header.findIndex((h) => /pass\^k/i.test(h));
  assert.match(opus[rate], /\b83%/, `opus pass rate 5/6: ${opus[rate]}`);
  assert.ok((opus[rate].match(/\d+(\.\d+)?%/g) ?? []).length >= 3, `the pass rate cell holds the rate and its interval: ${opus[rate]}`);
  assert.match(opus[passK], /\b50%/, `opus pass^k 1/2: ${opus[passK]}`);

  // Below each matrix, each task of the agent with its kind.
  for (const [agent, tasks] of [
    ['developer', devTasks],
    ['reviewer', revTasks],
  ]) {
    const section = part(text, agent);
    const below = section.slice(section.indexOf('|'));
    for (const t of tasks) {
      const line = below.split('\n').find((l) => l.includes(t.id));
      assert.ok(line, `${agent}: a line naming ${t.id} below the matrix:\n${section}`);
      assert.ok(line.includes(t.kind), `${agent}: ${t.id} with its kind ${t.kind}: ${line}`);
    }
  }
});

test('with one task the report names no suggested model and says there were too few tasks to tell', () => {
  const root = project();
  const R1 = 'P1-S-03-reviewer';
  const tasks = [{ id: R1, agent: 'reviewer', kind: 'defect planted' }];
  // Two run files for the reviewer agent, one per model, and one task (REQ-6.6 scenario).
  writeJson(root, `${RUNS_DIR}/2026-12-01T10-00-00Z.json`, runRecord('2026-12-01T10:00:00.000Z', tasks, [{ task: R1, agent: 'reviewer', model: OPUS, passes: [true, true, true], cost: 1 }]));
  writeJson(root, `${RUNS_DIR}/2026-12-02T10-00-00Z.json`, runRecord('2026-12-02T10:00:00.000Z', tasks, [{ task: R1, agent: 'reviewer', model: HAIKU, passes: [true, true, true], cost: 0.05 }]));

  const r = report(root);
  assert.equal(r.code, 0, said(r));
  const section = part(readReport(root), 'reviewer');
  assert.equal(suggested(section), null, `no suggested model:\n${section}`);
  assert.match(section, /too few tasks to tell/i);
});

test('the cheapest model whose interval overlaps the best is suggested', () => {
  const root = project();
  // Opus passes 20 of 20 (interval about 84% to 100%), sonnet 18 of 20, haiku 17 of 20 (about 64%
  // to 95%): every interval overlaps the best's, and haiku costs least.
  twentyTasks(root, [
    { model: OPUS, pass: 20, cost: 1 },
    { model: SONNET, pass: 18, cost: 0.3 },
    { model: HAIKU, pass: 17, cost: 0.05 },
  ]);
  const r = report(root);
  assert.equal(r.code, 0, said(r));
  const section = part(readReport(root), 'developer');
  assert.equal(suggested(section), HAIKU, section);
  assert.doesNotMatch(section, /too few tasks to tell/i);
});

test('a model whose interval lies wholly below the best is not suggested', () => {
  const root = project();
  // Opus passes 20 of 20 (interval about 84% to 100%); haiku 4 of 20 (about 8% to 42%) lies wholly
  // below it, so the cheapest model not clearly worse is sonnet, 17 of 20.
  twentyTasks(root, [
    { model: OPUS, pass: 20, cost: 1 },
    { model: SONNET, pass: 17, cost: 0.3 },
    { model: HAIKU, pass: 4, cost: 0.05 },
  ]);
  const r = report(root);
  assert.equal(r.code, 0, said(r));
  const section = part(readReport(root), 'developer');
  assert.equal(suggested(section), SONNET, section);
});

test('the same run files give the same report', () => {
  const root = project();
  twentyTasks(root, [
    { model: OPUS, pass: 19, cost: 1 },
    { model: SONNET, pass: 16, cost: 0.3 },
  ]);
  const hash = () => crypto.createHash('sha256').update(fs.readFileSync(path.join(root, ...REPORT.split('/')))).digest('hex');

  const first = report(root);
  assert.equal(first.code, 0, said(first));
  const a = hash();

  // A second run with the report already there, and a third from scratch with a file outside
  // runs/ changed: the report is made from the run files and nothing else.
  const second = report(root);
  assert.equal(second.code, 0, said(second));
  assert.equal(hash(), a, 'the second report has the same bytes');

  writeJson(root, 'docs/benchmark/tasks.json', { source: 'project', tasks: [{ id: 'P9-S-99-developer', agent: 'developer' }] });
  fs.rmSync(path.join(root, ...REPORT.split('/')));
  const third = report(root);
  assert.equal(third.code, 0, said(third));
  assert.equal(hash(), a, 'the report made again from scratch has the same bytes');
  assert.ok(!readReport(root).includes('P9-S-99-developer'), 'nothing from tasks.json is in the report');
});

test('the report tells the person to set the models in a pull request', () => {
  const models = { developer: OPUS };
  const root = project({ models });
  twentyTasks(root, [
    { model: OPUS, pass: 20, cost: 1 },
    { model: SONNET, pass: 18, cost: 0.3 },
  ]);
  const config = fs.readFileSync(path.join(root, '.slicekit', 'config.json'), 'utf8');

  const r = report(root);
  assert.equal(r.code, 0, said(r));
  const text = readReport(root);
  assert.match(text, /slicekit models apply/);
  assert.match(text, /pull request/i);
  // The suggestion sets no model (REQ-6.1): the config is unchanged.
  assert.equal(fs.readFileSync(path.join(root, '.slicekit', 'config.json'), 'utf8'), config, 'the config is unchanged');
});
