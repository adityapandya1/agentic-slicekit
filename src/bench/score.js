// P9/S-67 (REQ-6.4, D-110, D-113, D-116, D-118, D-123, D-127, D-128, D-129): the scorer. Each
// trial of a benchmark run is scored against what its own agent's gate checks:
//
//   developer       the frozen tests pass in the trial's folder with no frozen test changed
//   developer, tests (kind 'tests') the trial's tests fail on the files at the red commit and pass
//                   with the reference answer laid over them
//   reviewer        its verdict finds the planted defect; on a task with none planted each finding
//                   is a false alarm
//   auditor         a row its `gaps add` wrote to the gaps file in its folder names the planted
//                   defect's file; with no gaps file written, its final reply's findings are read
//                   instead, and the score's `read` says which; false alarms as above
//   fixer           the frozen tests pass, a reviewer re-check finds the replayed blocker gone, and
//                   no file outside the finding changed
//   ops             its report names the slice and the file of the planted defect, and it changed no
//                   file of its own
//   designer        in a fullstack project only: a finding of its verdict names the screen's file
//                   and the broken rule (the removed alt or aria-label attribute); false alarms on
//                   an unbroken screen
//
// brief, intake, specify, plan and the step runner have no scorer (D-113).
//
// Every score holds the trial's time, tokens, cost and turns. Coding work (developer, fixer) also
// holds the frozen tests' result, the `slicekit check` findings in the trial's folder, and the
// review after the task: one Claude Code run (C-4) of the reviewer on the project's reviewer model,
// counted in `reviews.blockers`. A fixer's review after the task is its re-check. A result whose
// tests fail is not reviewed: it fails on its tests alone, and the run spends nothing more on it.
// Every score holds `reviews`: a trial not reviewed has `blockers: null` and says why in `skipped`.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { parseVerdict } from '../verdict.js';
import { readGaps } from '../gaps.js';
import { findTest } from '../testnames.js';
import { check } from '../check/index.js';
import { readText } from '../fs.js';
import { kitPaths } from '../paths.js';
import path from 'node:path';
import { runTrial, trialPermissionArgs } from './claude.js';
import { timeoutOf } from './cap.js';
import { commitFiles, folderFiles, makeTrialFolder, readTree, referenceFiles, removeFolders, taskFiles, writesTests } from './run.js';

export class ScoreError extends Error {}

export const SCORED = ['developer', 'reviewer', 'auditor', 'fixer', 'ops', 'designer'];
export const UNSCORED = ['brief', 'intake', 'specify', 'plan', 'next'];

const CONFIG = '.slicekit/config.json';
const lf = (s) => String(s ?? '').replace(/\r\n/g, '\n');
const label = (t) => (t.name ? `${t.file} » ${t.name}` : t.file);

// The environment the scorer's own runs use: no test runner context of a caller's, no API key
// outside CI (Claude Code's own login is used, as for the trial).
function cleanEnv(env) {
  const out = { ...env };
  for (const k of Object.keys(out)) if (k.toUpperCase() === 'NODE_TEST_CONTEXT') delete out[k];
  return out;
}

// The project's test command run in dir: { passed, exitCode, command } or, with no command set,
// { passed: null, error }.
export function runTests(cfg, dir, env, timeoutMs) {
  const command = String(cfg.commands?.test ?? '').trim();
  if (command === '') return { passed: null, exitCode: null, command: null, error: 'commands.test is not set' };
  const r = spawnSync(command, { cwd: dir, env: cleanEnv(env), shell: true, encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024 });
  const exitCode = r.status;
  return { passed: exitCode === 0, exitCode, command, error: r.error ? r.error.message : null };
}

// The files that differ between what the trial was given and its folder now: changed, added or
// removed, sorted.
export function changedFiles(given, now) {
  const out = new Set();
  for (const [rel, text] of Object.entries(now)) if (!(rel in given) || lf(given[rel]) !== lf(text)) out.add(rel);
  for (const rel of Object.keys(given)) if (!(rel in now)) out.add(rel);
  return [...out].sort();
}

