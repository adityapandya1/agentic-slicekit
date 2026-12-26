import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { denyPatternError } from './hooks/paths.js';

export const CONFIG_VERSION = 2;
export const SHAPES = ['backend', 'fullstack', 'data'];
export const CONFIG_PATH = path.join('.slicekit', 'config.json');

const COMMAND_KEYS = ['test', 'lint', 'build', 'e2e'];
const REVIEW_MODES = ['required', 'optional'];
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
// A branch name the config accepts as defaultBranch or a protected branch.
export const isBranchName = (name) => BRANCH.test(name);

// Matched case-insensitively: compileDestructive adds the i flag, so `drop table` is caught too.
// No force-push entry: pre-bash's rule 3 refuses force pushes from the parsed command.
const DESTRUCTIVE = [
  '\\brm\\s+-rf\\s+(/|~|\\.\\.)',
  '\\bDROP\\s+(TABLE|DATABASE|SCHEMA)\\b',
  '\\bTRUNCATE\\s+TABLE\\b',
  'git\\s+reset\\s+--hard\\s+origin/',
];

export class ConfigError extends Error {
  constructor(errors) {
    super(errors.join('; '));
    this.name = 'ConfigError';
    this.errors = errors;
  }
}

// D-33: a config written by a newer kit is refused, never read as this kit's version.
export class ConfigNewerError extends ConfigError {
  constructor(version) {
    super([`config: configVersion ${version} is newer than this kit's ${CONFIG_VERSION}; upgrade slicekit`]);
    this.name = 'ConfigNewerError';
    this.version = version;
  }
}

const WORKSPACE_PATH = '.slicekit/workspace.json';

// REQ-5.6, D-60: one entry per configVersion, taking a config at that version to the next one. Each
// changes the config in place and returns one line per change.
export const MIGRATIONS = {
  // Version 2 removes repos, accepted and unread since D-47: the workspace file is the only list.
  1: (cfg) => {
    const held = Array.isArray(cfg.repos) ? cfg.repos : [];
    delete cfg.repos;
    const changes = ['removed repos, unread since D-47'];
    if (held.length > 0) {
      const names = held.map((r) => (typeof r === 'string' ? r : typeof r?.name === 'string' ? r.name : JSON.stringify(r)));
      changes.push(`repos held ${names.join(', ')}; list them in ${WORKSPACE_PATH}`);
    }
    return changes;
  },
};

// -> { cfg, from, changes }: a copy of `cfg` at CONFIG_VERSION, the version read, and one line per
// change (none when it was current). A configVersion that is not an integer of 1 or more is left as
// it is for validateConfig to name; one above CONFIG_VERSION throws ConfigNewerError.
export function migrateConfig(cfg) {
  const from = cfg !== null && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg.configVersion : undefined;
  if (!(Number.isInteger(from) && from >= 1)) return { cfg, from, changes: [] };
  if (from > CONFIG_VERSION) throw new ConfigNewerError(from);
  const copy = structuredClone(cfg);
  const changes = [];
  for (let v = from; v < CONFIG_VERSION; v += 1) {
    changes.push(...MIGRATIONS[v](copy));
    copy.configVersion = v + 1;
  }
  return { cfg: copy, from, changes };
}

// The kit's own filler list, before any team extends it.
export function seedBanned() {
  const file = fileURLToPath(new URL('../templates/style.json', import.meta.url));
  return JSON.parse(fs.readFileSync(file, 'utf8')).banned;
}

// init always passes cli (from --cli or the D-30 probe); the default serves callers that do not.
export function defaultConfig({ name, shape, docsRoot = 'docs', commands = {}, cli = 'slicekit', defaultBranch = 'main' }) {
  return {
    configVersion: CONFIG_VERSION,
    name,
    shape,
    docsRoot,
    defaultBranch,
    cli,
    protectedBranches: [defaultBranch],
    commands: { test: '', lint: '', build: '', e2e: '', ...commands },
    gitHost: { kind: 'github' },
    tracker: { kind: 'github-issues' },
    review: { independent: 'required' },
    freezeTests: true,
    style: { banned: seedBanned() },
    destructive: [...DESTRUCTIVE],
    ci: { matrix: false, observabilitySteps: [], botActors: [...DEFAULT_BOT_ACTORS], timeoutMinutes: DEFAULT_TIMEOUT_MINUTES },
  };
}

