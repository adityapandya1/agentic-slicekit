// P9/S-70 (issue #215, REQ-2.8, D-101): `build verdict --independent` fetches the default branch
// before it counts the decision rows that allow another independent round, as `review start` does.
// With that fetch failing it names the failure and counts the rows of the local copy. Each test takes
// a slice through two independent rounds with blocker B-1, the second of them the last allowed, on the
// fixture git host with a bare origin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from '../src/git.js';
import { cli, stateIn, write } from './helpers/build-flow.js';
import { REVIEWS, finishOf, green, independent, independentFile, independentRound, reviewDir, reviewStart, setCi, setLiveHead, verdictText } from './helpers/review-fixture.js';

const THIS_SLICE = '| D-03 | Decision | Another independent round for P1/S-01? | P1/S-01 may have one more round. | team, 2026-11-22 |';

// A slice at ci-green after one clean in-loop round.
async function greenAfterOneRound() {
  const p = await green();
  const opened = await p.pr();
  assert.equal(opened.code, 0, opened.stderr);
  write(p.root, `${REVIEWS}/P1-S-01-r1.md`, verdictText('APPROVE'));
  const one = await cli(p.root, ['build', 'verdict', 'P1/S-01', `${REVIEWS}/P1-S-01-r1.md`], p.env);
  assert.equal(one.code, 0, one.stderr);
  const head = git(p.wt, ['rev-parse', 'HEAD']);
  setLiveHead(p, head);
  setCi(p, head);
  const finished = await finishOf(p);
  assert.equal(finished.code, 0, finished.stderr);
  assert.equal(stateIn(p.wt).state, 'ci-green');
  return p;
}

// The first independent round recorded with B-1, and the second started: its verdict is the last
// one allowed without a decision row.
async function secondIndependentStarted() {
  const p = await greenAfterOneRound();
  await independentRound(p, 2, verdictText('BLOCK', [['B-1', 'x is wrong']]));
  const started = await reviewStart(p);
  assert.equal(started.code, 0, started.stderr);
  assert.ok(started.stdout.includes('\nround 3\n'), started.stdout);
  return p;
}

// The second independent verdict, still holding B-1, recorded from the review worktree.
const recordRound3 = (p) => independent(p, independentFile(p, 3, verdictText('BLOCK', [['B-1', 'x is still wrong']])), reviewDir(p));

const run = (cwd, args) =>
  execFileSync('git', ['-c', 'user.name=Other', '-c', 'user.email=other@example.com', ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ALLOW_PROTECTED_COMMIT: '1' },
  });

test('a decision row merged on origin since the last fetch allows the next independent round', async () => {
  const p = await secondIndependentStarted();
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'slicekit-other-'));
  try {
    // Another clone commits the row on main and pushes it after review start fetched: the session
    // root's origin/main does not hold it.
    run(os.tmpdir(), ['clone', '-q', '--branch', 'main', p.remote, other]);
    fs.appendFileSync(path.join(other, 'docs', 'decisions.md'), `${THIS_SLICE}\n`);
    run(other, ['add', 'docs/decisions.md']);
    run(other, ['commit', '-q', '--no-verify', '-m', 'docs: decision']);
    run(other, ['push', '-q', 'origin', 'main']);
    assert.notEqual(git(p.root, ['rev-parse', 'refs/remotes/origin/main']), git(other, ['rev-parse', 'HEAD']));
    // origin's fetch refspec takes the slice branches only, as a single-branch clone's does: a plain
    // `git fetch origin` leaves origin/main where it was, so only a fetch of the default branch by
    // name sees the row.
    git(p.root, ['config', 'remote.origin.fetch', '+refs/heads/slice/*:refs/remotes/origin/slice/*']);

    const r = await recordRound3(p);
    const said = `${r.stdout}${r.stderr}`;
    assert.equal(r.code, 0, said);
    assert.ok(said.includes('review start 1'), `build verdict does not name the next independent round: ${said}`);
    assert.doesNotMatch(said, /no independent round is left/, `build verdict stopped the slice: ${said}`);
    assert.notEqual(stateIn(reviewDir(p)).state, 'changes-requested');
  } finally {
    fs.rmSync(other, { recursive: true, force: true });
    p.cleanup();
  }
});

test('a failed fetch is named and the local rows are counted', async () => {
  const p = await secondIndependentStarted();
  try {
    // The row is committed on main and pushed, so the session root's origin/main holds it; then
    // origin loses its main, and a fetch of the default branch fails while the slice branch is still
    // there.
    fs.appendFileSync(path.join(p.root, 'docs', 'decisions.md'), `${THIS_SLICE}\n`);
    run(p.root, ['add', 'docs/decisions.md']);
    run(p.root, ['commit', '-q', '--no-verify', '-m', 'docs: decision']);
    run(p.root, ['push', '-q', 'origin', 'main']);
    git(p.remote, ['update-ref', '-d', 'refs/heads/main']);

    const r = await recordRound3(p);
    const said = `${r.stdout}${r.stderr}`;
    assert.equal(r.code, 0, said);
    assert.match(said, /fetch/i, `build verdict does not say the fetch failed: ${said}`);
    assert.match(said, /\bmain\b/, `build verdict does not name the default branch it could not fetch: ${said}`);
    assert.ok(said.includes('review start 1'), `build verdict did not count the local row: ${said}`);
    assert.notEqual(stateIn(reviewDir(p)).state, 'changes-requested');
  } finally {
    p.cleanup();
  }
});
