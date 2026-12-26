// P9/S-66 (C-4, REQ-6.3, REQ-6.9, D-111, D-114, D-120, D-121): the benchmark runner's calls to
// Claude Code. A trial is one headless run, `claude -p --model <id> --output-format json`, with the
// prompt on stdin, in the folder given; its time, tokens, cost, turns and model come from the JSON
// it prints. `SLICEKIT_CLAUDE` names the program run in place of `claude`.
//
// No key is ever passed on the command line. On a person's machine a trial uses Claude Code's own
// login, so ANTHROPIC_API_KEY (kept for the models API) is taken out of the trial's environment; in
// CI (CI set) it is left in, since there the key is how Claude Code logs in.
//
// Review r1, H-1: a trial runs with `--permission-mode acceptEdits` and the tools its agent may use
// (trialTools); never `--dangerously-skip-permissions` or `bypassPermissions`. The model check
// keeps no tools. Review r1, H-2: every run has a timeout; a run past it is killed with its whole
// process tree and reported with timedOut.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A model ID or alias as Claude Code takes it: letters, digits and . _ : @ / - (Bedrock IDs hold a
// colon, Vertex IDs an @). Nothing a shell would read.
export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/;

export function claudeProgram(env = process.env) {
  return env.SLICEKIT_CLAUDE || 'claude';
}

// The tools a trial's agent may use, as --allowedTools rules. A judging agent only reads; a
// developer or fixer also edits and writes, and runs the project's own test command (commands.test)
// through Bash, and nothing else through it. P9/S-67 review r1, H-2: an auditor also runs
// `<cli> gaps add` (cli the project's config `cli`) to record its gaps, and nothing else through Bash.
export const READ_TOOLS = ['Read', 'Grep', 'Glob'];
const WRITERS = ['developer', 'fixer'];
export function trialTools(agent, testCommand, cli = 'slicekit') {
  if (agent === 'auditor') {
    const program = String(cli ?? '').trim() || 'slicekit';
    return [...READ_TOOLS, `Bash(${program} gaps add:*)`];
  }
  if (!WRITERS.includes(agent)) return [...READ_TOOLS];
  const tools = [...READ_TOOLS, 'Edit', 'Write'];
  const command = String(testCommand ?? '').trim();
  if (command !== '') tools.push(`Bash(${command}:*)`);
  return tools;
}

// The flags a trial adds to `claude -p`: the permission mode and the allowed tools, last, since
// --allowedTools takes every argument after it.
export function trialPermissionArgs(agent, testCommand, cli) {
  return ['--permission-mode', 'acceptEdits', '--allowedTools', ...trialTools(agent, testCommand, cli)];
}

const viaShell = (program) => process.platform === 'win32' && !/\.exe$/i.test(program);

// On Windows a .cmd runs through cmd.exe, where a double quote or a percent sign inside a quoted
// argument is not passed as written. -> the first argument cmd.exe would change, or null.
export function shellUnsafe(args, env = process.env) {
  if (!viaShell(claudeProgram(env))) return null;
  return args.find((a) => /["%\r\n]/.test(a)) ?? null;
}

function childEnv(env) {
  const out = { ...env };
  if (!env.CI) for (const k of Object.keys(out)) if (k.toUpperCase() === 'ANTHROPIC_API_KEY') delete out[k];
  return out;
}

// Kills the process and every process it started: taskkill /T on Windows, the process group the
// run leads elsewhere.
function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
}

const MAX_OUTPUT = 256 * 1024 * 1024;

// Runs the program with args, the input on stdin, for at most timeoutMs. On Windows `claude` is a
// .cmd that npm writes, which only a shell starts; every argument is checked (MODEL_ID, a fixed flag
// or a tool rule shellUnsafe passed) and quoted, so the shell reads none.
// -> { code, stdout, stderr, wallMs, timedOut }
export function spawnClaude(args, { cwd, input, env = process.env, timeoutMs }) {
  const program = claudeProgram(env);
  const shell = viaShell(program);
  const opts = { cwd, env: childEnv(env), windowsHide: true, detached: process.platform !== 'win32' };
  const started = Date.now();
  return new Promise((resolve) => {
    let child;
    try {
      child = shell ? spawn([program, ...args].map((a) => `"${a}"`).join(' '), { ...opts, shell: true }) : spawn(program, args, opts);
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: e.message, wallMs: Date.now() - started, timedOut: false });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let failed = null;
    let done = false;
    let timer = null;
    let grace = null;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      resolve({ code: failed ? null : code, stdout, stderr: failed ? failed.message : stderr, wallMs: Date.now() - started, timedOut });
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      if (stdout.length < MAX_OUTPUT) stdout += d;
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < MAX_OUTPUT) stderr += d;
    });
    child.on('error', (e) => {
      failed = e;
      finish(null);
    });
    child.on('close', (code) => finish(timedOut ? null : code));
    if (timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
        // A process outside the tree may still hold the pipes; the run is over all the same.
        grace = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          finish(null);
        }, 5000);
      }, timeoutMs);
    }
    child.stdin.on('error', () => {
      // the run exited before it read its input
    });
    child.stdin.end(input ?? '');
  });
}

