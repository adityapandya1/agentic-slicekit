// P9/S-70 (issue #225, REQ-2.6 step 9): `build finish` reads a cancelled CI run as no result. Two
// pull_request runs of the slicekit workflow on one head: the workflow's concurrency cancelled one of
// them, the other is live. finish skips the cancelled run and waits on the live one; it reports a
// failure only for a completed run whose conclusion is failure. Each test drives the fixture git host
// with a bare origin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git } from '../src/git.js';
import { cli, green, stateIn, write } from './helpers/build-flow.js';

const CANCELLED_URL = 'https://example.test/runs/31';
const LIVE_URL = 'https://example.test/runs/32';

function verdictText(head) {
  return [
    'Verdict: APPROVE',
    `Head: ${head}`,
    '',
    '| ID | File:line | What is wrong | Why it matters | How verified |',
    '|---|---|---|---|---|',
    '',
    '## Checklists run',
    '',
    '- correctness',
    '',
    '## Not checked',
    '',
    '- performance',
    '',
  ].join('\n');
}

const prFile = (p) => path.join(p.host, 'pr-1.json');
function editPr(p, over) {
  const raw = JSON.parse(fs.readFileSync(prFile(p), 'utf8'));
  fs.writeFileSync(prFile(p), `${JSON.stringify({ ...raw, ...over }, null, 2)}\n`);
}

// A green slice with its pull request open, a clean round 1 verdict recorded (in-review), and the
// pull request's live head at the worktree's head. -> { p, head }.
async function inReviewClean() {
  const p = await green();
  const opened = await p.pr();
  assert.equal(opened.code, 0, opened.stderr);
  const rel = '.slicekit/reviews/P1-S-01-r1.md';
  write(p.root, rel, verdictText(git(p.wt, ['rev-parse', 'HEAD'])));
  const v = await cli(p.root, ['build', 'verdict', 'P1/S-01', rel], p.env);
  assert.equal(v.code, 0, v.stderr);
  assert.equal(stateIn(p.wt).state, 'in-review');
  const head = git(p.wt, ['rev-parse', 'HEAD']);
  editPr(p, { headRefOid: head });
  return { p, head };
}

// gh's runs of `sha`, newest first: the cancelled run is the newest by both its creation and its
// start, and `live` is the other run of the same workflow and event.
function ciRuns(p, sha, live) {
  const common = { workflowName: 'slicekit', event: 'pull_request', workflowDatabaseId: 77 };
  write(
    p.host,
    `ci-${sha}.json`,
    JSON.stringify([
      { ...common, databaseId: 31, status: 'completed', conclusion: 'cancelled', url: CANCELLED_URL, createdAt: '2026-11-20T10:00:01Z', startedAt: '2026-11-20T10:00:05Z' },
      { ...common, databaseId: 32, url: LIVE_URL, createdAt: '2026-11-20T10:00:00Z', startedAt: '2026-11-20T10:00:02Z', ...live },
    ]),
  );
}

test('a cancelled run beside a live run on the same head is skipped and the live run is waited on', async () => {
  const { p, head } = await inReviewClean();
  try {
    ciRuns(p, head, { status: 'in_progress', conclusion: null });
    const pending = await cli(p.root, ['build', 'finish', 'P1/S-01', '--wait', '0'], p.env);
    const said = `${pending.stdout}${pending.stderr}`;
    assert.equal(pending.code, 1, said);
    assert.doesNotMatch(said, /CI failed/, `build finish read the cancelled run as a failure: ${said}`);
    assert.match(said, /CI still running/, `build finish does not wait on the live run: ${said}`);
    assert.equal(stateIn(p.wt).state, 'in-review');

    ciRuns(p, head, { status: 'completed', conclusion: 'success' });
    const done = await cli(p.root, ['build', 'finish', 'P1/S-01', '--wait', '0'], p.env);
    assert.equal(done.code, 0, `${done.stdout}${done.stderr}`);
    assert.ok(done.stdout.startsWith(`ci-green\n${LIVE_URL}\n`), done.stdout);
    assert.equal(stateIn(p.wt).state, 'ci-green');
    assert.deepEqual(stateIn(p.wt).ci, { sha: head, status: 'success', url: LIVE_URL });
  } finally {
    p.cleanup();
  }
});

// D-132 (H-1 of P9-S-70i-r3): a lone cancelled run, with no other run of its workflow on the head.
test('a lone cancelled run is reported as cancelled, not failed, and names re-running it', async () => {
  const { p, head } = await inReviewClean();
  try {
    write(
      p.host,
      `ci-${head}.json`,
      JSON.stringify([
        { workflowName: 'slicekit', event: 'pull_request', workflowDatabaseId: 77, databaseId: 31, status: 'completed', conclusion: 'cancelled', url: CANCELLED_URL, createdAt: '2026-11-20T10:00:01Z', startedAt: '2026-11-20T10:00:05Z' },
      ]),
    );
    const r = await cli(p.root, ['build', 'finish', 'P1/S-01', '--wait', '0'], p.env);
    const said = `${r.stdout}${r.stderr}`;
    assert.equal(r.code, 1, said);
    assert.doesNotMatch(said, /CI failed/, `build finish read the lone cancelled run as a failure: ${said}`);
    assert.ok(said.includes(`CI run cancelled on ${head.slice(0, 7)}: ${CANCELLED_URL}`), said);
    assert.match(said, /re-run it/, said);
    assert.equal(stateIn(p.wt).state, 'in-review');
  } finally {
    p.cleanup();
  }
});

test('a completed run that failed is reported as a failure', async () => {
  const { p, head } = await inReviewClean();
  try {
    ciRuns(p, head, { status: 'completed', conclusion: 'failure' });
    const r = await cli(p.root, ['build', 'finish', 'P1/S-01', '--wait', '0'], p.env);
    const said = `${r.stdout}${r.stderr}`;
    assert.equal(r.code, 1, said);
    assert.ok(said.includes(`CI failed on ${head.slice(0, 7)}: ${LIVE_URL}`), `build finish does not report the failed run: ${said}`);
    assert.ok(!said.includes(CANCELLED_URL), `build finish names the cancelled run: ${said}`);
    assert.equal(stateIn(p.wt).state, 'in-review');
  } finally {
    p.cleanup();
  }
});
