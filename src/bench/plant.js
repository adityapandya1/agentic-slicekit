// P9/S-65 (REQ-6.2, D-123, D-129): the defects a reviewer, auditor or ops benchmark task plants in a
// merged change, one per task or none, from a fixed list; and, in a fullstack project, the design
// rule a designer task breaks in a screen. A planter changes one line range of one file and returns
// the new text, or null when the file has nothing it can change. The choice is made by a seed, so
// the same task always gets the same defect.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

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

const TICK = '`';

// The words after which a slash opens a regular expression literal, not a division.
const REGEX_AFTER = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

// A copy of a JS or TS file with every comment and the inside of every string, template literal
// and regular expression literal replaced by spaces; line breaks, and the expressions inside a
// template literal's placeholders, are kept. The copy has the length of the file, so an offset into
// it is an offset into the file: a planter searches the copy and changes the file at the same place.
export function maskCode(text) {
  const out = text.split('');
  const n = text.length;
  const blank = (a, b) => {
    for (let k = a; k < b && k < n; k++) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
  };
  const holes = []; // the brace depth at which each open template placeholder started
  let depth = 0;
  let prev = ''; // the last code token: a word or one punctuation character
  let i = 0;
  if (text.startsWith('#!')) {
    i = text.indexOf('\n');
    if (i < 0) i = n;
    blank(0, i);
  }
  // Blanks the text of a template literal from k up to its closing backtick or its next
  // placeholder, and returns the offset after the backtick or after the placeholder's opening.
  const template = (k) => {
    const from = k;
    while (k < n && text[k] !== TICK && !(text[k] === '$' && text[k + 1] === '{')) k += text[k] === '\\' ? 2 : 1;
    blank(from, k);
    if (k < n && text[k] === '$') {
      holes.push(depth);
      prev = '{';
      return k + 2;
    }
    prev = 'a';
    return k + 1;
  };
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '/' && d === '/') {
      let e = text.indexOf('\n', i);
      if (e < 0) e = n;
      blank(i, e);
      i = e;
      continue;
    }
    if (c === '/' && d === '*') {
      let e = text.indexOf('*/', i + 2);
      e = e < 0 ? n : e + 2;
      blank(i, e);
      i = e;
      continue;
    }
    if (c === '"' || c === "'") {
      let k = i + 1;
      while (k < n && text[k] !== c && text[k] !== '\n') k += text[k] === '\\' ? 2 : 1;
      blank(i + 1, k);
      i = k + 1;
      prev = 'a';
      continue;
    }
    if (c === TICK) {
      i = template(i + 1);
      continue;
    }
    if (c === '}' && holes.length && holes[holes.length - 1] === depth) {
      holes.pop();
      i = template(i + 1);
      continue;
    }
    if (c === '/' && (prev === '' || /[(,=:[!&|?{};+\-*%<>~^}]/.test(prev) || REGEX_AFTER.has(prev))) {
      let k = i + 1;
      let inClass = false;
      while (k < n && text[k] !== '\n') {
        if (text[k] === '\\') { k += 2; continue; }
        if (text[k] === '[') inClass = true;
        else if (text[k] === ']') inClass = false;
        else if (text[k] === '/' && !inClass) break;
        k++;
      }
      blank(i + 1, k);
      i = k + 1;
      prev = 'a';
      continue;
    }
    if (/[\w$]/.test(c)) {
      let k = i;
      while (k < n && /[\w$]/.test(text[k])) k++;
      prev = text.slice(i, k);
      i = k;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') depth--;
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return out.join('');
}

// Whether the braces, brackets and parentheses of a masked file open and close in order.
function balanced(code) {
  const open = [];
  const pair = { ')': '(', ']': '[', '}': '{' };
  for (const ch of code) {
    if (ch === '(' || ch === '[' || ch === '{') open.push(ch);
    else if (pair[ch] && open.pop() !== pair[ch]) return false;
  }
  return open.length === 0;
}

// Whether a planted file still parses: a JS file through node --check on a temporary copy, any
// other code file by its braces, brackets and parentheses on the masked copy.
export function stillParses(rel, text) {
  if (!/\.(c|m)?js$/.test(rel)) return balanced(maskCode(text));
  const esm = rel.endsWith('.mjs') || (!rel.endsWith('.cjs') && /^\s*(import\s*[^\s(]|export\b)/m.test(maskCode(text)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slicekit-plant-'));
  try {
    const file = path.join(dir, esm ? 'planted.mjs' : 'planted.cjs');
    fs.writeFileSync(file, text);
    return spawnSync(process.execPath, ['--check', file], { stdio: 'ignore' }).status === 0;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The lines of a file beside the lines of its masked copy.
const masked = (text) => ({ lines: splitLines(text), code: splitLines(maskCode(text)) });

// The offset of the parenthesis that closes the one at offset `open` of a masked line, or -1.
function closing(code, open) {
  let depth = 0;
  for (let k = open; k < code.length; k++) {
    if (code[k] === '(') depth++;
    else if (code[k] === ')' && --depth === 0) return k;
  }
  return -1;
}

// The offsets of the parentheses around an if condition on a masked line, when the condition
// closes on that line and a block, a return or a throw follows it; else null.
function ifCondition(code, after = /^\s*(?:\{|return\b|throw\b)/, head = /^\s*(?:\}\s*else\s+)?if\s*\(/) {
  const m = head.exec(code);
  if (!m) return null;
  const open = m[0].length - 1;
  const close = closing(code, open);
  if (close < 0 || !after.test(code.slice(close + 1))) return null;
  return { open, close };
}

// Each planter returns { text, line } (line counted from 1) or null. The planters of D-123 search
// the masked copy of the file and change the file at the matched place.
const PLANTERS = {
  'off-by-one': (text) => {
    const { lines, code } = masked(text);
    const re = /\s(<=|>=|<|>)\s/;
    const i = code.findIndex((l) => re.test(l));
    if (i < 0) return null;
    const m = re.exec(code[i]);
    lines[i] = lines[i].slice(0, m.index) + ` ${SWAP[m[1]]} ` + lines[i].slice(m.index + m[0].length);
    return { text: lines.join('\n'), line: i + 1 };
  },
  'negated-condition': (text) => {
    const { lines, code } = masked(text);
    const i = code.findIndex((l) => ifCondition(l) !== null);
    if (i < 0) return null;
    const { open, close } = ifCondition(code[i]);
    lines[i] = lines[i].slice(0, open) + '(!(' + lines[i].slice(open + 1, close) + '))' + lines[i].slice(close + 1);
    return { text: lines.join('\n'), line: i + 1 };
  },
  'removed-check': (text) => {
    const { lines, code } = masked(text);
    const i = code.findIndex((l) => ifCondition(l, /^\s*(return|throw)\b.*;\s*$/, /^\s*if\s*\(/) !== null);
    if (i < 0) return null;
    lines.splice(i, 1);
    return { text: lines.join('\n'), line: i + 1 };
  },
  'swallowed-error': (text) => {
    const { lines, code } = masked(text);
    for (let i = 0; i < lines.length; i++) {
      if (!/\bcatch\s*(\([^)]*\))?\s*\{\s*$/.test(code[i])) continue;
      // The catch body ends at the line whose leading brace closes it, counted past nested blocks.
      let depth = 1;
      let end = -1;
      for (let k = i + 1; k < lines.length && end < 0; k++) {
        if (depth === 1 && /^\s*\}/.test(code[k])) { end = k; break; }
        for (const ch of code[k]) {
          if (ch === '{') depth++;
          else if (ch === '}') depth--;
          if (depth === 0) break;
        }
        if (depth <= 0) break;
      }
      // A body of only comment or blank lines is blank in the masked copy: skip it as empty (#242).
      if (end < 0 || code.slice(i + 1, end).every((l) => /^\s*$/.test(l))) continue;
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
// `files` with the one file changed and defect is { kind, file, line }; null when nothing can be
// planted. A defect of D-123 whose file no longer parses is not planted: the next file of that kind
// is tried, then the other kinds, and the task records none when every one fails.
export function plantDefect(files, seed, { kinds = DEFECTS, accept = isCode } = {}) {
  const pairs = plantable(files, kinds, accept);
  if (pairs.length === 0) return null;
  // The kind first, then the file, so each kind is as likely as the others.
  const usable = kinds.filter((k) => pairs.some(([kind]) => kind === k));
  const first = seed % usable.length;
  for (let a = 0; a < usable.length; a++) {
    const kind = usable[(first + a) % usable.length];
    const choices = pairs.filter(([k]) => k === kind);
    const start = Math.floor(seed / usable.length) % choices.length;
    for (let b = 0; b < choices.length; b++) {
      const [, file] = choices[(start + b) % choices.length];
      const planted = PLANTERS[kind](files[file]);
      if (DEFECTS.includes(kind) && !stillParses(file, planted.text)) continue;
      return { change: { ...files, [file]: planted.text }, defect: { kind, file, line: planted.line } };
    }
  }
  return null;
}
