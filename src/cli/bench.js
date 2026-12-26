// `slicekit bench pick [--confirm]` (REQ-6.2, D-116): prints the benchmark tasks suggested from the
// merged slices that have frozen tests, one per line as `<task id> <agent> <slice> <lane>`, or the
// built-in pack when the project has no such slice. It writes nothing; with --confirm, a person has
// read the list, and it is written to <docsRoot>/benchmark/tasks.json, which the runner reads.
//
// `slicekit bench run --models <id,…> [--yes]` (REQ-6.3, REQ-6.5, D-112, D-114, D-125): runs each
// confirmed task with each model, bench.trials times. Refused with no bench.cap; prints the estimate
// and the cap and starts nothing without --yes; refuses a model Claude Code cannot run before any
// trial; stops at the cap, listing the trials not run in the run file. Each trial is scored
// (src/bench/score.js, REQ-6.4) and its score written into its record in the run file. Once the run
// file is written, the run regenerates <docsRoot>/benchmark/report.md (REQ-6.6).
//
// `slicekit bench report` (REQ-6.6, REQ-6.1, D-118, D-126): writes <docsRoot>/benchmark/report.md
// from every run file under <docsRoot>/benchmark/runs/ and from nothing else (src/bench/report.js).
// It sets no model.
//
// `slicekit bench check [--model <id>] [--yes]` (REQ-6.8, REQ-6.9, C-7, D-112, D-117, D-120, D-121):
// lists the models from Anthropic's models API (src/bench/models-api.js) and prints each one with no
// row in the report; `--model <id>` names one by hand instead, and needs no key. Each new model runs
// with each agent's current model from the `models` map through the same runner, estimate and cap
// as `bench run`, which regenerates the report. A failed API call stops the check before any trial.
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig } from '../config.js';
import { writeText } from '../fs.js';
import { packTasks, PACK_PATH } from '../bench/pack.js';
import { projectAgents, suggestTasks, taskRecord } from '../bench/tasks.js';
import { capOf, estimate, NO_CAP, timeoutOf, trialsOf, usd } from '../bench/cap.js';
import { claudeVersion, MODEL_ID, probeModel, runTrial, shellUnsafe, trialPermissionArgs } from '../bench/claude.js';
import { ScoreError, scoreTrial, unscored } from '../bench/score.js';
import { BenchError, makeTrialFolder, removeFolders, planTrials, readConfirmed, runFileName, taskEntries, taskFiles, trialPrompt, writeRunFile } from '../bench/run.js';
import { readRuns, reportPath, writeReport } from '../bench/report.js';
import { ModelsApiError, listModels } from '../bench/models-api.js';
import { checkModels, currentModels, newModels, reportedModels } from '../bench/check.js';

const USAGE = 'bench pick [--confirm] | bench run --models <id,…> [--yes] | bench report | bench check [--model <id>] [--yes]';

async function run(args, io) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args,
      options: { confirm: { type: 'boolean' }, models: { type: 'string' }, model: { type: 'string' }, yes: { type: 'boolean' } },
      allowPositionals: true,
    }));
  } catch (e) {
    io.stderr(`slicekit: ${e.message}\nusage: slicekit ${USAGE}\n`);
    return 2;
  }
  const sub = positionals.length === 1 ? positionals[0] : null;
  const wrong =
    (sub !== 'check' && values.model !== undefined) ||
    (sub === 'pick' && (values.models !== undefined || values.yes)) ||
    (sub === 'run' && values.confirm) ||
    (sub === 'report' && (values.confirm || values.yes || values.models !== undefined)) ||
    (sub === 'check' && (values.confirm || values.models !== undefined)) ||
    !['pick', 'run', 'report', 'check'].includes(sub);
  if (wrong) {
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
  if (sub === 'report') return report(root, cfg, io);
  if (sub === 'check') return benchCheck(root, cfg, values, io);
  return sub === 'pick' ? pick(root, cfg, values, io) : benchRun(root, cfg, values, io);
}

