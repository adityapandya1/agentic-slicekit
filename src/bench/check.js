// P9/S-69 (C-7, REQ-6.8, D-112, D-117): the new-model check. A model the models API lists is new
// when no row of <docsRoot>/benchmark/report.md holds it: no scored trial of it is in any run file,
// which is what the report is made from. A new model runs on the confirmed tasks with each agent's
// current model from the `models` map, so the report compares them on the same tasks. The check
// sets no model; a person does, in a pull request.
import { readRuns } from './report.js';

// The full model IDs with a row in the report: the models of the scored trials of every run file,
// as src/bench/report.js counts them.
export function reportedModels(root, cfg) {
  const out = new Set();
  for (const { record } of readRuns(root, cfg).files) {
    for (const t of record.trials) if (t && t.score && typeof t.score === 'object' && t.agent && t.model && t.task) out.add(t.model);
  }
  return out;
}

// The listed models with no row in the report, in the listing's order.
export function newModels(listed, reported) {
  return [...new Set(listed)].filter((id) => !reported.has(id));
}

// The current model of each agent that has a confirmed task, from the `models` map, without repeats.
export function currentModels(cfg, tasks) {
  const agents = [...new Set(tasks.map((t) => t.agent))];
  return [...new Set(agents.map((a) => cfg.models?.[a]).filter((m) => typeof m === 'string' && m !== ''))];
}

// The models a check runs: the new ones, then each current model not already among them.
export function checkModels(fresh, current) {
  return [...new Set([...fresh, ...current])];
}