// The output of `claude --version`, or null when the program cannot be run.
export async function claudeVersion(env = process.env, { timeoutMs } = {}) {
  const r = await spawnClaude(['--version'], { cwd: os.tmpdir(), env, timeoutMs });
  if (r.code !== 0) return null;
  return r.stdout.trim() || null;
}

// The run's JSON: the last line of stdout that parses as an object.
function lastJson(stdout) {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const v = JSON.parse(lines[i]);
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch {
      // not the result line
    }
  }
  try {
    const v = JSON.parse(stdout);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

// The full model ID the run reports: of the models under modelUsage, the one the alias names, else
// the one that wrote the most output tokens.
function reportedModel(json, given) {
  const usage = json?.modelUsage;
  if (!usage || typeof usage !== 'object') return null;
  const ids = Object.keys(usage);
  if (ids.length === 0) return null;
  const named = ids.find((id) => id === given) ?? ids.find((id) => id.includes(given));
  if (named) return named;
  const out = (id) => Number(usage[id]?.outputTokens ?? 0);
  return ids.sort((a, b) => out(b) - out(a))[0];
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export function parseRun(r, given) {
  const json = lastJson(r.stdout);
  const usage = json?.usage ?? {};
  const tokens = num(usage.input_tokens) + num(usage.output_tokens) + num(usage.cache_creation_input_tokens) + num(usage.cache_read_input_tokens);
  const isError = r.code !== 0 || !json || json.is_error === true;
  return {
    model: reportedModel(json, given),
    durationMs: json && typeof json.duration_ms === 'number' ? json.duration_ms : r.wallMs,
    tokens,
    costUsd: num(json?.total_cost_usd),
    turns: num(json?.num_turns),
    exitCode: r.code,
    isError: isError || r.timedOut === true,
    timedOut: r.timedOut === true,
    // The agent's final text, which the scorer reads (P9/S-67); the run file does not keep it.
    result: typeof json?.result === 'string' ? json.result : null,
    error: r.timedOut
      ? `killed after the timeout of ${Math.round((r.timeoutMs ?? 0) / 60000)} minutes`
      : isError
        ? String(json?.result ?? r.stderr ?? '').trim().split('\n')[0].slice(0, 300)
        : null,
  };
}

// One trial: the prompt on stdin, in cwd, with the agent's permission mode and tools (trialPermissionArgs).
export async function runTrial({ model, cwd, prompt, env = process.env, permissions = [], timeoutMs }) {
  const r = await spawnClaude(['-p', '--model', model, '--output-format', 'json', ...permissions], { cwd, input: prompt, env, timeoutMs });
  return parseRun({ ...r, timeoutMs }, model);
}

// Checks Claude Code can run the model and finds the full ID it runs on: one short run in an empty
// folder under the system's temporary folder. { ok, model, costUsd, error, timedOut }.
// P9/S-69 (issue #246): a check killed at the timeout printed no JSON, so its costUsd is null.
export async function probeModel(given, env = process.env, { timeoutMs } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slicekit-probe-'));
  try {
    const r = await spawnClaude(['-p', '--model', given, '--output-format', 'json', '--max-turns', '1'], { cwd: dir, input: 'Reply with OK.', env, timeoutMs });
    const run = parseRun({ ...r, timeoutMs }, given);
    if (run.timedOut) return { ok: false, model: null, costUsd: null, error: run.error, timedOut: true };
    if (run.isError || !run.model) return { ok: false, model: null, costUsd: run.costUsd, error: run.error || 'the run reported no model', timedOut: false };
    return { ok: true, model: run.model, costUsd: run.costUsd, error: null, timedOut: false };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
