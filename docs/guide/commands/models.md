# slicekit models

Writes the model of each role from the `models` map into the agent and command files.

## Usage

```text
slicekit models apply
```

The map lives in `.slicekit/config.json` under the key `models`, from a role to a model ID:

```json
"models": { "reviewer": "opus", "developer": "claude-sonnet-4-5", "plan": "opus" }
```

| Roles | File it writes | With no entry |
|---|---|---|
| auditor, designer, developer, fixer, ops, reviewer | `model:` of `.claude/agents/<role>.md` | `model: inherit`, the session's model |
| brief, intake, specify, plan, next | `model:` of `.claude/commands/slicekit-<command>.md` | no `model:` line |

`slicekit models apply` prints one line per file whose model changed, as `<file> <old> -> <new>` (`none` for a command file with no `model:` line), or `no change`. It changes no other file. `slicekit update` keeps the values, because it renders from the same map.

`/slicekit-<command>` runs on the model the map names for it; `/slicekit <command>` runs on the session's model. A change to the map reaches the default branch in a pull request, like any other change.

A file it cannot write with its model line alone is left as it is and named: one that is missing, one edited since slicekit wrote it, or one whose template changed in a kit upgrade that `slicekit update` has not written yet. A role the map names whose file the project's shape does not render (`designer` in a backend project) is named on stderr; the other files are written as usual.

## What it reads and writes

Reads the config, the kit's templates, the rendered files and their reference copies under `.slicekit/rendered/`. Writes the agent and command files whose model changed, and their reference copies. It commits nothing.

## Exit codes

| Exit | Meaning |
|---|---|
| 0 | the files are written, or `no change` |
| 1 | a file was left as it is, or a mapped role's file is not rendered for the project's shape; the reason is on stderr |
| 2 | bad usage, an unknown role or a value that is not a model ID |

## Example

```console
$ npx slicekit models apply
.claude/agents/reviewer.md inherit -> opus
.claude/commands/slicekit-plan.md none -> opus
$ npx slicekit models apply
no change
```

[Back to the guide](../README.md#pages)
