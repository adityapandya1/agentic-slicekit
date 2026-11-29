// P9/S-65 (REQ-6.2, D-116, D-123, D-127, D-129): the benchmark tasks `slicekit bench pick` suggests
// from the merged slices that have frozen tests. A task holds the slice file, the files at the
// slice's red commit and its frozen tests; the merged change (the files the slice changed, as its
// pull request merged them) is kept apart in `reference`, the hidden answer. A reviewer, auditor or
// ops task judges `change`: the merged change with one defect of D-123 planted, or none, recorded in
// `defect` with the `seed` that chose it. A fixer task replays a past verdict with a blocker: the
// verdict and the files at the head it judged (D-127). A designer task, in a fullstack project only,
// is a screen of the merged change with one design rule broken, or none (D-129).
//
// The files of a task are read with git when a caller reads them: `files` has one property per file
// of the commit's tree, and its text is read the first time it is asked for.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { AGENT_ROLES } from '../config.js';
import { isRepo } from '../git.js';
import { kitPaths } from '../paths.js';
import { listSlices, frozenOf } from '../state/index.js';
import { parseSliceFile } from '../slicefile.js';
import { readText } from '../fs.js';
import { DESIGN_BREAKS, isScreen, plantDefect, seedOf } from './plant.js';

// The agents whose tasks plant a defect, and the ones of them that keep some tasks with none, to
// count false alarms (D-123): ops tasks plant one in each change that has a place for it.
export const PLANTED = ['reviewer', 'auditor', 'ops'];
const NONE_KEPT = ['reviewer', 'auditor'];
const MERGED = ['merged', 'released'];
// Kit bookkeeping a slice's pull request carries: never part of the answer.
const BOOKKEEPING = /^\.slicekit\//;

function gitRaw(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
}

const posix = (p) => p.split(path.sep).join('/');

// The files of `sha`'s tree, as an object whose properties read each file's text on first use.
export function treeAt(root, sha) {
  const names = gitRaw(root, ['ls-tree', '-r', '-z', '--name-only', sha]).split('\0').filter(Boolean);
  const files = {};
  const cache = new Map();
  for (const rel of names) {
    Object.defineProperty(files, rel, {
      enumerable: true,
      get() {
        if (!cache.has(rel)) cache.set(rel, gitRaw(root, ['show', `${sha}:${rel}`]));
        return cache.get(rel);
      },
    });
  }
  return files;
}

// `git cat-file --batch` over the given object names, in one call: each one's text, or null when
// the repository has no such object.
export function readBlobs(root, specs) {
  if (specs.length === 0) return [];
  const buf = execFileSync('git', ['cat-file', '--batch'], { cwd: root, input: `${specs.join('\n')}\n`, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 1024 * 1024 * 1024 });
  const out = [];
  let at = 0;
  for (let i = 0; i < specs.length; i++) {
    const nl = buf.indexOf(10, at);
    const header = buf.subarray(at, nl).toString('utf8');
    at = nl + 1;
    const m = /^\S+ \S+ (\d+)$/.exec(header);
    if (!m) {
      out.push(null);
      continue;
    }
    const size = Number(m[1]);
    out.push(buf.subarray(at, at + size).toString('utf8'));
    at += size + 1;
  }
  return out;
}

