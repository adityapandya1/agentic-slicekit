// P9/S-66 (REQ-6.3, REQ-6.5, REQ-6.9, D-114, D-121, D-124): a benchmark run. Each confirmed task
// of <docsRoot>/benchmark/tasks.json runs with each model, `bench.trials` times, each trial in a new
// folder under the system's temporary folder holding a copy of the task's files: no `.git`, so no
// history and no remote, no `.claude/`, and for a developer or fixer task no file of the reference
// answer. The run file <docsRoot>/benchmark/runs/<time>.json records each trial and the trials left
// unrun by the cap or by a timed-out trial, whose costUsd is null:
//   { claudeVersion, startedAt, cap, trialsPerModel, models: [{ given, model }], probes, spentUsd,
//     tasks: [{ id, agent, slice, lane, kind }],
//     trials: [{ task, agent, model, given, trial, durationMs, tokens, costUsd, turns, exitCode, isError, timedOut, error, score }],
//     notRun: [{ task, agent, model, trial }] }
// P9/S-67 (REQ-6.4): each trial's score, from src/bench/score.js, is written into its record before
// its folder is removed.
// P9/S-68 (REQ-6.6, D-118): the run file records each task with its kind (taskKind), and once the
// run file is written the run regenerates <docsRoot>/benchmark/report.md from every run file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { kitPaths } from '../paths.js';
import { readText, writeText } from '../fs.js';
import { mergedChange, readBlobs, treeAt } from './tasks.js';
import { DESIGN_BREAKS, isScreen, plantDefect } from './plant.js';
import { runsDir } from './cap.js';

const KIT = fileURLToPath(new URL('../../', import.meta.url));

export class BenchError extends Error {}

export function readConfirmed(root, cfg) {
  const rel = `${cfg.docsRoot}/benchmark/tasks.json`;
  const file = path.join(root, ...rel.split('/'));
  if (!fs.existsSync(file)) throw new BenchError(`${rel} does not exist: run slicekit bench pick, read the list, then slicekit bench pick --confirm`);
  let record;
  try {
    record = JSON.parse(readText(file));
  } catch (e) {
    throw new BenchError(`${rel}: ${e.message}`);
  }
  const tasks = Array.isArray(record?.tasks) ? record.tasks : [];
  if (tasks.length === 0) throw new BenchError(`${rel} lists no task`);
  return tasks;
}