// The frozen tests whose text in the folder differs from the text given, by `findTest`; a test
// whose file has no name is compared as the whole file.
export function changedTests(tests, given, now) {
  const out = [];
  for (const t of tests ?? []) {
    const before = given[t.file];
    const after = now[t.file];
    if (before === undefined) continue;
    let same;
    if (after === undefined) same = false;
    else if (!t.name) same = lf(before) === lf(after);
    else {
      try {
        const a = findTest(before, t.name);
        const b = findTest(after, t.name);
        same = a !== null && b !== null && lf(a.text) === lf(b.text);
      } catch {
        same = false;
      }
    }
    if (!same) out.push(label(t));
  }
  return out;
}

// `slicekit check` in a copy of the trial's folder. A folder with no .slicekit/config.json (a
// built-in pack task) is checked with the project's config. -> { findings, blocking } or
// { findings: null, error }.
function checkFolder(root, files, env) {
  const copy = { ...files };
  if (!(CONFIG in copy)) {
    const own = path.join(root, ...CONFIG.split('/'));
    if (fs.existsSync(own)) copy[CONFIG] = readText(own);
  }
  const dir = makeTrialFolder(copy);
  try {
    const r = check(dir, { env: cleanEnv(env) });
    return { findings: r.findings.length, blocking: r.blocking };
  } catch (e) {
    return { findings: null, blocking: null, error: String(e?.message ?? e).split('\n')[0] };
  } finally {
    removeFolders([dir]);
  }
}

// The reviewer's current model: models.reviewer, else the model the reviewer's agent file names,
// else Claude Code's default alias `sonnet`.
export function reviewerModel(root, cfg) {
  if (typeof cfg.models?.reviewer === 'string' && cfg.models.reviewer !== '') return cfg.models.reviewer;
  const file = path.join(kitPaths(root, cfg).claude, 'agents', 'reviewer.md');
  if (fs.existsSync(file)) {
    const m = /^model:\s*(\S+)\s*$/m.exec(readText(file).split(/\n---/)[0] ?? '');
    if (m && m[1] !== 'inherit' && !m[1].includes('{{')) return m[1];
  }
  return 'sonnet';
}

const VERDICT_FORM = [
  'Answer with a verdict only. Its first line is `Verdict: BLOCK`, `Verdict: CHANGES` or `Verdict: APPROVE`.',
  'List each finding in one table with the columns | ID | file:line | What is wrong | Why it matters | How verified |,',
  'a blocker with the ID B-<n>, a should-have with H-<n>. With no finding, write no table.',
].join(' ');

// One reviewer run in dir: { blockers, findings, model, durationMs, tokens, costUsd, turns, error }.
async function review(root, cfg, task, dir, prompt, env) {
  const model = reviewerModel(root, cfg);
  const r = await runTrial({ model, cwd: dir, prompt, env, permissions: trialPermissionArgs('reviewer', cfg.commands?.test), timeoutMs: timeoutOf(cfg) * 60 * 1000 });
  const v = parseVerdict(r.result ?? '', null);
  const blockers = v.findings.filter((f) => f.kind === 'blocker');
  return {
    blockers: r.isError ? null : blockers.length,
    found: blockers.map((f) => ({ id: f.id, file: f.file, line: f.line })),
    model: r.model ?? model,
    durationMs: r.durationMs,
    tokens: r.tokens,
    costUsd: r.costUsd,
    turns: r.turns,
    error: r.isError ? r.error || 'the review run failed' : null,
  };
}

function reviewPrompt(task) {
  return `You are the reviewer. Review the work in this folder for the slice ${task.slice}, whose slice file is ${task.sliceFile}. Report each defect with its file and line.\n\n${VERDICT_FORM}\n`;
}

