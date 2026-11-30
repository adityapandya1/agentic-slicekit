# slicekit bench

Picks the tasks a model benchmark runs each agent's model on.

## Usage

```text
slicekit bench pick [--confirm]
```

## pick

`slicekit bench pick` suggests tasks from the merged slices that have frozen tests and prints one per line as `<task id> <agent> <slice> <lane>`. The lane is `code` or `quick`. A slice with no frozen tests, or whose red commit or merged head the repository does not hold, is never suggested. The list covers each agent the project has (the files under `.claude/agents/`) and both lanes when both have merged slices.

A task holds the slice file, the files at the slice's red commit and its frozen tests. The merged change, each file the slice changed between its red commit and the head its pull request merged, is kept apart as the hidden reference answer; no task's files hold it.

| Agent | What the task holds besides that |
|---|---|
| developer | nothing more: the agent writes the code |
| reviewer, auditor, ops | the merged change to judge, with one defect planted or none, and which defect with the seed that chose it |
| fixer | a past verdict with a blocker, and the files at the head that verdict judged |
| designer | in a fullstack project only: a screen of the merged change with one design rule broken, or none |

The planted defect is one of `off-by-one` (a boundary off by one), `negated-condition`, `removed-check` and `swallowed-error`. The seed is a hash of the task ID, so the same project gets the same defects on every run. When two or more of the reviewer's tasks, or of the auditor's, have a place for a defect, the last of them has none planted, to count false alarms; a change with no place for one, such as a quick-lane document, has none either.

`slicekit bench pick` writes nothing. A person reads the list first; `slicekit bench pick --confirm` then writes it to `<docsRoot>/benchmark/tasks.json`, which the runner reads. That file names each task's commit, frozen tests, reference files and planted defect; the runner reads the files with git.

A project with no merged slice with frozen tests gets the built-in pack under `templates/bench/pack/` instead, made from `examples/backend`: for each of its slices, the slice file, the files before its code and its tests, and the reference answer. The pack has no fixer or designer task, and its auditor task has none planted.

## What it reads and writes

Reads the config, the slice files, the state files under `.slicekit/state/`, the verdict files and git. With `--confirm` it writes `<docsRoot>/benchmark/tasks.json` and no other file. It commits nothing.

## Exit codes

| Exit | Meaning |
|---|---|
| 0 | the list is printed, and with `--confirm` written |
| 2 | bad usage or a config problem |

## Example

```console
$ npx slicekit bench pick
P1-S-01-developer developer P1/S-01 code
P1-S-01-reviewer reviewer P1/S-01 code
P1-S-01-auditor auditor P1/S-01 code
P1-S-01-ops ops P1/S-01 code
4 tasks from the built-in pack (templates/bench/pack/, made from examples/backend): the project has no merged slice with frozen tests
nothing written; once a person has read the list, slicekit bench pick --confirm writes it to docs/benchmark/tasks.json
```

[Back to the guide](../README.md#pages)