// D-37: pull requests these actors open skip ci-title and ci-body.
export const DEFAULT_BOT_ACTORS = Object.freeze(['dependabot[bot]', 'renovate[bot]']);
// The timeout of each generated gate, command and observability job, in minutes.
export const DEFAULT_TIMEOUT_MINUTES = 30;

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStringArray = (v) => Array.isArray(v) && v.every((s) => typeof s === 'string');

// One message per docsRoot; a hand-edited config must already be clean (the CLI normalises --docs).
function docsRootError(d) {
  if (d.includes('\\')) return 'docsRoot: use forward slashes';
  if (d.startsWith('/') || /^[A-Za-z]:/.test(d)) return 'docsRoot: must be relative';
  if (d.split('/').includes('..')) return 'docsRoot: no .. segment';
  if (d.endsWith('/')) return 'docsRoot: no trailing slash';
  if (/\s/.test(d)) return 'docsRoot must not contain spaces (git attribute patterns cannot hold them)';
  return null;
}

const STEP_KEYS = ['name', 'run', 'env'];
// A ${{ … }} inside a run: line is expanded by GitHub before the shell sees it, so a pull request title
// could become a command; values reach a command through env: instead (REQ-3.11).
export const GITHUB_EXPRESSION = /\$\{\{/;
// The line breaks YAML honours beyond CR and LF; the workflow cannot carry them in a command.
export const LINE_SEPARATOR = /[\u0085\u2028\u2029]/;

// Errors for text that lands in the generated workflow; expression false where ${{ … }} is the intended use (env).
export function workflowTextErrors(at, value, { expression = true } = {}) {
  if (typeof value !== 'string') return [];
  const errors = [];
  if (expression && GITHUB_EXPRESSION.test(value)) errors.push(`${at}: contains a GitHub expression; pass values through env:`);
  if (LINE_SEPARATOR.test(value)) errors.push(`${at}: contains a line separator YAML cannot carry`);
  return errors;
}
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';

// ci.shards (D-49, optional, absent is none): operating system to the number of parallel jobs the
// test command's job is split into on it. Exported so the workflow generator refuses the same values.
export function shardErrors(shards) {
  if (shards === undefined) return [];
  if (!isObject(shards)) return ['ci.shards: must map operating systems to shard counts'];
  return Object.entries(shards)
    .filter(([, n]) => !(Number.isInteger(n) && n >= 1))
    .map(([os]) => `ci.shards.${os}: must be a positive integer`);
}

// The systems the test job runs on with ci.matrix, and the runner of every job without ci.runsOn (D-67).
export const MATRIX_OS = ['ubuntu-latest', 'windows-latest', 'macos-latest'];
export const DEFAULT_RUNS_ON = 'ubuntu-latest';

// D-49, D-67: a ci.shards key names a system the test job runs on. With ci.matrix that is one of
// MATRIX_OS; without it the test job runs on the one runner ci.runsOn names, keyed by one of its
// labels. Exported so the workflow generator refuses the same keys validateConfig refuses.
export function shardRunnerErrors(ci) {
  const keys = isObject(ci?.shards) ? Object.keys(ci.shards) : [];
  if (keys.length === 0) return [];
  if (ci.matrix === true) {
    return keys.filter((k) => !MATRIX_OS.includes(k)).map((k) => `ci.shards.${k}: the test job runs only on ${MATRIX_OS.join(', ')}`);
  }
  const r = ci.runsOn;
  const labels = r === undefined ? [DEFAULT_RUNS_ON] : Array.isArray(r) ? r : [r];
  const errors = keys
    .filter((k) => !labels.includes(k))
    .map((k) => `ci.shards.${k}: the test job runs only on the runner labelled ${labels.join(', ')}`);
  if (errors.length === 0 && keys.length > 1) {
    errors.push(`ci.shards: ${keys.join(', ')} are labels of the one runner the test job runs on; name one of them`);
  }
  return errors;
}

// ci.matrix is optional (absent reads as false), ci.botActors and ci.timeoutMinutes too (absent
// reads as the default); each observability step renders as one CI job (REQ-3.11).
function ciErrors(ci) {
  if (!isObject(ci)) return ['ci: must be an object'];
  const errors = [];
  if (ci.matrix !== undefined && typeof ci.matrix !== 'boolean') errors.push('ci.matrix: must be a boolean');
  if (ci.botActors !== undefined && !(isStringArray(ci.botActors) && ci.botActors.every(nonEmpty))) {
    errors.push('ci.botActors: must be an array of non-empty strings');
  }
  const t = ci.timeoutMinutes;
  if (t !== undefined && !(Number.isInteger(t) && t >= 1 && t <= 360)) errors.push('ci.timeoutMinutes: must be an integer from 1 to 360');
  const beforeRunners = errors.length;
  errors.push(...shardErrors(ci.shards));
  // D-67: one runner label or the list of labels a self-hosted runner carries; absent is ubuntu-latest.
  const r = ci.runsOn;
  if (r !== undefined) {
    const labels = Array.isArray(r) ? r : [r];
    if (labels.length === 0 || !labels.every(nonEmpty)) errors.push('ci.runsOn: must be a runner label or a non-empty list of runner labels');
    else {
      labels.forEach((l) => errors.push(...workflowTextErrors('ci.runsOn', l)));
      // A line break inside a label ends the runs-on: value and breaks the workflow's YAML.
      if (labels.some((l) => /[\r\n]/.test(l))) errors.push('ci.runsOn: a runner label cannot contain a line break');
    }
  }
  // Keys are matched to the runner only once the counts and ci.runsOn are well formed.
  if (errors.length === beforeRunners) errors.push(...shardRunnerErrors(ci));
  // D-85: the JDK a Java repository's command jobs set up; absent is 25.
  const j = ci.java;
  if (j !== undefined && !((Number.isInteger(j) && j >= 1) || (typeof j === 'string' && /^\d+(?:\.\d+)*$/.test(j)))) {
    errors.push('ci.java: must be a JDK version, such as 25 or "21"');
  }
  if (!Array.isArray(ci.observabilitySteps)) return [...errors, 'ci.observabilitySteps: must be an array'];
  ci.observabilitySteps.forEach((step, i) => {
    const at = `ci.observabilitySteps[${i}]`;
    if (!isObject(step)) return errors.push(`${at}: must be an object`);
    for (const key of ['name', 'run']) if (!nonEmpty(step[key])) errors.push(`${at}.${key}: must be a non-empty string`);
    errors.push(...workflowTextErrors(`${at}.name`, step.name, { expression: false }));
    errors.push(...workflowTextErrors(`${at}.run`, step.run));
    if (step.env !== undefined) {
      const ok = isObject(step.env) && Object.entries(step.env).every(([k, v]) => ENV_NAME.test(k) && typeof v === 'string');
      if (!ok) errors.push(`${at}.env: must map names to strings`);
      else if (Object.values(step.env).some((v) => LINE_SEPARATOR.test(v))) errors.push(`${at}.env: contains a line separator YAML cannot carry`);
    }
    for (const key of Object.keys(step)) {
      if (!STEP_KEYS.includes(key)) errors.push(`${at}.${key}: unknown key; use ${STEP_KEYS.join(', ')}`);
    }
  });
  return errors;
}

export function validateConfig(cfg) {
  if (!isObject(cfg)) return ['config: must be an object'];
  const errors = [];
  if (cfg.configVersion !== CONFIG_VERSION) errors.push(`configVersion: must be ${CONFIG_VERSION}`);
  for (const key of ['name', 'docsRoot', 'defaultBranch', 'cli']) {
    if (typeof cfg[key] !== 'string' || cfg[key] === '') errors.push(`${key}: must be a non-empty string`);
  }
  errors.push(...workflowTextErrors('cli', cfg.cli));
  if (typeof cfg.docsRoot === 'string' && cfg.docsRoot !== '') {
    const error = docsRootError(cfg.docsRoot);
    if (error) errors.push(error);
  }
  if (typeof cfg.defaultBranch === 'string' && cfg.defaultBranch !== '' && !BRANCH.test(cfg.defaultBranch)) {
    errors.push('defaultBranch: must be a branch name');
  }
  if (!SHAPES.includes(cfg.shape)) errors.push(`shape: must be one of ${SHAPES.join(', ')}`);
  if (!isStringArray(cfg.protectedBranches)) {
    errors.push('protectedBranches: must be an array of strings');
  } else {
    cfg.protectedBranches.forEach((b, i) => {
      if (!BRANCH.test(b)) errors.push(`protectedBranches[${i}]: must be a branch name`);
    });
  }
  if (!isObject(cfg.commands)) {
    errors.push('commands: must be an object');
  } else {
    for (const key of COMMAND_KEYS) {
      if (typeof cfg.commands[key] !== 'string') errors.push(`commands.${key}: must be a string`);
      errors.push(...workflowTextErrors(`commands.${key}`, cfg.commands[key]));
    }
    for (const key of Object.keys(cfg.commands)) {
      if (!COMMAND_KEYS.includes(key)) errors.push(`commands.${key}: unknown command; use ${COMMAND_KEYS.join(', ')}`);
    }
  }
  if (cfg.configVersion === CONFIG_VERSION && Object.hasOwn(cfg, 'repos')) {
    errors.push(`repos: removed in configVersion 2; list repositories in ${WORKSPACE_PATH}`);
  }
  for (const key of ['gitHost', 'tracker']) {
    if (!isObject(cfg[key]) || typeof cfg[key].kind !== 'string') errors.push(`${key}.kind: must be a string`);
  }
  if (!isObject(cfg.review) || !REVIEW_MODES.includes(cfg.review.independent)) {
    errors.push(`review.independent: must be ${REVIEW_MODES.join(' or ')}`);
  }
  if (typeof cfg.freezeTests !== 'boolean') errors.push('freezeTests: must be a boolean');
  if (!isObject(cfg.style) || !isStringArray(cfg.style.banned)) errors.push('style.banned: must be an array of strings');
  if (!isStringArray(cfg.destructive)) {
    errors.push('destructive: must be an array of strings');
  } else {
    cfg.destructive.forEach((src, i) => {
      try {
        new RegExp(src, 'i');
      } catch {
        errors.push(`destructive[${i}]: must be a valid regular expression`);
      }
    });
  }
  errors.push(...ciErrors(cfg.ci));
  errors.push(...testFilesErrors(cfg.testFiles));
  errors.push(...agentsErrors(cfg.agents));
  errors.push(...releaseErrors(cfg.release));
  errors.push(...modelsErrors(cfg.models));
  errors.push(...benchErrors(cfg.bench));
  return errors;
}

// REQ-6.7, D-115, D-130: models is optional, a map from a role to the model ID it runs on. The agent
// roles are written into the model: field of .claude/agents/<role>.md, the main-session roles into
// the front matter of .claude/commands/slicekit-<role>.md.
export const AGENT_ROLES = ['auditor', 'designer', 'developer', 'fixer', 'ops', 'reviewer'];
export const COMMAND_ROLES = ['brief', 'intake', 'specify', 'plan', 'next'];
export const MODEL_ROLES = [...AGENT_ROLES, ...COMMAND_ROLES];

function modelsErrors(models) {
  if (models === undefined) return [];
  if (!isObject(models)) return ['models: must be an object from a role to a model ID'];
  const errors = [];
  for (const [role, model] of Object.entries(models)) {
    if (!MODEL_ROLES.includes(role)) errors.push(`models.${role}: unknown role; use ${MODEL_ROLES.join(', ')}`);
    // The value is written as is into a front matter line, so it holds no space or line break.
    else if (typeof model !== 'string' || model === '' || /\s/.test(model)) errors.push(`models.${role}: must be a non-empty string with no spaces`);
  }
  return errors;
}

// REQ-6.3, REQ-6.5, D-124, D-125: bench is optional. bench.cap is the spending cap of a benchmark
// run in US dollars (with none, slicekit bench run is refused); bench.trials is how many times each
// task runs with each model (absent reads as 3); bench.timeout is the minutes a trial or model-check
// run may take before it is killed (absent reads as 30; review r1, H-2).
// P9/S-69 (REQ-6.8, D-112): bench.schedule is the cron of the opt-in scheduled new-model check, five
// fields of digits and * , / -; with it set, slicekit workflow --write also writes
// .github/workflows/slicekit-bench.yml. A scheduled check spends, so it needs bench.cap.
const BENCH_KEYS = ['cap', 'trials', 'timeout', 'schedule'];
export const CRON = /^[0-9*,/-]+( [0-9*,/-]+){4}$/;
function benchErrors(bench) {
  if (bench === undefined) return [];
  if (!isObject(bench)) return ['bench: must be an object'];
  const errors = [];
  if (bench.cap !== undefined && !(typeof bench.cap === 'number' && Number.isFinite(bench.cap) && bench.cap > 0)) {
    errors.push('bench.cap: must be a number of US dollars above 0');
  }
  if (bench.trials !== undefined && !(Number.isInteger(bench.trials) && bench.trials >= 1 && bench.trials <= 100)) {
    errors.push('bench.trials: must be a whole number from 1 to 100');
  }
  if (bench.timeout !== undefined && !(Number.isInteger(bench.timeout) && bench.timeout >= 1 && bench.timeout <= 240)) {
    errors.push('bench.timeout: must be a whole number of minutes from 1 to 240');
  }
  if (bench.schedule !== undefined) {
    if (typeof bench.schedule !== 'string' || !CRON.test(bench.schedule)) {
      errors.push("bench.schedule: must be a cron of five fields of digits and * , / - separated by single spaces, such as '0 6 * * 1'");
    } else if (bench.cap === undefined) errors.push('bench.schedule: needs bench.cap, since the scheduled check spends');
  }
  for (const key of Object.keys(bench)) if (!BENCH_KEYS.includes(key)) errors.push(`bench.${key}: unknown key; use ${BENCH_KEYS.join(', ')}`);
  return errors;
}

// REQ-5.5, D-90: release is optional, an object whose one key is auto. release.auto (absent reads as
// false) turns on the version the sync pull request sets after a slice merge; the release step
// itself refuses one that is not a boolean (releaseAutoError), so every other command still loads
// the config.
function releaseErrors(release) {
  if (release === undefined) return [];
  if (!isObject(release)) return ['release: must be an object'];
  return Object.keys(release).filter((key) => key !== 'auto').map((key) => `release.${key}: unknown key; use auto`);
}

// The release step's check of release.auto: null when it is absent or a boolean.
export function releaseAutoError(cfg) {
  const auto = cfg?.release?.auto;
  return auto === undefined || typeof auto === 'boolean' ? null : 'release.auto: must be a boolean';
}

// REQ-3.13, D-72: agents is optional; agents.denyPaths holds glob patterns over repository-relative
// POSIX paths that agents may not read or change, and reads as the empty list when absent.
function agentsErrors(agents) {
  if (agents === undefined) return [];
  if (!isObject(agents)) return ['agents: must be an object'];
  const list = agents.denyPaths;
  if (list === undefined) return [];
  if (!(isStringArray(list) && list.every((s) => s !== ''))) return ['agents.denyPaths: must be an array of non-empty strings'];
  // Each pattern is compiled with the code the guards match with (issue #120).
  const errors = [];
  list.forEach((pattern, i) => {
    const why = denyPatternError(pattern);
    if (why !== null) errors.push(`agents.denyPaths[${i}]: ${why}`);
  });
  return errors;
}

// D-46: testFiles is optional; when present, regular expressions over the repository-relative POSIX
// path that name the test files (absent reads as the graph's DEFAULT_TEST_FILES).
function testFilesErrors(list) {
  if (list === undefined) return [];
  if (!isStringArray(list)) return ['testFiles: must be an array of strings'];
  const errors = [];
  list.forEach((src, i) => {
    try {
      new RegExp(src);
    } catch (e) {
      errors.push(`testFiles[${i}]: ${e.message}`);
    }
  });
  return errors;
}

export function compileDestructive(cfg) {
  return cfg.destructive.map((src) => new RegExp(src, 'i'));
}

// An older config is read migrated (D-60); the file is never written here, so a hook that loads the
// config leaves the tracked file as it is.
export function loadConfig(root) {
  const file = path.join(root, CONFIG_PATH);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new ConfigError([`config: cannot read ${CONFIG_PATH}`]);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ConfigError([`config: ${CONFIG_PATH} is not valid JSON`]);
  }
  const { cfg } = migrateConfig(raw);
  const errors = validateConfig(cfg);
  if (errors.length > 0) throw new ConfigError(errors);
  return cfg;
}

// REQ-5.6, D-60: the config file of `root` moved to CONFIG_VERSION when it is older, written through
// a temporary name and a rename. -> { from, to, changes }, or null when there is no config file, it
// is not JSON, or it is current. A newer configVersion throws ConfigNewerError and writes nothing.
// With `write` false the same answer is given and the file is left as it is (D-93: main() asks so
// on a slice branch or a slice's review branch, and for `slicekit branch`).
export function migrateConfigFile(root, { write = true } = {}) {
  const file = path.join(root, CONFIG_PATH);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    return null;
  }
  const { cfg, from, changes } = migrateConfig(raw);
  if (cfg === raw || from === CONFIG_VERSION) return null;
  if (!write) return { from, to: CONFIG_VERSION, changes };
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(cfg, null, 2)}
`);
    fs.renameSync(temporary, file);
  } catch (e) {
    fs.rmSync(temporary, { force: true });
    throw e;
  }
  return { from, to: CONFIG_VERSION, changes };
}

// The machine's own settings (D-43): `.slicekit/local.json`, untracked, in the session root (the
// main checkout). Only `testCommand` is read, by the build steps that run the test command on this
// machine (`build red`, `build commit --require-green`, `build pr`), and by the `commands` rule
// outside CI, which looks up the command this machine runs. The committed commands.test is left as
// it is: CI's workflow and `check --ci` judge and run it.
export const LOCAL_PATH = '.slicekit/local.json';

// The main checkout of the repository `dir` is in (a slice worktree's session root), or `dir` when
// it is no repository or the repository has no main checkout.
export function mainCheckout(dir) {
  let common;
  try {
    common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return dir;
  }
  return path.basename(common) === '.git' ? path.dirname(common) : dir;
}

// -> the local test command, or null when the file is absent or sets none; a file that does not
// parse, or a testCommand that is not a non-empty string, is a ConfigError.
export function localTestCommand(root, env = process.env) {
  // Under CI the file is never read: CI runs the committed command.
  if (typeof env.CI === 'string' && env.CI !== '') return null;
  const file = path.join(root, ...LOCAL_PATH.split('/'));
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new ConfigError([`config: cannot read ${LOCAL_PATH}: ${e.code ?? e.message}`]);
  }
  let local;
  try {
    local = JSON.parse(text);
  } catch {
    throw new ConfigError([`config: ${LOCAL_PATH} is not valid JSON`]);
  }
  if (local === null || typeof local !== 'object' || Array.isArray(local)) throw new ConfigError([`config: ${LOCAL_PATH} must be a JSON object`]);
  if (local.testCommand === undefined) return null;
  if (typeof local.testCommand !== 'string' || local.testCommand.trim() === '') {
    throw new ConfigError([`config: ${LOCAL_PATH} testCommand must be a non-empty string`]);
  }
  return local.testCommand;
}

// The test command the build steps run here: the local one when set, else commands.test.
// -> { command, local } where `local` is true for the local file's command.
export function buildTestCommand(root, cfg, env = process.env) {
  const local = localTestCommand(mainCheckout(root), env);
  if (local !== null) return { command: local, local: true };
  return { command: cfg.commands?.test ?? '', local: false };
}

export const localNote = (command) => `ran the test command from ${LOCAL_PATH}: ${command}`;