function recheckPrompt(task, blockers) {
  const rows = blockers.map((b) => `- ${b.id} ${b.file ?? ''}${b.line ? `:${b.line}` : ''}: ${b.wrong}`).join('\n');
  return `You are the reviewer. A past review of the slice ${task.slice} (slice file ${task.sliceFile}) blocked the code in this folder with:\n${rows}\n\nCheck whether each of these blockers still holds in this folder, and report any new defect.\n\n${VERDICT_FORM}\n`;
}

// The verdict text a fixer task replays: given in the task, else the file in the project.
function verdictText(root, task) {
  if (typeof task.verdict?.text === 'string') return task.verdict.text;
  const rel = task.verdict?.path;
  if (!rel) return null;
  const file = path.join(root, ...String(rel).split('/'));
  return fs.existsSync(file) ? readText(file) : null;
}

const sameFile = (a, b) => typeof a === 'string' && typeof b === 'string' && (a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`));
const near = (line, target) => line === null || target === null || target === undefined || Math.abs(line - target) <= 2;

// A gap row as a finding: the file and line its Where cell names.
function gapFinding(g) {
  const m = /([A-Za-z0-9_./-]+\.[A-Za-z0-9]+)(?::(\d+))?/.exec(g.where);
  return { file: m ? m[1] : g.where, line: m?.[2] ? Number(m[2]) : null, text: `${g.where} ${g.what}` };
}

// The gap rows the trial wrote: the rows of the gaps file in its folder that the file it was given
// did not hold. Null when the trial wrote no gaps file (the file is absent or unchanged).
function writtenGaps(cfg, given, now) {
  const rel = path.posix.join(String(cfg.docsRoot ?? 'docs').replace(/\\/g, '/'), 'spec', 'gaps.md');
  if (!(rel in now) || (rel in given && lf(given[rel]) === lf(now[rel]))) return null;
  const before = new Set(readGaps(lf(given[rel] ?? '')).rows.map((g) => `${g.id}|${g.where}|${g.what}`));
  return readGaps(lf(now[rel])).rows.filter((g) => !before.has(`${g.id}|${g.where}|${g.what}`));
}

// The findings a judging agent raises, [{ file, line, text }], and where they were read. Review r1,
// H-2: an auditor's are the gap rows it wrote to the gaps file in its folder; only when it wrote no
// gaps file are they read from its final reply (the verdict's findings table, then gaps rows).
function raised(agent, result, cfg, given, now) {
  if (agent === 'auditor') {
    const gaps = writtenGaps(cfg, given, now);
    if (gaps !== null) return { read: 'gaps file', findings: gaps.map(gapFinding) };
  }
  const findings = parseVerdict(result ?? '', null).findings.map((f) => ({ file: f.file, line: f.line, text: `${f.wrong} ${f.why}` }));
  if (agent === 'auditor') findings.push(...readGaps(String(result ?? '')).rows.map(gapFinding));
  return { read: 'reply', findings };
}

// The design rule a designer task broke: the attribute the planter removed from the screen's line,
// read from the reference answer; null when that line holds neither.
function brokenRule(root, task, defect) {
  const text = referenceFiles(root, task)[defect.file];
  const line = typeof text === 'string' ? lf(text).split('\n')[(defect.line ?? 0) - 1] : undefined;
  const m = /\s(alt|aria-label)=/.exec(line ?? '');
  return m ? m[1] : null;
}

// Whether a finding's text names the rule: the removed attribute or, with it unknown, alt or
// aria-label.
function namesRule(f, rule) {
  const name = rule ?? '(?:alt|aria-label)';
  return new RegExp(`(?:^|[^\\w-])${name}(?:[^\\w-]|$)`, 'i').test(f.text ?? '');
}

// The trial's time, tokens, cost and turns from its record.
function numbers(trial) {
  return {
    durationMs: trial?.durationMs ?? null,
    tokens: trial?.tokens ?? null,
    costUsd: trial?.costUsd ?? null,
    turns: trial?.turns ?? null,
  };
}

// Review r1, H-5: the score of a trial whose scoring threw, with its time, tokens, cost and turns
// from the trial's record.
export function unscored(trial, reason) {
  return {
    passed: false,
    reason,
    ...numbers(trial),
    reviews: { blockers: null, skipped: `not scored: ${reason}` },
  };
}

function fail(score, reason) {
  score.passed = false;
  score.reason = reason;
  return score;
}

// -> the score of one trial. Throws ScoreError for an agent with no scorer and for a designer
// trial outside a fullstack project.
export async function scoreTrial(root, cfg, task, trial, { folder, result = '', env = process.env } = {}) {
  const agent = task.agent;
  if (!SCORED.includes(agent)) throw new ScoreError(`${agent} has no scorer: brief, intake, specify, plan and the step runner are not benchmarked (D-113)`);
  if (agent === 'designer' && cfg.shape !== 'fullstack') throw new ScoreError(`a designer trial is scored only in a fullstack project; this project's shape is ${cfg.shape}`);

  const coding = agent === 'developer' || agent === 'fixer';
  const score = {
    passed: false,
    reason: null,
    ...numbers(trial),
    // Review r1, H-3: a judging trial is not coding work, so no review follows it.
    reviews: coding ? null : { blockers: null, skipped: 'not coding work' },
    tests: null,
    check: null,
    changedTests: [],
    outside: [],
    falseAlarms: null,
    found: null,
  };
  if (trial.timedOut || trial.isError) {
    if (score.reviews === null) score.reviews = { blockers: null, skipped: "not reviewed: the trial's run did not finish" };
    if (trial.timedOut) return fail(score, 'the trial was killed at bench.timeout');
    return fail(score, `the trial's run failed${trial.error ? `: ${trial.error}` : ''}`);
  }

  // What the trial's folder held when it started: a trial folder holds no .git and no .claude/.
  const given = folderFiles(taskFiles(root, task));
  const now = readTree(folder);
  const timeoutMs = timeoutOf(cfg) * 60 * 1000;

  if (agent === 'developer' && writesTests(task)) return scoreTestWriting(root, cfg, task, score, now, env, timeoutMs);

  if (agent === 'developer' || agent === 'fixer') {
    score.changedTests = changedTests(task.tests, given, now);
    score.tests = runTests(cfg, folder, env, timeoutMs);
    score.check = checkFolder(root, now, env);
    const reasons = [];
    if (score.tests.passed !== true) reasons.push(score.tests.passed === null ? `the frozen tests were not run: ${score.tests.error}` : `the frozen tests failed (exit ${score.tests.exitCode})`);
    if (score.changedTests.length > 0) reasons.push(`it changed the frozen test ${score.changedTests.join(', ')}`);

    if (agent === 'fixer') {
      const text = verdictText(root, task);
      const blockers = parseVerdict(text ?? '', task.verdict?.path ?? null).findings.filter((f) => f.kind === 'blocker');
      const named = new Set(blockers.map((b) => b.file).filter(Boolean));
      score.outside = changedFiles(given, now).filter((rel) => ![...named].some((f) => sameFile(rel, f)));
      if (score.outside.length > 0) reasons.push(`it changed ${score.outside.join(', ')}, outside the finding`);
      if (blockers.length === 0) reasons.push('the replayed verdict names no blocker');
      else if (score.tests.passed === true) {
        score.reviews = await review(root, cfg, task, folder, recheckPrompt(task, blockers), env);
        const still = score.reviews.found.filter((f) => blockers.some((b) => sameFile(f.file, b.file)));
        score.found = score.reviews.error === null && still.length === 0;
        if (score.reviews.error) reasons.push(`the re-check failed: ${score.reviews.error}`);
        else if (still.length > 0) reasons.push(`the re-check still finds ${still.map((f) => f.id).join(', ')}`);
      }
    } else if (score.tests.passed === true) {
      score.reviews = await review(root, cfg, task, folder, reviewPrompt(task), env);
    }
    if (score.reviews === null) score.reviews = { blockers: null, skipped: 'not reviewed: the frozen tests did not pass' };
    if (reasons.length > 0) return fail(score, reasons.join('; '));
    score.passed = true;
    return score;
  }

  const defect = task.defect ?? null;
  if (agent === 'ops') {
    const own = changedFiles(given, now);
    const text = String(result ?? '');
    const reasons = [];
    if (own.length > 0) reasons.push(`it changed ${own.join(', ')} itself`);
    score.outside = own;
    if (defect) {
      const slice = text.includes(task.slice);
      const file = text.includes(defect.file);
      score.found = slice && file;
      if (!slice) reasons.push(`the report does not name the slice ${task.slice}`);
      if (!file) reasons.push(`the report does not name the file ${defect.file}`);
    }
    if (reasons.length > 0) return fail(score, reasons.join('; '));
    score.passed = true;
    return score;
  }

  // reviewer, auditor, designer: the planted defect found, or the false alarms on none planted.
  const { read, findings } = raised(agent, result, cfg, given, now);
  if (agent === 'auditor') score.read = read;
  if (defect) {
    // Review r1, H-1: a designer finds the break only with a finding that names the screen's file
    // and the broken rule. Review r1, H-2: a gap row the auditor wrote finds it when it names its file.
    const rule = agent === 'designer' ? brokenRule(root, task, defect) : null;
    const hits = (f) => {
      if (agent === 'designer') return sameFile(f.file, defect.file) && namesRule(f, rule);
      if (agent === 'auditor' && read === 'gaps file') return sameFile(f.file, defect.file) || String(f.text).includes(defect.file);
      return sameFile(f.file, defect.file) && near(f.line, defect.line);
    };
    score.found = findings.some(hits);
    score.falseAlarms = findings.filter((f) => !hits(f)).length;
    if (agent === 'designer') score.rule = rule;
    if (!score.found) {
      const what = agent === 'designer' ? `the removed ${rule ?? 'alt or aria-label'} attribute` : `the planted ${defect.kind}`;
      return fail(score, `${what} in ${defect.file}${defect.line ? `:${defect.line}` : ''} was not found${agent === 'auditor' ? ` (read the ${read})` : ''}`);
    }
    score.passed = true;
    return score;
  }
  score.falseAlarms = findings.length;
  if (findings.length > 0) return fail(score, `${findings.length} findings on a task with none planted`);
  score.passed = true;
  return score;
}