// The full SHA of each given commit, in one `git cat-file --batch-check` call; null for one the
// repository has not.
export function resolveCommits(root, shas) {
  const given = [...new Set(shas.filter((s) => typeof s === 'string' && /^[0-9a-f]{4,40}$/i.test(s)))];
  const out = new Map();
  if (given.length === 0) return out;
  const text = execFileSync('git', ['cat-file', '--batch-check'], { cwd: root, input: `${given.map((s) => `${s}^{commit}`).join('\n')}\n`, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  text.split('\n').slice(0, given.length).forEach((line, i) => {
    const m = /^([0-9a-f]{40}) commit \d+$/.exec(line.trim());
    out.set(given[i], m ? m[1] : null);
  });
  return out;
}

// The merged change: each file the slice changed between its red commit and the merged head, as the
// head has it; a file the slice deleted is not in it, nor the kit's bookkeeping.
export function mergedChange(root, red, head) {
  const changed = gitRaw(root, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=d', red, head])
    .split('\0')
    .filter((rel) => rel && !BOOKKEEPING.test(rel))
    .sort();
  const texts = readBlobs(root, changed.map((rel) => `${head}:${rel}`));
  const out = {};
  changed.forEach((rel, i) => {
    if (texts[i] !== null) out[rel] = texts[i];
  });
  return out;
}

// The agents the project has: its rendered agent files, else the shape's; a designer only in a
// fullstack project.
export function projectAgents(root, cfg) {
  const dir = path.join(kitPaths(root, cfg).claude, 'agents');
  let agents = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)).filter((a) => AGENT_ROLES.includes(a))
    : [];
  if (agents.length === 0) agents = AGENT_ROLES.filter((a) => a !== 'designer' || cfg.shape === 'fullstack');
  return AGENT_ROLES.filter((a) => agents.includes(a) && (a !== 'designer' || cfg.shape === 'fullstack'));
}

export const taskId = (slice, agent, round) => `${slice.replace('/', '-')}-${agent}${round === undefined ? '' : `-r${round}`}`;

// The merged slices that have frozen tests, a red commit and a merged head this repository holds, in
// the order of their slice files: [{ slice, file, state, red, head, lane, tests, blocked }].
export function benchSlices(root, cfg) {
  if (!isRepo(root)) return [];
  const merged = listSlices(root, cfg).filter(({ state }) => MERGED.includes(state.state) && Array.isArray(state.frozenTests) && state.frozenTests.length > 0);
  const commits = resolveCommits(root, merged.flatMap(({ state }) => [state.redCommit, state.pr?.headSha, ...(state.verdicts ?? []).map((v) => v.headSha)]));
  const full = (sha) => (sha ? (commits.get(sha) ?? null) : null);
  const out = [];
  for (const { file, state } of merged) {
    const red = full(state.redCommit);
    const head = full(state.pr?.headSha);
    if (!red || !head) continue;
    const parsed = parseSliceFile(readText(file), file);
    const tests = frozenOf(state, parsed).map((e) => (typeof e === 'string' ? { file: e, name: null } : { file: e.file, name: e.name ?? null }));
    if (tests.length === 0) continue;
    // The verdicts with a blocker on a head this repository holds, each with that head in full.
    const blocked = (state.verdicts ?? []).filter((v) => v.blockers > 0 && full(v.headSha)).map((v) => ({ ...v, headSha: full(v.headSha) }));
    out.push({ slice: state.slice, file: posix(path.relative(root, file)), state, red, head, lane: parsed.lane === 'quick' ? 'quick' : 'code', tests, blocked });
  }
  return out;
}

// The tasks to suggest, in a fixed order: for each slice, its developer, reviewer, auditor and ops
// tasks (the ones the project has), a fixer task per verdict with a blocker, and in a fullstack
// project a designer task when the merged change has a screen.
export function suggestTasks(root, cfg) {
  const agents = projectAgents(root, cfg);
  const has = (a) => agents.includes(a);
  const tasks = [];
  const trees = new Map();
  const tree = (sha) => {
    if (!trees.has(sha)) trees.set(sha, treeAt(root, sha));
    return trees.get(sha);
  };

  for (const s of benchSlices(root, cfg)) {
    const reference = mergedChange(root, s.red, s.head);
    const base = (agent, round) => {
      const id = taskId(s.slice, agent, round);
      return { id, agent, slice: s.slice, lane: s.lane, sliceFile: s.file, at: s.red, head: s.head, tests: s.tests, reference, defect: null, seed: seedOf(id) };
    };
    const own = [];
    if (has('developer')) own.push(base('developer'));
    for (const agent of PLANTED) if (has(agent)) own.push({ ...base(agent), change: reference });
    if (has('fixer')) {
      for (const v of s.blocked) {
        const at = v.headSha;
        const file = path.join(root, ...String(v.path).split('/'));
        let text = null;
        if (fs.existsSync(file)) text = readText(file);
        else {
          try {
            text = gitRaw(root, ['show', `${s.head}:${v.path}`]);
          } catch {
            text = null;
          }
        }
        own.push({ ...base('fixer', v.round), at, verdict: { path: v.path, round: v.round, headSha: at, text } });
      }
    }
    if (has('designer') && Object.keys(reference).some(isScreen)) own.push({ ...base('designer'), change: reference });
    // `files`, the tree at the task's commit, is listed with git the first time it is read.
    for (const t of own) {
      Object.defineProperty(t, 'files', { enumerable: true, configurable: true, get: () => tree(t.at) });
      tasks.push(t);
    }
  }

  plantAll(tasks);
  return tasks;
}

// Plants the defects. Per agent, in task order: a change with no place for a defect gets none; of
// the changes that have one, a reviewer's or an auditor's last gets none when it has two or more,
// so their tasks count false alarms (D-123); every other gets the defect its seed chooses.
function plantAll(tasks) {
  for (const agent of [...PLANTED, 'designer']) {
    const own = tasks.filter((t) => t.agent === agent);
    const opts = agent === 'designer' ? { kinds: DESIGN_BREAKS, accept: isScreen } : {};
    const planted = own.map((t) => plantDefect(t.reference, t.seed, opts));
    const able = own.map((t, i) => i).filter((i) => planted[i] !== null);
    const keepNone = (NONE_KEPT.includes(agent) || agent === 'designer') && able.length >= 2 ? able[able.length - 1] : -1;
    own.forEach((t, i) => {
      if (planted[i] === null || i === keepNone) return;
      t.change = planted[i].change;
      t.defect = planted[i].defect;
    });
  }
}

// A task as `<docsRoot>/benchmark/tasks.json` holds it: what the runner reads with git, not the
// files themselves; the reference answer is named by its paths and the merged head.
export function taskRecord(task) {
  const out = {
    id: task.id,
    agent: task.agent,
    slice: task.slice,
    lane: task.lane,
    sliceFile: task.sliceFile,
    at: task.at ?? null,
    tests: task.tests,
    reference: { head: task.head ?? null, files: Object.keys(task.reference ?? {}) },
    defect: task.defect ?? null,
    seed: task.seed ?? null,
  };
  if (task.verdict) out.verdict = { path: task.verdict.path, round: task.verdict.round, headSha: task.verdict.headSha };
  if (task.pack) out.pack = task.pack;
  return out;
}
