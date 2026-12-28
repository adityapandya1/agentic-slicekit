---
slice: P9/S-73
name: Loop fixes
repo: .
group: J
runbook: no
requirements: [REQ-2.8, REQ-2.6, REQ-3.7]
decisions: [D-104, D-131, D-138]
---

## Done when

1. `review start <PR>` run from a slice worktree creates the review worktree under the main checkout, `<main checkout>/.worktrees/review-P<n>-S-<nn>`, as it does from the main checkout, and the independent verdict from that worktree is recorded (issue #260, REQ-2.8, D-104).
2. `build pr` refuses while a file of the slice branch holds a `slicekit:pending` marker naming the slice itself, printing each file and line; with none it goes on as before (issue #261, REQ-2.6).
3. On the default branch, the Stop hook prints a queue finding whose state file is ahead of its `BUILD.md` row as waiting on the sync pull request and does not block the turn; any other finding blocks as before, and `slicekit check` still fails on it (issue #262, REQ-3.7, D-131, D-138).
4. The `review`, `build` and `check` guide pages say so, and `node scripts/guide-html.js --check` exits 0.
5. The pull request body closes #260, #261 and #262; `slicekit check` gives `0 findings`.

## Evaluation set

| Test | Kind | Covers |
|---|---|---|
| `review-worktree.test.js » review start run from a slice worktree creates the review worktree under the main checkout` | happy | REQ-2.8 |
| `review-worktree.test.js » review start run from the main checkout still creates the review worktree there` | negative | REQ-2.8 |
| `pr.test.js » build pr refuses while the slice's own pending marker remains and names its file and line` | negative | REQ-2.6 |
| `pr.test.js » a pending marker naming another slice does not stop build pr` | happy | REQ-2.6 |
| `hooks/stop.test.js » on the default branch a queue finding ahead of BUILD.md waits on the sync and does not block` | happy | REQ-3.7 |
| `hooks/stop.test.js » a queue finding on a slice branch still blocks` | negative | REQ-3.7 |
| `hooks/stop.test.js » any other finding on the default branch still blocks` | negative | REQ-3.7 |

## Expected changes

`src/cli/review.js`, `src/worktrees.js`, `src/build/pr.js`, `src/hooks/stop.js`, `docs/guide/commands/review.md`, `docs/guide/commands/build.md`, `docs/guide/commands/check.md`, `docs/guide/slicekit-guide.html`, tests.

## Tasks

### Task 1: The review worktree under the main checkout (#260)

**Files:** Modify `src/cli/review.js`, `src/worktrees.js`, `test/review-worktree.test.js`.

- [ ] **Step 1: Failing tests** — the two `review-worktree.test.js` tests above.
- [ ] **Step 2: Implement** `review start` resolving the main checkout (the first entry of `git worktree list`) before it creates the review worktree.

### Task 2: The slice's own pending markers (#261)

**Files:** Modify `src/build/pr.js`, `test/pr.test.js`.

- [ ] **Step 1: Failing tests** — the two `pr.test.js` tests above.
- [ ] **Step 2: Implement** the refusal in `build pr`, before the push.

### Task 3: The Stop hook in the red window (#262)

**Files:** Modify `src/hooks/stop.js`, `test/hooks/stop.test.js`.

- [ ] **Step 1: Failing tests** — the three `test/hooks/stop.test.js` tests above.
- [ ] **Step 2: Implement** the exemption for the default branch's queue findings of a state ahead of `BUILD.md`.

### Task 4: Guide pages

- [ ] Update the three guide pages and run `node scripts/guide-html.js`, then `node scripts/guide-html.js --check` → exit 0; `node bin/slicekit.js check` → `0 findings`.

## Notes

Found while building P9/S-69 (#255) and its sync pull requests.