function report(root, cfg, io) {
  const runs = readRuns(root, cfg);
  if (runs.files.length + runs.unread.length === 0) {
    io.stderr(`slicekit: no run file under ${cfg.docsRoot}/benchmark/runs/ to report on: run slicekit bench run first; nothing written\n`);
    return 1;
  }
  const r = writeReport(root, cfg);
  io.stdout(`${r.path}\n`);
  printReport(r, io);
  return 0;
}

// The run files the report read, one line per agent with its suggestion, and who sets the models.
function printReport(r, io) {
  const unread = r.unread.length > 0 ? `; not read: ${r.unread.map((u) => u.name).join(', ')}` : '';
  io.stdout(`wrote ${r.path} from ${r.files} run files${unread}\n`);
  for (const s of r.suggestions) io.stdout(`${s.agent}: ${s.model === null ? 'no suggested model, too few tasks to tell' : `suggested ${s.model}`}\n`);
  io.stdout('a suggestion sets no model: a person sets the models with slicekit models apply in a pull request\n');
}

function pick(root, cfg, values, io) {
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

async function benchRun(root, cfg, values, io) {
  const given = (values.models ?? '').split(',').map((m) => m.trim()).filter(Boolean);
  if (given.length === 0) {
    io.stderr(`slicekit: --models is required: the model IDs or aliases to run, separated by commas\nusage: slicekit ${USAGE}\n`);
    return 2;
  }
  const bad = given.filter((m) => !MODEL_ID.test(m));
  if (bad.length > 0) {
    io.stderr(`slicekit: not a model ID: ${bad.join(', ')}\n`);
    return 2;
  }
  return runModels(root, cfg, given, values, io);
}

// P9/S-69: the new models, from the models API or --model, against each agent's current model.
async function benchCheck(root, cfg, values, io) {
  const env = process.env;
  if (values.model !== undefined && !MODEL_ID.test(values.model)) {
    io.stderr(`slicekit: not a model ID: ${values.model}\n`);
    return 2;
  }
  if (capOf(cfg) === null) {
    io.stderr(`slicekit: ${NO_CAP}\n`);
    return 1;
  }
  let tasks;
  try {
    tasks = readConfirmed(root, cfg);
  } catch (e) {
    if (!(e instanceof BenchError)) throw e;
    io.stderr(`slicekit: ${e.message}\n`);
    return 1;
  }
  let fresh;
  if (values.model !== undefined) {
    fresh = [values.model];
    io.stdout(`model named by hand: ${values.model}\n`);
  } else {
    let listed;
    try {
      listed = await listModels(env);
    } catch (e) {
      if (!(e instanceof ModelsApiError)) throw e;
      io.stderr(`slicekit: ${e.message}; no trial started\n`);
      return 1;
    }
    fresh = newModels(listed, reportedModels(root, cfg));
    io.stdout(`${listed.length} models listed by the models API\n`);
    if (fresh.length === 0) {
      io.stdout(`no new model: every listed model has a row in ${reportPath(cfg)}; no trial started\n`);
      return 0;
    }
    for (const m of fresh) io.stdout(`new model: ${m}\n`);
  }
  const current = currentModels(cfg, tasks);
  const given = checkModels(fresh, current);
  io.stdout(`current models: ${current.length > 0 ? current.join(', ') : 'none set in the models map'}\n`);
  // Review r1, H-1: the listed and the current models are checked as `bench run` checks --models,
  // since the probe and the trials start claude through cmd.exe on Windows.
  const bad = given.filter((m) => !MODEL_ID.test(m));
  if (bad.length > 0) {
    io.stderr(`slicekit: not a model ID: ${bad.join(', ')}; no trial started\n`);
    return 2;
  }
  return runModels(root, cfg, given, values, io);
}

// The runner `bench run` and `bench check` share: the estimate, the cap, the model checks, the
// trials, the run file and the report.
async function runModels(root, cfg, given, values, io) {
  const env = process.env;
  const key = Object.entries(env).find(([k]) => k.toUpperCase() === 'ANTHROPIC_API_KEY')?.[1];
  const secrets = key ? [key] : [];
  const cap = capOf(cfg);
  if (cap === null) {
    io.stderr(`slicekit: ${NO_CAP}\n`);
    return 1;
  }
  let tasks;
  try {
    tasks = readConfirmed(root, cfg);
  } catch (e) {
    if (!(e instanceof BenchError)) throw e;
    io.stderr(`slicekit: ${e.message}\n`);
    return 1;
  }
  const n = trialsOf(cfg);
  const planned = planTrials(tasks, given, n);
  const est = estimate(root, cfg, planned);
  io.stdout(`${planned.length} trials: ${tasks.length} tasks x ${given.length} models x ${n}\n`);
  if (est.total === null) io.stdout(`estimate: none; no earlier run file has a trial of ${est.missing.join(', ')}\n`);
  else {
    const part = est.missing.length > 0 ? `; none for ${est.missing.join(', ')}, which no earlier run has` : '';
    io.stdout(`estimate: ${usd(est.total)}, from ${est.from} earlier trials of the same agents${part}\n`);
  }
  io.stdout(`cap: ${usd(cap)} (bench.cap)\n`);
  if (!values.yes) {
    io.stdout('no trial started; once you have read the estimate, run it again with --yes to go on\n');
    return 0;
  }

  // Review r1, H-1: each agent's permission mode and tools. On Windows the .cmd runs through cmd.exe,
  // which would change a test command holding a double quote or a percent sign.
  const permissions = new Map(tasks.map((t) => [t.agent, trialPermissionArgs(t.agent, cfg.commands?.test, cfg.cli)]));
  const unsafe = shellUnsafe([...permissions.values()].flat(), env);
  if (unsafe !== null) {
    io.stderr(`slicekit: the trial tool rule ${unsafe} cannot be passed through cmd.exe: commands.test or cli holds a double quote or a percent sign\n`);
    return 1;
  }
  // Review r1, H-2: every run is killed past bench.timeout minutes.
  const minutes = timeoutOf(cfg);
  const timeoutMs = minutes * 60 * 1000;

  const version = await claudeVersion(env, { timeoutMs });
  if (version === null) {
    io.stderr('slicekit: Claude Code did not answer claude --version; install it and log in, or set SLICEKIT_CLAUDE to the program to run\n');
    return 1;
  }
  let spent = 0;
  const probes = [];
  const resolved = new Map();
  const refused = [];
  // P9/S-69 (issue #246): a model check killed at bench.timeout printed no cost. Its costUsd is
  // null, it adds nothing to the spend, and no check or trial starts after it.
  let probeTimedOut = null;
  for (const m of given) {
    const p = await probeModel(m, env, { timeoutMs });
    if (p.costUsd !== null) spent += p.costUsd;
    probes.push({ given: m, model: p.model, costUsd: p.costUsd, ok: p.ok, ...(p.timedOut ? { timedOut: true } : {}) });
    if (p.timedOut) {
      probeTimedOut = m;
      break;
    }
    if (p.ok) resolved.set(m, p.model);
    else refused.push({ model: m, error: p.error });
  }
  const startedAt = new Date().toISOString();
  if (probeTimedOut !== null) {
    const file = writeRunFile(root, cfg, {
      claudeVersion: version,
      startedAt,
      cap,
      trialsPerModel: n,
      timeoutMinutes: minutes,
      models: given.map((g) => ({ given: g, model: resolved.get(g) ?? null })),
      tasks: taskEntries(tasks),
      probes,
      spentUsd: Math.round(spent * 1e6) / 1e6,
      trials: [],
      notRun: [],
    }, { secrets });
    io.stderr(`slicekit: the model check of ${probeTimedOut} timed out after ${minutes} minutes and its cost is unknown; no trial started (the other check runs spent ${usd(spent)}); wrote ${file}\n`);
    return 1;
  }
  if (refused.length > 0) {
    for (const r of refused) io.stderr(`slicekit: Claude Code cannot run the model ${r.model}: ${r.error}\n`);
    io.stderr(`slicekit: refused ${refused.map((r) => r.model).join(', ')}; no trial started (the check runs spent ${usd(spent)})\n`);
    return 1;
  }

  const trials = [];
  const notRun = [];
  const folders = [];
  const name = runFileName(root, cfg, startedAt);
  const record = () => ({
    claudeVersion: version,
    startedAt,
    cap,
    trialsPerModel: n,
    timeoutMinutes: minutes,
    models: given.map((g) => ({ given: g, model: resolved.get(g) })),
    tasks: taskEntries(tasks),
    probes,
    spentUsd: Math.round(spent * 1e6) / 1e6,
    trials,
    notRun,
  });
  let file;
  // Review r3, H-3: a trial killed at bench.timeout prints no JSON, so what it spent is unknown. The
  // run starts no trial after it, and records its cost as null rather than 0.
  let timedOut = null;
  try {
    for (const p of planned) {
      const model = resolved.get(p.model);
      if (timedOut !== null || spent >= cap) {
        notRun.push({ task: p.task.id, agent: p.agent, model, trial: p.trial });
        continue;
      }
      const folder = makeTrialFolder(taskFiles(root, p.task));
      folders.push(folder);
      const r = await runTrial({ model, cwd: folder, prompt: trialPrompt(root, cfg, p.task), env, permissions: permissions.get(p.agent), timeoutMs });
      if (r.timedOut) {
        r.costUsd = null;
        timedOut = `${p.task.id} ${r.model ?? model} trial ${p.trial}`;
      } else spent += r.costUsd;
      const entry = { task: p.task.id, agent: p.agent, model: r.model ?? model, given: p.model, trial: p.trial, ...omit(omit(r, 'model'), 'result') };
      // P9/S-67 (REQ-6.4): the trial is scored in its folder before the folder is removed. The
      // review after the task and the fixer's re-check count toward the spend.
      try {
        entry.score = await scoreTrial(root, cfg, p.task, entry, { folder, result: r.result ?? '', env });
      } catch (e) {
        if (!(e instanceof ScoreError)) throw e;
        // Review r1, H-5: a trial that cannot be scored keeps its time, tokens, cost and turns.
        entry.score = unscored(entry, e.message);
      }
      if (typeof entry.score.reviews?.costUsd === 'number') spent += entry.score.reviews.costUsd;
      trials.push(entry);
      const how = r.timedOut ? `killed after ${minutes} minutes` : r.isError ? `failed, exit ${r.exitCode}` : 'ran';
      const cost = r.costUsd === null ? 'cost unknown' : usd(r.costUsd);
      const scored = entry.score.passed ? 'passed' : `failed: ${entry.score.reason}`;
      io.stdout(`${p.task.id} ${r.model ?? model} trial ${p.trial}: ${how}, ${cost}, ${r.turns} turns, ${scored}\n`);
      // Written after each trial, so the spend so far is on disk if the run stops.
      file = writeRunFile(root, cfg, record(), { secrets, name });
    }
    file = writeRunFile(root, cfg, record(), { secrets, name });
  } finally {
    // The trial folders go once the run file is written, or when the run stops on an error.
    removeFolders(folders);
  }
  if (timedOut !== null) {
    io.stdout(`stopped because the trial ${timedOut} timed out after ${minutes} minutes and its cost is unknown: ${notRun.length} trials not run, listed in the run file\n`);
  } else if (notRun.length > 0) io.stdout(`stopped at the cap ${usd(cap)}: ${notRun.length} trials not run, listed in the run file\n`);
  const plus = timedOut !== null ? ' plus the unknown cost of the timed-out trial' : '';
  io.stdout(`${trials.length} trials ran, ${usd(spent)} spent${plus}; wrote ${file}\n`);
  // P9/S-68 (REQ-6.6): the report, from every run file, this one included.
  printReport(writeReport(root, cfg), io);
  return 0;
}

function omit(obj, key) {
  const { [key]: _, ...rest } = obj;
  return rest;
}

export const benchCommand = { run, usage: USAGE, subcommands: ['pick', 'run', 'report', 'check'] };
