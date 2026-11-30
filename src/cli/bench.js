// `slicekit bench pick [--confirm]` (REQ-6.2, D-116): prints the benchmark tasks suggested from the
// merged slices that have frozen tests, one per line as `<task id> <agent> <slice> <lane>`, or the
// built-in pack when the project has no such slice. It writes nothing; with --confirm, a person has
// read the list, and it is written to <docsRoot>/benchmark/tasks.json, which the runner reads.
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig } from '../config.js';
import { writeText } from '../fs.js';
import { packTasks, PACK_PATH } from '../bench/pack.js';
import { projectAgents, suggestTasks, taskRecord } from '../bench/tasks.js';

const USAGE = 'bench pick [--confirm]';

async function run(args, io) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({ args, options: { confirm: { type: 'boolean' } }, allowPositionals: true }));
  } catch (e) {
    io.stderr(`slicekit: ${e.message}\nusage: slicekit ${USAGE}\n`);
    return 2;
  }
  if (positionals.length !== 1 || positionals[0] !== 'pick') {
    io.stderr(`usage: slicekit ${USAGE}\n`);
    return 2;
  }
  const root = io.cwd;
  let cfg;
  try {
    cfg = loadConfig(root);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    io.stderr(`slicekit: ${e.message}\n`);
    return 2;
  }

  let tasks = suggestTasks(root, cfg);
  let from;
  if (tasks.length === 0) {
    const pack = packTasks(projectAgents(root, cfg));
    tasks = pack.tasks;
    from = `the built-in pack (${PACK_PATH}, made from ${pack.source}): the project has no merged slice with frozen tests`;
  } else {
    from = `${new Set(tasks.map((t) => t.slice)).size} merged slices with frozen tests`;
  }

  for (const t of tasks) io.stdout(`${t.id} ${t.agent} ${t.slice} ${t.lane}\n`);
  const target = `${cfg.docsRoot}/benchmark/tasks.json`;
  io.stdout(`${tasks.length} tasks from ${from}\n`);
  if (!values.confirm) {
    io.stdout(`nothing written; once a person has read the list, slicekit bench pick --confirm writes it to ${target}\n`);
    return 0;
  }
  const record = { source: from.startsWith('the built-in pack') ? PACK_PATH : 'project', tasks: tasks.map(taskRecord) };
  writeText(path.join(root, ...target.split('/')), `${JSON.stringify(record, null, 2)}\n`);
  io.stdout(`wrote ${target}\n`);
  return 0;
}

export const benchCommand = { run, usage: USAGE, subcommands: ['pick'] };
