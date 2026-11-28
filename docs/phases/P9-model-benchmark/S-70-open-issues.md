---
slice: P9/S-70
name: Open issues
repo: .
group: G
runbook: no
requirements: [REQ-2.16, REQ-2.6, REQ-2.8, REQ-2.2, REQ-2.3, REQ-2.15]
decisions: [D-104, D-101, D-99, D-131]
---

## Done when

1. At a slice in `in-review` whose latest in-loop verdict has blockers and a round left, `slicekit next` names the fixer step with `instructions fixer`, as it does at `changes-requested`; with no blocker it still names `build finish` (issue #230, REQ-2.16, D-104).
2. `build finish --wait` skips a cancelled run when another run of the same workflow exists for the head, and waits on that one; it reports a failure only for a completed run whose conclusion is failure (issue #225, REQ-2.6).
3. `build verdict --independent` fetches the default branch before it counts the decision rows that allow another independent round, as `review start` does; with the fetch failing it says so and counts the local copy (issue #215, REQ-2.8, D-101).
4. The intake procedure takes the brief's slug for `branch spec` when its source is `<docsRoot>/brief/<slug>.md`, and the program's slug otherwise; the specify procedure takes the slug of the branch that holds the newest snapshot. The intake and specify slash pages and the `branch` page say so, and `node scripts/guide-html.js --check` exits 0 (issue #232, REQ-2.2, REQ-2.3, REQ-2.15, D-99).
5. The pull request body closes #230, #225, #215 and #232; `slicekit check` gives `0 findings`.

## Evaluation set

| Test | Kind | Covers |
|---|---|---|
| `next.test.js » at in-review with a round 1 blocker next names the fixer` | happy | REQ-2.16 |
| `next.test.js » at in-review with no blocker next names build finish` | negative | REQ-2.16 |
| `build-finish-ci.test.js » a cancelled run beside a live run on the same head is skipped and the live run is waited on` | happy | REQ-2.6 |
| `build-finish-ci.test.js » a completed run that failed is reported as a failure` | negative | REQ-2.6 |
| `verdict-independent-fetch.test.js » a decision row merged on origin since the last fetch allows the next independent round` | happy | REQ-2.8 |
| `verdict-independent-fetch.test.js » a failed fetch is named and the local rows are counted` | negative | REQ-2.8 |
| `instructions.test.js » intake from a brief names the brief's slug for the spec branch` | happy | REQ-2.2 |
| `instructions.test.js » intake from a document that is not a brief names the program's slug` | negative | REQ-2.2 |
| `instructions.test.js » specify names the branch that holds the newest snapshot` | happy | REQ-2.3 |

## Expected changes

`src/next.js`, `src/build/finish.js`, `src/build/verdict.js`, `templates/instructions/commands/intake.md`, `templates/instructions/commands/specify.md`, `docs/guide/slash/intake.md`, `docs/guide/slash/specify.md`, `docs/guide/commands/branch.md`, `docs/guide/slicekit-guide.html`, tests.

## Tasks

### Task 1: `slicekit next` after a round 1 blocker (#230)

**Files:** Modify `src/next.js`, `test/next.test.js`.

- [ ] **Step 1: Failing tests** — the two `next.test.js` tests above.
- [ ] **Step 2: Run** `node --test test/next.test.js` → FAIL.
- [ ] **Step 3: Implement** in the `in-review` case the latest verdict's blockers through `latestBlockers`, and the fixer step while a round is left.
- [ ] **Step 4: Run** the same → PASS.
- [ ] **Step 5: Commit** `fix(next): name the fixer after a round 1 blocker (#230)`.

### Task 2: `build finish` and `build verdict --independent` (#225, #215)

**Files:** Modify `src/build/finish.js`, `src/build/verdict.js`. Create `test/build-finish-ci.test.js`, `test/verdict-independent-fetch.test.js`.

- [ ] **Step 1: Failing tests** — the four tests above, with `SLICEKIT_GITHOST_FIXTURE` runs and a bare origin.
- [ ] **Step 2: Run** them → FAIL.
- [ ] **Step 3: Implement** the cancelled-run skip and the fetch before the count.
- [ ] **Step 4: Run** the same and `node --test test/build.test.js` → PASS.
- [ ] **Step 5: Commit** `fix(build): skip a cancelled CI run; fetch before counting rows (#225, #215)`.

### Task 3: The spec branch after a brief (#232)

**Files:** Modify `templates/instructions/commands/intake.md`, `templates/instructions/commands/specify.md`, `docs/guide/slash/intake.md`, `docs/guide/slash/specify.md`, `docs/guide/commands/branch.md`, `test/instructions.test.js`.

- [ ] **Step 1: Failing tests** — the three `instructions.test.js` tests above.
- [ ] **Step 2: Run** `node --test test/instructions.test.js` → FAIL.
- [ ] **Step 3: Implement** the slug rule in both procedures and the pages. Run `node scripts/guide-html.js`.
- [ ] **Step 4: Run** the same, `node --test test/guide-page.test.js` and `node bin/slicekit.js check` → PASS, `0 findings`.
- [ ] **Step 5: Commit** `fix(intake): the spec branch takes the brief's slug (#232)`.

## Notes

Issue #211 is not fixed here: D-131 accepts the red window between a slice merge and its sync merge, and the plan pull request that records D-131 closes it. The gaps and plan procedures keep the program's slug: each is cut from the default branch after the spec merged.
