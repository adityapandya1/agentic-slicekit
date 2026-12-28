// stop (REQ-3.7): when the main session tries to stop, run the gate (`slicekit check`) and block the
// stop with the first ten failing finding lines when it is red. Fails closed through io.js.
//
// Claude Code's Stop carries session_id, transcript_path, cwd and stop_hook_active. A block makes
// Claude continue with the reason as its next instruction. stop_hook_active is true when Claude is
// already continuing because of a stop hook: the hook then allows, so the main session gets one push
// to fix the gate and, if it stops again still red, the human sees it. It never loops.
//
// The finding lines are check()'s own (`<rule> <file>:<line> <message>`, what `slicekit check`
// prints), less the summary line and the findings held at their baseline, which do not fail the gate.
// The reason keeps "\n" between lines: io.js passes a handler's reason through untouched and collapses
// newlines only in its own failure messages.
//
// The red window (D-131, D-138): between a slice merge and its sync merge the default branch holds a
// state file ahead of its BUILD.md row, and only the sync pull request may write that row (D-100).
// On the default branch such a queue finding is printed as waiting on the sync pull request and does
// not block the turn; `slicekit check` and CI still fail on it. Any other finding, and every queue
// finding on any other branch, blocks as before.
import { allow, block } from './io.js';
import { check } from '../check/index.js';
import { loadConfig } from '../config.js';
import { git } from '../git.js';

export const MAX_LINES = 10;

// The order of BUILD.md's status cells (statusCell in state/build.js); null for any other text.
const rank = (cell) => {
  if (cell === 'Todo') return 0;
  if (cell === 'Todo (in progress)') return 1;
  if (/^PR (#\d+|-)$/.test(cell)) return 2;
  if (cell === 'Done') return 3;
  return null;
};
const AHEAD = /row for P\d+\/S-\d+ says "([^"]*)", state says "([^"]*)"$/;

// Whether a queue finding is a state file ahead of its BUILD.md row.
function stateAhead(f) {
  if (f.rule !== 'queue') return false;
  const m = AHEAD.exec(f.message ?? '');
  if (!m) return false;
  const [row, state] = [rank(m[1]), rank(m[2])];
  return row !== null && state !== null && state > row;
}

// Whether `root` has the configured default branch checked out; false when either cannot be read.
function onDefaultBranch(root) {
  try {
    const cfg = loadConfig(root);
    return git(root, ['symbolic-ref', '--short', '-q', 'HEAD']) === cfg.defaultBranch;
  } catch {
    return false;
  }
}

export async function handle(input, { root, env = process.env, runCheck = check }) {
  if (input?.stop_hook_active === true) return allow();
  let result;
  try {
    result = runCheck(root, { ci: false, env });
  } catch (e) {
    return block(`slicekit check could not run: ${e?.message ?? e}`);
  }
  if (result.exitCode === 0) return allow();
  // check() pushes one line per finding, in order, then its summary line.
  const failing = result.findings.map((f, i) => ({ f, line: result.lines[i] })).filter(({ f }) => !f.baseline);
  const waiting = failing.some(({ f }) => stateAhead(f)) && onDefaultBranch(root) ? failing.filter(({ f }) => stateAhead(f)) : [];
  const lines = failing.filter((x) => !waiting.includes(x)).map(({ line }) => line);
  if (lines.length === 0 && waiting.length > 0) {
    return { systemMessage: ['slicekit check: waiting on the sync pull request (D-138):', ...waiting.map(({ line }) => line)].join('\n') };
  }
  const shown = lines.slice(0, MAX_LINES);
  const more = lines.length - shown.length;
  return block([
    'slicekit check failed:',
    ...shown,
    ...(more > 0 ? [`…and ${more} more`] : []),
    'Fix them; do not raise a baseline.',
  ].join('\n'));
}
