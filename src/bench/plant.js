// P9/S-65 (REQ-6.2, D-123, D-129): the defects a reviewer, auditor or ops benchmark task plants in a
// merged change, one per task or none, from a fixed list; and, in a fullstack project, the design
// rule a designer task breaks in a screen. A planter changes one line range of one file and returns
// the new text, or null when the file has nothing it can change. The choice is made by a seed, so
// the same task always gets the same defect.

// D-123: a boundary off by one, a negated condition, a removed check, a swallowed error.
export const DEFECTS = ['off-by-one', 'negated-condition', 'removed-check', 'swallowed-error'];

// D-129: a screen with one of the team's design rules broken. The rule the kit can break in any
// screen's source: every image and icon button has a text label.
export const DESIGN_BREAKS = ['removed-label'];

const CODE = /\.(c|m)?(j|t)sx?$/;
const SCREEN = /\.(html|jsx|tsx|vue|svelte)$/;
export const isCode = (rel) => CODE.test(rel);
export const isScreen = (rel) => SCREEN.test(rel);

// A 32-bit FNV-1a hash of a string: the seed recorded with a task.
export function seedOf(text) {
  let h = 0x811c9dc5;
  for (const ch of String(text)) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

const splitLines = (text) => text.split('\n');
const lineOf = (lines, test) => lines.findIndex((l) => !/^\s*(\/\/|\*|\/\*)/.test(l) && test(l));

const SWAP = { '<': '<=', '<=': '<', '>': '>=', '>=': '>' };

// Each planter returns { text, line } (line counted from 1) or null.
const PLANTERS = {
  'off-by-one': (text) => {
    const lines = splitLines(text);
    const re = /\s(<=|>=|<|>)\s/;
    const i = lineOf(lines, (l) => re.test(l));
    if (i < 0) return null;
    lines[i] = lines[i].replace(re, (m, op) => ` ${SWAP[op]} `);
    return { text: lines.join('\n'), line: i + 1 };
  },
  'negated-condition': (text) => {
    const lines = splitLines(text);
    const re = /^(\s*(?:\}\s*else\s+)?if\s*)\((.+)\)(\s*(?:\{|return\b|throw\b).*)$/;
    const i = lineOf(lines, (l) => re.test(l));
    if (i < 0) return null;
    lines[i] = lines[i].replace(re, (m, head, cond, rest) => `${head}(!(${cond}))${rest}`);
    return { text: lines.join('\n'), line: i + 1 };
  },
  'removed-check': (text) => {
    const lines = splitLines(text);
    const i = lineOf(lines, (l) => /^\s*if\s*\(.+\)\s*(return|throw)\b.*;\s*$/.test(l));
    if (i < 0) return null;
    lines.splice(i, 1);
    return { text: lines.join('\n'), line: i + 1 };
  },
  'swallowed-error': (text) => {
    const lines = splitLines(text);
    for (let i = 0; i < lines.length; i++) {
      if (!/\bcatch\s*(\([^)]*\))?\s*\{\s*$/.test(lines[i])) continue;
      const end = lines.findIndex((l, k) => k > i && /^\s*\}/.test(l));
      if (end < 0 || end === i + 1) continue;
      lines.splice(i + 1, end - i - 1);
      return { text: lines.join('\n'), line: i + 1 };
    }
    return null;
  },
  'removed-label': (text) => {
    const lines = splitLines(text);
    const re = /\s(alt|aria-label)=("[^"]*"|'[^']*'|\{[^}]*\})/;
    const i = lineOf(lines, (l) => re.test(l));
    if (i < 0) return null;
    lines[i] = lines[i].replace(re, '');
    return { text: lines.join('\n'), line: i + 1 };
  },
};

// The [kind, file] pairs `kinds` can plant in `files` ({ <path>: <text> }), in a fixed order.
export function plantable(files, kinds = DEFECTS, accept = isCode) {
  const out = [];
  for (const kind of kinds) {
    for (const rel of Object.keys(files).sort()) {
      if (accept(rel) && PLANTERS[kind](files[rel]) !== null) out.push([kind, rel]);
    }
  }
  return out;
}

// One defect chosen by `seed` among the pairs `plantable` gives: { change, defect }, where change is
// `files` with the one file changed and defect is { kind, file, line }; null when nothing can be planted.
export function plantDefect(files, seed, { kinds = DEFECTS, accept = isCode } = {}) {
  const pairs = plantable(files, kinds, accept);
  if (pairs.length === 0) return null;
  // The kind first, then the file, so each kind is as likely as the others.
  const usable = kinds.filter((k) => pairs.some(([kind]) => kind === k));
  const kind = usable[seed % usable.length];
  const choices = pairs.filter(([k]) => k === kind);
  const [, file] = choices[Math.floor(seed / usable.length) % choices.length];
  const planted = PLANTERS[kind](files[file]);
  return { change: { ...files, [file]: planted.text }, defect: { kind, file, line: planted.line } };
}
