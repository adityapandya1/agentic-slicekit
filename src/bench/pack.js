// P9/S-65 (REQ-6.2, D-110, D-116): the built-in task pack a project with no merged slice gets, under
// templates/bench/pack/, made from examples/backend. pack.json lists its slices; for each, the
// folder <dir>/before holds the slice file, the files before its code and its tests, and
// <dir>/reference the hidden reference answer. The tasks are built as the project's are: a
// developer task per slice, and reviewer, auditor and ops tasks with a defect planted or none.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLANTED, taskId } from './tasks.js';
import { plantDefect, seedOf } from './plant.js';

export const PACK_DIR = fileURLToPath(new URL('../../templates/bench/pack/', import.meta.url));
export const PACK_PATH = 'templates/bench/pack/';

// Every file under dir, as { <path with />: <text> }.
function readTree(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(dir, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

export function readPack(dir = PACK_DIR) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'pack.json'), 'utf8'));
}

// The pack's tasks for the given agents (the project's): the fixer and designer have none, since
// the pack holds no past verdict and no screen.
export function packTasks(agents, dir = PACK_DIR) {
  const pack = readPack(dir);
  const tasks = [];
  for (const s of pack.slices) {
    const files = readTree(path.join(dir, s.dir, 'before'));
    const reference = readTree(path.join(dir, s.dir, 'reference'));
    const base = (agent) => {
      const id = taskId(s.slice, agent);
      return { id, agent, slice: s.slice, lane: s.lane, sliceFile: s.sliceFile, at: null, files, tests: s.tests, reference, defect: null, seed: seedOf(id), pack: `${PACK_PATH}${s.dir}` };
    };
    if (agents.includes('developer')) tasks.push(base('developer'));
    for (const agent of PLANTED) {
      if (!agents.includes(agent)) continue;
      const task = { ...base(agent), change: reference };
      // The auditor's pack task keeps none planted, to count false alarms (D-123).
      const planted = agent === 'auditor' ? null : plantDefect(reference, task.seed);
      if (planted) Object.assign(task, { change: planted.change, defect: planted.defect });
      tasks.push(task);
    }
  }
  return { source: pack.source, tasks };
}
