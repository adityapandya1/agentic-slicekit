---
slice: P9/S-71
name: Comment-only catch
repo: .
group: H
runbook: no
requirements: [REQ-6.2]
decisions: [D-123]
---

## Done when

1. The swallowed-error planter skips a catch whose body holds only comment lines or blank lines, as it skips an empty catch; it plants in the next catch that holds code, or plants nothing when there is none (issue #242, REQ-6.2, D-123).
2. A swallowed error planted in a catch that holds code removes that code, and the planted file still differs from the reference in code, not only in comments (REQ-6.2, D-123).
3. The pull request body closes #242; `slicekit check` gives `0 findings`.

## Evaluation set

| Test | Kind | Covers |
|---|---|---|
| `bench-pick.test.js » a catch whose body holds only a comment gets no swallowed error and the next catch with code gets it` | negative | REQ-6.2 |
| `bench-pick.test.js » a swallowed error removes the code of a catch that holds a comment and a statement` | happy | REQ-6.2 |

Amended: `bench-pick.test.js » a catch whose body holds only a comment gets no swallowed error and the next catch with code gets it` expected the planted line 10; the catch that holds code is on line 11 of its source, so the expected line is 11.

## Expected changes

`src/bench/plant.js`, tests.

## Tasks

### Task 1: Skip a comment-only catch

**Files:** Modify `src/bench/plant.js`, `test/bench-pick.test.js`.

- [ ] **Step 1: Failing tests** — the two tests above.
- [ ] **Step 2: Run** `node --test test/bench-pick.test.js` → FAIL.
- [ ] **Step 3: Implement** in the `swallowed-error` planter: skip the catch when every line of its body is blank in the masked code.
- [ ] **Step 4: Run** the same and `node bin/slicekit.js check` → PASS, `0 findings`.
- [ ] **Step 5: Commit** `fix(bench): no swallowed error planted in a comment-only catch`.

## Notes

Found in the independent review of P9/S-65 (H-7, round 4): on the kit's own repository the task P8-S-62-auditor removed one comment line from the catch at `src/next.js:66`, so the auditor was scored against a defect the code does not have.
