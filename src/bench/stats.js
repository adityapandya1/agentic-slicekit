// P9/S-68 (REQ-6.6, D-118, D-126): the numbers of the benchmark report.
//
// wilson(passes, n)   the 95% Wilson score interval of a pass rate: { low, high }, both 0..1.
// passK(byTask)       pass^k: the share of tasks for which every trial passed.
// clearlyWorse(a, b)  a model is clearly worse than the best when its interval lies wholly below
//                     the best's: its high end is below the best's low end (D-126).

export const Z95 = 1.959963984540054;

export function wilson(passes, n, z = Z95) {
  if (!(n > 0)) return { low: 0, high: 1 };
  const p = passes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { low: Math.max(0, centre - half), high: Math.min(1, centre + half) };
}

// byTask: Map or object of task ID -> [passed, …]. -> { share, tasks, kMin, kMax }; share is null
// with no task.
export function passK(byTask) {
  const lists = byTask instanceof Map ? [...byTask.values()] : Object.values(byTask);
  const tasks = lists.filter((l) => l.length > 0);
  if (tasks.length === 0) return { share: null, tasks: 0, kMin: 0, kMax: 0 };
  const all = tasks.filter((l) => l.every(Boolean)).length;
  const ks = tasks.map((l) => l.length);
  return { share: all / tasks.length, tasks: tasks.length, kMin: Math.min(...ks), kMax: Math.max(...ks) };
}

export const clearlyWorse = (interval, best) => interval.high < best.low;

export const mean = (xs) => {
  const nums = xs.filter((x) => typeof x === 'number' && Number.isFinite(x));
  return nums.length === 0 ? null : nums.reduce((a, b) => a + b, 0) / nums.length;
};
