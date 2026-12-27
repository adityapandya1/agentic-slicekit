---
slice: P9/S-72
name: README status
repo: .
group: I
lane: quick
runbook: no
requirements: [REQ-5.7]
decisions: [D-98]
---

## Done when

1. The README's "Status: preview" block says phases 1 to 9 work and no longer says "Phases 1 to 5 work" (REQ-5.7, D-98).
2. The block names what phases 6 to 9 added, each command as code: Phase 6 the user guide generated from `docs/guide/`; Phase 7 `brief`; Phase 8 `next`, the quick lane and the review budget; Phase 9 `bench` and `models apply` (REQ-5.7).
3. `slicekit check` gives `0 findings`.

## Evaluation set

| Test | Kind | Covers |
|---|---|---|
| `readme.test.js » the status names what phases 6 to 9 added` | happy | REQ-5.7 |
| `readme.test.js » the status gives no phase count older than the last phase` | negative | REQ-5.7 |

## Expected changes

`README.md`, tests.

## Tasks

### Task 1: Bring the status up to Phase 9

**Files:** Modify `README.md`, `test/readme.test.js`.

- [ ] **Step 1: Failing tests** — the two tests above; the three tests that match `Phases 1 to 5 work` match `Phases 1 to 9 work`.
- [ ] **Step 2: Run** `node --test test/readme.test.js` → FAIL.
- [ ] **Step 3: Implement** the status paragraph for phases 6 to 9.
- [ ] **Step 4: Run** the same and `node bin/slicekit.js check` → PASS, `0 findings`.
- [ ] **Step 5: Commit** `docs(readme): status through Phase 9`.

## Notes

Added after the P9 release record: the README status still said phases 1 to 5 work while 0.9.1 ships phases 6 to 9.