// Every file under dir, as { <path with />: <text> }; `.git` and `node_modules` are left out.
export function readTree(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== '.git' && e.name !== 'node_modules') walk(full);
      } else out[path.relative(dir, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

// The files a trial of the task gets. A developer or fixer task gets the files at its commit (the
// pack's `before` folder); a reviewer, auditor, ops or designer task gets those with the change it
// judges laid over them, the defect planted again from the recorded seed.
// The files at the task's commit (the pack's `before` folder).
export function commitFiles(root, task) {
  if (task.pack) return readTree(path.join(KIT, ...String(task.pack).split('/'), 'before'));
  if (!task.at) throw new BenchError(`task ${task.id}: no commit to copy the files from`);
  const names = Object.keys(treeAt(root, task.at));
  const texts = readBlobs(root, names.map((rel) => `${task.at}:${rel}`));
  const files = {};
  names.forEach((rel, i) => {
    if (texts[i] !== null) files[rel] = texts[i];
  });
  return files;
}

// The hidden reference answer: the pack's `reference` folder, or the merged change.
export function referenceFiles(root, task) {
  if (task.pack) return readTree(path.join(KIT, ...String(task.pack).split('/'), 'reference'));
  return task.reference?.head && task.at ? mergedChange(root, task.at, task.reference.head) : {};
}

// A test-writing task (a developer task of kind `tests`) writes the frozen tests' files itself.
export const writesTests = (task) => task.agent === 'developer' && task.kind === 'tests';

// P9/S-68 (REQ-6.6, D-118): a task's kind, as the run file records it and the report lists it:
// `code` or `tests` for a developer task, `<defect> planted` or `none planted` for a judged task,
// `blocker replayed` for a fixer task.
export function taskKind(task) {
  if (task.agent === 'developer') return writesTests(task) ? 'tests' : 'code';
  if (task.agent === 'fixer') return 'blocker replayed';
  if (['reviewer', 'auditor', 'ops', 'designer'].includes(task.agent)) return task.defect ? `${task.defect.kind ?? 'defect'} planted` : 'none planted';
  return task.kind ? String(task.kind) : 'task';
}

// The run file's record of the tasks it ran: [{ id, agent, slice, lane, kind }].
export const taskEntries = (tasks) => tasks.map((t) => ({ id: t.id, agent: t.agent, slice: t.slice ?? null, lane: t.lane ?? null, kind: taskKind(t) }));

export function taskFiles(root, task) {
  const files = commitFiles(root, task);
  if (writesTests(task)) for (const t of task.tests ?? []) delete files[t.file];
  const judged = ['reviewer', 'auditor', 'ops', 'designer'].includes(task.agent);
  // The answer stays out: the task's commit (the pack's `before`) is from before the merged change.
  if (!judged) return files;
  const ref = referenceFiles(root, task);
  let change = ref;
  if (task.defect) {
    const opts = task.agent === 'designer' ? { kinds: DESIGN_BREAKS, accept: isScreen } : {};
    const planted = plantDefect(ref, task.seed, opts);
    if (planted) change = planted.change;
  }
  return { ...files, ...change };
}

// A trial folder holds no `.git` and no `.claude/`: the project's settings, hooks, agents and
// commands would otherwise run in the trial.
export const SAFE = (rel) => rel !== '' && !rel.split('/').includes('..') && !path.isAbsolute(rel) && !/^[A-Za-z]:/.test(rel) && !['.git', '.claude'].includes(rel.split('/')[0].toLowerCase());

// The files a trial folder made from files holds.
export const folderFiles = (files) => Object.fromEntries(Object.entries(files).filter(([rel]) => SAFE(rel)));

export function makeTrialFolder(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slicekit-trial-'));
  for (const [rel, text] of Object.entries(files)) {
    if (!SAFE(rel)) continue;
    const file = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return dir;
}

function agentBrief(root, cfg, agent) {
  const file = path.join(kitPaths(root, cfg).claude, 'agents', `${agent}.md`);
  if (!fs.existsSync(file)) return `You are the ${agent} agent.`;
  return readText(file).replace(/^---\n[\s\S]*?\n---\n/, '').trim();
}

const WORK = {
  developer: (t) =>
    writesTests(t)
      ? `Write these tests of the slice's evaluation set, each failing until the slice's code exists and writing no code:\n${(t.tests ?? []).map((x) => `- ${x.file}${x.name ? ` » ${x.name}` : ''}`).join('\n')}`
      : `Write the code that makes these tests pass, changing no test:\n${(t.tests ?? []).map((x) => `- ${x.file}${x.name ? ` » ${x.name}` : ''}`).join('\n')}`,
  fixer: (t) => `Fix the blocker the verdict ${t.verdict?.path ?? ''} names, changing no frozen test.`,
  reviewer: () => 'Review the change in this folder. Report each defect with its file and line, or say there is none.',
  // P9/S-67 review r3: the auditor records each gap with `<cli> gaps add`, which the scorer reads
  // first, and names it in its reply as well.
  auditor: (t, cfg) => {
    const cli = String(cfg?.cli ?? '').trim() || 'slicekit';
    return `Audit the change in this folder against its slice file. Record each gap with \`${cli} gaps add --class <class> --where <file>:<line> --what <text>\`, <class> one of missing, unsupported, contradiction, unknown, unrequested, and also name each gap in your reply with its file and line. With no gap, record none and say there is none.`;
  },
  ops: () => 'Check the change in this folder for what would fail in production. Report each finding with its file and line, or say there is none.',
  designer: () => 'Review the screens in this folder against the design rules. Report each break with its file, or say there is none.',
};

export function trialPrompt(root, cfg, task) {
  const work = (WORK[task.agent] ?? WORK.reviewer)(task, cfg);
  return `${agentBrief(root, cfg, task.agent)}\n\n## Task ${task.id}\n\nThe slice file is ${task.sliceFile}.\n\n${work}\n`;
}

// The planned trials: for each task, each model, trials 1..n.
export function planTrials(tasks, models, n) {
  const out = [];
  for (const task of tasks) for (const m of models) for (let trial = 1; trial <= n; trial++) out.push({ task, model: m, trial, agent: task.agent });
  return out;
}

// The run file is committed, so no text in it holds a secret's value or a local absolute path (the
// project, the home folder or the temporary folder, which carry the user's name): each string is
// scrubbed before it is written.
function scrubber(root, secrets) {
  const pairs = [];
  for (const s of secrets) if (s) pairs.push([s, '[redacted]']);
  const places = [
    [root, '<project>'],
    [os.tmpdir(), '<tmp>'],
    [os.homedir(), '~'],
  ].filter(([p]) => p);
  for (const [p, label] of places) {
    for (const form of new Set([p, p.split('\\').join('/'), p.split('/').join('\\')])) pairs.push([form, label]);
  }
  // Longest first, so the project inside the home folder is named as the project.
  pairs.sort((a, b) => b[0].length - a[0].length);
  const scrub = (v) => {
    if (typeof v === 'string') {
      let out = v;
      for (const [from, to] of pairs) out = out.split(from).join(to);
      return out;
    }
    if (Array.isArray(v)) return v.map(scrub);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x)]));
    return v;
  };
  return scrub;
}

export function removeFolders(folders) {
  for (const dir of folders) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows can hold a handle briefly; the system's temporary folder cleaner takes it.
    }
  }
}

// The run file's name for a run started at startedAt: a name no earlier run file has.
export function runFileName(root, cfg, startedAt) {
  const dir = runsDir(root, cfg);
  const stamp = startedAt.replace(/\.\d+Z$/, 'Z').replace(/:/g, '-');
  let name = `${stamp}.json`;
  for (let i = 2; fs.existsSync(path.join(dir, name)); i++) name = `${stamp}-${i}.json`;
  return name;
}

// Writes the run file, scrubbed of secrets and local absolute paths. The run writes it again after
// each trial under the same name (review r1, H-2), so the spend of the trials already run is on
// disk if the run stops.
export function writeRunFile(root, cfg, record, { secrets = [], name = runFileName(root, cfg, record.startedAt) } = {}) {
  const text = `${JSON.stringify(scrubber(root, secrets)(record), null, 2)}\n`;
  writeText(path.join(runsDir(root, cfg), name), text);
  return `${cfg.docsRoot}/benchmark/runs/${name}`;
}