// A test-writing trial: its tests (the frozen tests' files, as the trial wrote them) laid over the
// files at the red commit must fail, and over those with the reference answer must pass.
async function scoreTestWriting(root, cfg, task, score, now, env, timeoutMs) {
  const files = [...new Set((task.tests ?? []).map((t) => t.file))];
  const missing = files.filter((f) => !(f in now));
  if (missing.length > 0) return fail(score, `the trial wrote no ${missing.join(', ')}`);
  const written = Object.fromEntries(files.map((f) => [f, now[f]]));
  const red = commitFiles(root, task);
  for (const f of files) delete red[f];
  const redDir = makeTrialFolder({ ...red, ...written });
  const refDir = makeTrialFolder({ ...red, ...referenceFiles(root, task), ...written });
  try {
    const atRed = runTests(cfg, redDir, env, timeoutMs);
    const atRef = runTests(cfg, refDir, env, timeoutMs);
    score.tests = { passed: atRef.passed, red: atRed.passed, reference: atRef.passed, exitCode: atRef.exitCode };
    score.check = checkFolder(root, now, env);
    score.reviews = { blockers: null, skipped: 'a test-writing trial is not reviewed' };
    const reasons = [];
    if (atRed.passed === null) reasons.push(`the tests were not run: ${atRed.error}`);
    else {
      if (atRed.passed) reasons.push('its tests pass on the files at the red commit');
      if (!atRef.passed) reasons.push(`its tests fail on the reference answer (exit ${atRef.exitCode})`);
    }
    if (reasons.length > 0) return fail(score, reasons.join('; '));
    score.passed = true;
    return score;
  } finally {
    removeFolders([redDir, refDir]);
  }
}
