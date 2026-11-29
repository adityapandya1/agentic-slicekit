// `slicekit models apply` (REQ-6.7, D-109, D-115, D-130): renders the agent files and the main-session
// command files from the models map in .slicekit/config.json, and prints one line per file whose
// model: changed, as `<file> <old> -> <new>`, or `no change`. It writes no other file: a file whose
// fresh render differs in more than its model: line (a kit upgrade slicekit update has not applied
// yet), one edited since slicekit wrote it, or one that is missing, is left as it is and named, and
// so is a mapped role whose file the project's shape does not render; either exits 1.
// The change reaches the default branch in a pull request, as any other change does (D-109).
import path from 'node:path';
import { parseArgs } from 'node:util';
import { AGENT_ROLES, ConfigError, loadConfig } from '../config.js';
import { writeText } from '../fs.js';
import { RENDERED, installedVersion, kitVersion } from '../render/index.js';
import { modelFor } from '../render/entry.js';
import { entriesForShape } from '../render/manifest.js';
import { readSettings } from '../render/settings.js';
import { planUpdate } from '../render/update.js';

const USAGE = 'models apply';

// The value of model: in a file's front matter, or null when the file or the line is absent.
export function frontMatterModel(text) {
  if (text === null) return null;
  const lines = text.split('\n');
  if (lines[0] !== '---') return null;
  const end = lines.indexOf('---', 1);
  const line = lines.slice(1, end < 0 ? 1 : end).find((l) => /^model:/.test(l));
  return line === undefined ? null : line.slice('model:'.length).trim();
}

const withoutModel = (text) => text.replace(/^model:.*\n/m, '');

async function run(args, io) {
  let positionals;
  try {
    ({ positionals } = parseArgs({ args, options: {}, allowPositionals: true }));
  } catch (e) {
    io.stderr(`slicekit: ${e.message}\nusage: slicekit ${USAGE}\n`);
    return 2;
  }
  if (positionals.length !== 1 || positionals[0] !== 'apply') {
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
  // Rendered at the version whose reference copies the project holds, so the managed marker and
  // every other reference copy stay as slicekit update left them.
  const version = installedVersion(path.join(root, RENDERED), readSettings(root)) ?? kitVersion();
  const entries = entriesForShape(cfg.shape).filter((e) => modelFor(cfg, e.dest) !== null);
  const plan = planUpdate(root, cfg, { version, entries, settings: false });

  const changed = [];
  const left = [];
  // A role the map names whose file the project's shape does not render (designer in a backend
  // project) carries its model in no file; it is named so the exit is not 0.
  const rendered = new Set(entries.map((e) => e.dest));
  for (const role of Object.keys(cfg.models ?? {})) {
    const dest = AGENT_ROLES.includes(role) ? `.claude/agents/${role}.md` : `.claude/commands/slicekit-${role}.md`;
    if (!rendered.has(dest)) left.push(`models.${role}: the ${cfg.shape} shape renders no ${dest}; the model is written nowhere`);
  }
  for (const item of plan) {
    if (item.status === 'same') continue;
    if (item.status !== 'changed') {
      left.push(`${item.dest} is ${item.status === 'missing' ? 'missing' : item.status === 'drifted' ? 'edited since slicekit wrote it' : 'not managed by slicekit'}; left as it is (slicekit update writes it)`);
      continue;
    }
    if (withoutModel(item.next) !== withoutModel(item.current)) {
      left.push(`${item.dest} differs from the kit's templates in more than its model: line; left as it is (run slicekit update first)`);
      continue;
    }
    changed.push(item);
  }
  for (const item of changed) {
    writeText(path.join(root, item.dest), item.next);
    writeText(path.join(root, RENDERED, version, item.dest), item.refText);
    io.stdout(`${item.dest} ${frontMatterModel(item.current) ?? 'none'} -> ${frontMatterModel(item.next) ?? 'none'}\n`);
  }
  if (changed.length === 0) io.stdout('no change\n');
  for (const line of left) io.stderr(`slicekit: ${line}\n`);
  return left.length > 0 ? 1 : 0;
}

export const modelsCommand = { run, usage: USAGE, subcommands: ['apply'] };
