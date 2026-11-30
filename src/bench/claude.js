// P9/S-66 (C-4, REQ-6.3, REQ-6.9, D-111, D-114, D-120, D-121): the benchmark runner's calls to
// Claude Code. A trial is one headless run, `claude -p --model <id> --output-format json`, with the
// prompt on stdin, in the folder given; its time, tokens, cost, turns and model come from the JSON
// it prints. `SLICEKIT_CLAUDE` names the program run in place of `claude`.
//
// No key is ever passed on the command line. On a person's machine a trial uses Claude Code's own
// login, so ANTHROPIC_API_KEY (kept for the models API) is taken out of the trial's environment; in
// CI (CI set) it is left in, since there the key is how Claude Code logs in.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A model ID or alias as Claude Code takes it: letters, digits and . _ : @ / - (Bedrock IDs hold a
// colon, Vertex IDs an @). Nothing a shell would read.
export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/;

export function claudeProgram(env = process.env) {
  return env.SLICEKIT_CLAUDE || 'claude';
}

function childEnv(env) {
  const out = { ...env };
  if (!env.CI) for (const k of Object.keys(out)) if (k.toUpperCase() === 'ANTHROPIC_API_KEY') delete out[k];
  return out;
}

// Runs the program with args. On Windows `claude` is a .cmd that npm writes, which only a shell
// starts; every argument is checked (MODEL_ID or a fixed flag) and quoted, so the shell reads none.
function spawnClaude(args, { cwd, input, env = process.env }) {
  const program = claudeProgram(env);
  const opts = { cwd, input: input ?? '', env: childEnv(env), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true };
  const viaShell = process.platform === 'win32' && !/\.exe$/i.test(program);
  const started = Date.now();
  const r = viaShell
    ? spawnSync([program, ...args].map((a) => `"${a}"`).join(' '), { ...opts, shell: true })
    : spawnSync(program, args, opts);
  return {
    code: r.error ? null : r.status,
    stdout: r.stdout ?? '',
    stderr: r.error ? r.error.message : (r.stderr ?? ''),
    wallMs: Date.now() - started,
  };
}

// The output of `claude --version`, or null when the program cannot be run.
export function claudeVersion(env = process.env) {
  const r = spawnClaude(['--version'], { cwd: os.tmpdir(), env });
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
    isError,
    error: isError ? String(json?.result ?? r.stderr ?? '').trim().split('\n')[0].slice(0, 300) : null,
  };
}

// One trial: the prompt on stdin, in cwd.
export function runTrial({ model, cwd, prompt, env = process.env }) {
  const r = spawnClaude(['-p', '--model', model, '--output-format', 'json'], { cwd, input: prompt, env });
  return parseRun(r, model);
}

// Checks Claude Code can run the model and finds the full ID it runs on: one short run in an empty
// folder under the system's temporary folder. { ok, model, costUsd, error }.
export function probeModel(given, env = process.env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slicekit-probe-'));
  try {
    const r = spawnClaude(['-p', '--model', given, '--output-format', 'json', '--max-turns', '1'], { cwd: dir, input: 'Reply with OK.', env });
    const run = parseRun(r, given);
    if (run.isError || !run.model) return { ok: false, model: null, costUsd: run.costUsd, error: run.error || 'the run reported no model' };
    return { ok: true, model: run.model, costUsd: run.costUsd, error: null };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
