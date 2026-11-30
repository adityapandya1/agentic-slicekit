# slicekit bench

Picks the tasks a model benchmark runs each agent's model on, and runs them.

## Usage

```text
slicekit bench pick [--confirm]
slicekit bench run --models <id,…> [--yes]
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

## run

`slicekit bench run --models <id,…>` runs each task of `<docsRoot>/benchmark/tasks.json` with each model named, for the task's agent. `--models` takes model IDs or aliases Claude Code accepts, separated by commas, such as `sonnet,opus` or `claude-sonnet-4-5-20250929`. Each task runs with each model `bench.trials` times, set in `.slicekit/config.json`; with none set, 3 times.

A trial is one headless Claude Code run, `claude -p --model <id> --output-format json`, given the agent's brief and the task on its input. It runs in a new folder under the system's temporary folder that holds a copy of the task's files and no `.git`, so it has no history and no remote: the merged answer cannot be read and the trial cannot push. It holds no `.claude/` folder either, so none of the project's settings, hooks, agents or commands runs in a trial. A developer or fixer task's folder holds the files at the task's commit, from before the merged change; a reviewer, auditor or ops task's folder holds those with the change it judges laid over them. The environment variable `SLICEKIT_CLAUDE` names a program to run in place of `claude`.

A trial runs with `--permission-mode acceptEdits` and an `--allowedTools` list set by its agent. It never runs with `--dangerously-skip-permissions` or `bypassPermissions`.

| Agent | Allowed tools |
|---|---|
| reviewer, auditor, ops, designer | `Read`, `Grep`, `Glob` |
| developer, fixer | `Read`, `Grep`, `Glob`, `Edit`, `Write`, and `Bash(<commands.test>:*)`: Bash only for the project's own test command from `commands.test` in `.slicekit/config.json`; with none set, no Bash |

The model check runs with no tools. On Windows, where `claude` is a `.cmd` run through `cmd.exe`, a run whose `commands.test` holds a double quote or a percent sign is refused before any trial.

What it may spend:

| Setting or flag | What it does |
|---|---|
| `bench.cap` | the spending cap in US dollars. With none set the run is refused, naming the setting, and nothing is spent. |
| no `--yes` | the run prints how many trials it plans, an estimate of their cost and the cap, and starts no trial. The estimate is the mean cost of a trial of the same agent in the earlier run files, leaving out each trial killed at `bench.timeout`; with none, it says it has no estimate. |
| `--yes` | the person has read the estimate, and the run starts. Once its spend reaches the cap it starts no further trial. |
| `bench.timeout` | the minutes each trial and each model-check run may take, a whole number from 1 to 240; with none set, 30. A run past it is killed, with every process it started, and recorded as a failed trial with `timedOut: true` and `costUsd: null`, since a killed run prints no cost. The run then starts no further trial, lists every remaining trial under `notRun`, and prints that it stopped because the trial timed out and its cost is unknown. |

With `--yes` the run first reads `claude --version` and checks each model with one short run in an empty folder. A model Claude Code cannot run is refused and named before any trial; the check runs count towards the spend. Each trial's time, tokens, cost, turns and exit status come from the run's JSON. A trial whose run exits with an error, or is killed at `bench.timeout`, is recorded as failed with its exit status and is not run again.

The run file, `<docsRoot>/benchmark/runs/<start time>.json`, records the output of `claude --version`, the cap, each model as given with the full model ID it ran on, each trial with that full ID, and under `notRun` each trial left unrun by the cap or by a timed-out trial. No alias is recorded alone. The run writes the file again after each trial, so the spend of the trials already run is on disk if the run stops. The run passes no key on the command line, writes the value of `ANTHROPIC_API_KEY` to no file, and changes no agent file and no `models` entry: a person sets the models in a pull request, with `slicekit models apply`.

On a person's machine a trial uses Claude Code's own login, so the run takes `ANTHROPIC_API_KEY` out of the trial's environment. With `CI` set it leaves the key in, since in CI the key is how Claude Code logs in.

## What it reads and writes

`pick` reads the config, the slice files, the state files under `.slicekit/state/`, the verdict files and git. With `--confirm` it writes `<docsRoot>/benchmark/tasks.json` and no other file.

`run` reads the config, `<docsRoot>/benchmark/tasks.json`, the earlier run files, the agent files under `.claude/agents/` and git. It writes its run file under `<docsRoot>/benchmark/runs/` and its trial folders under the system's temporary folder, and no other file. It removes each trial folder once the run file is written, and each model-check folder after its check. The run file is committed, so it holds no local absolute path: a path inside the project, the home folder or the temporary folder is written as `<project>`, `~` or `<tmp>`.

Neither commits anything.

## Exit codes

| Exit | Meaning |
|---|---|
| 0 | `pick`: the list is printed, and with `--confirm` written. `run`: the estimate is printed, or with `--yes` the run file is written |
| 1 | `run` refused: no `bench.cap`, no confirmed task, Claude Code not found, a model Claude Code cannot run, or on Windows a `commands.test` that `cmd.exe` would change |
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
$ npx slicekit bench run --models sonnet
3 trials: 1 tasks x 1 models x 3
estimate: $1.50, from 6 earlier trials of the same agents
cap: $20.00 (bench.cap)
no trial started; once you have read the estimate, run it again with --yes to go on
```

[Back to the guide](../README.md#pages)
