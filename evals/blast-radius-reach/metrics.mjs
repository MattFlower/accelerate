const LOCKFILES = new Set([
  'bun.lockb', 'bun.lock', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'go.sum',
]);

export function isNoise(path) {
  return /(^|\/)(__snapshots__|goldens?)\//.test(path)
    || /\.(snap|golden|lock|min\.js|min\.css|map)$/.test(path)
    || /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|go\.sum)$/.test(path)
    || /(^|\/)(CHANGELOG|CHANGES|HISTORY|RELEASES?|NEWS)(\.(md|markdown|txt|rst|adoc))?$/i.test(path);
}

export function exclude(path) {
  const basename = path.split('/').at(-1);
  return /(^|\/)(test|tests|__tests__|spec)(\/|$)/.test(path)
    || /\.(test|spec)\.|_test\./.test(basename)
    || path.endsWith('.md') || path.startsWith('evals/')
    || LOCKFILES.has(basename) || isNoise(path);
}

const STOP_WORDS = new Set(`
  abstract arguments Array ArrayBuffer async await begin bigint bind Boolean boolean break byte
  bytes callable case catch chan class clear close complex console const constructor continue debugger
  declare default defer def defined delete dict do each elif else end ensure enum Error eval except
  export extends false False filter final finally float for from frozenset func function getattr
  global globals goto Hash hasattr implements import include Infinity instanceof interface isfinite
  isinstance issubclass iter JSON lambda length list locals make Map map match Math memoryview module
  namespace native never next None nonlocal null Number number object Object open override package
  panic parseFloat parseInt pass print println private Promise property protected prototype public puts
  raise range readonly real recover redo Reflect RegExp require rescue retry return reversed rune
  satisfies select self Self Set set setattr slice sorted static str String string struct super switch
  Symbol symbol synchronized then this throw throws transient true True try tuple type typeof uint
  undefined unless unknown until using valueOf var void volatile WeakMap WeakSet when while with yield
  __init__ __name__ __main__ elsif import_meta require_relative dataclass NotImplemented
  AssertionError Exception KeyError RuntimeError TypeError ValueError enumerate format round
  zip assert bytearray bool del char int64 int32 int16 int8 uint64 uint32
  uint16 uint8 float32 float64 complex64 complex128 uintptr iota imag copy append
  Partial Required Readonly Record Pick Omit Exclude Extract NonNullable Parameters ReturnType
`.trim().split(/\s+/));

export function extractTerms(diff, limit = 400) {
  const terms = new Set();
  let inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) inHunk = false;
    if (line.startsWith('@@ ')) inHunk = true;
    if (!inHunk || !/^[+-]/.test(line)) continue;
    const matches = [];
    for (const match of line.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) {
      if (match[0].length >= 4 && !STOP_WORDS.has(match[0])) {
        matches.push([match.index, match[0]]);
      }
    }
    for (const match of line.matchAll(/(["'`])((?:\\[^\r\n]|(?!\1)[^\\\r\n])*)\1/g)) {
      const literal = match[2];
      if (literal.length >= 3 && literal.length <= 80 && /\p{L}/u.test(literal)) {
        matches.push([match.index, literal]);
      }
    }
    matches.sort(([a], [b]) => a - b);
    for (const [, term] of matches) {
      if (terms.has(term)) continue;
      if (terms.size === limit) return { terms: [...terms], capped: true };
      terms.add(term);
    }
  }
  return { terms: [...terms], capped: false };
}

// Git C-quotes names with control characters, backslashes or double quotes.
function unquotePath(line) {
  if (!line.startsWith('"')) return line;
  const escapes = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  const bytes = [];
  for (const part of line.slice(1, -1).matchAll(/\\([0-7]{3}|.)|([^\\]+)/g)) {
    if (part[2]) {
      for (const byte of Buffer.from(part[2])) bytes.push(byte);
    } else {
      bytes.push(escapes[part[1]] ?? Number.parseInt(part[1], 8));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

export function parseLog(log) {
  return log.split('\0').slice(1).map(chunk =>
    new Set(chunk.split('\n').filter(Boolean).map(unquotePath)));
}

export function coChanges(commits, headFiles, diffFiles) {
  const retained = commits.filter(commit => commit.size <= 50);
  const counts = new Map();
  for (const commit of retained) {
    for (const path of commit) {
      if (headFiles.has(path) && !diffFiles.has(path) && !isNoise(path)) {
        counts.set(path, (counts.get(path) ?? 0) + 1);
      }
    }
  }
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 10)
    .filter(([, count]) => count >= 3 && count / retained.length >= 0.3)
    .map(([path]) => path);
}

export const ARM_NAMES = ['A', 'A_all', 'B', 'C', 'BC', 'ABC'];
export const COMPARISONS = ['BC', 'B', 'C', 'A_all', 'ABC'];

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

export function percentile(values, fraction) {
  if (!values.length) return null;
  const ordered = [...values].sort((a, b) => a - b);
  const index = (ordered.length - 1) * fraction;
  const lower = Math.floor(index);
  return ordered[lower] + (ordered[Math.ceil(index)] - ordered[lower]) * (index - lower);
}

function hits(paths, targets) {
  return targets.reduce((total, path) => total + Number(paths.has(path)), 0);
}

export function recallMetrics(rows, arm) {
  let totalHits = 0;
  let totalTargets = 0;
  let totalListed = 0;
  const recalls = [];
  const secondaryRecalls = [];
  const sizes = [];
  for (const row of rows) {
    const paths = new Set(row.arms[arm]);
    const matched = hits(paths, row.T);
    totalHits += matched;
    totalTargets += row.T.length;
    totalListed += paths.size;
    recalls.push(matched / row.T.length);
    if (row.T2.length) secondaryRecalls.push(hits(paths, row.T2) / row.T2.length);
    sizes.push(paths.size);
  }
  return {
    macroRecall: mean(recalls),
    microRecall: totalTargets ? totalHits / totalTargets : null,
    macroRecallT2: mean(secondaryRecalls),
    medianSize: percentile(sizes, 0.5),
    p90Size: percentile(sizes, 0.9),
    yield: totalListed ? 10 * totalHits / totalListed : null,
  };
}

export function mulberry32(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) >>> 0;
    let value = Math.imul(seed ^ (seed >>> 15), seed | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function bootstrap(rows, random = mulberry32(20261203), resamples = 10_000) {
  const differences = rows.map(row => {
    const baseline = hits(new Set(row.arms.A), row.T);
    return COMPARISONS.map(arm => (hits(new Set(row.arms[arm]), row.T) - baseline) / row.T.length);
  });
  const draws = COMPARISONS.map(() => []);
  for (let sample = 0; sample < resamples && rows.length; sample++) {
    const totals = COMPARISONS.map(() => 0);
    for (let i = 0; i < rows.length; i++) {
      const selected = differences[Math.floor(random() * rows.length)];
      selected.forEach((value, index) => { totals[index] += value; });
    }
    totals.forEach((total, index) => draws[index].push(total / rows.length));
  }
  return Object.fromEntries(COMPARISONS.map((arm, index) => [`${arm}−A`, {
    difference: mean(differences.map(row => row[index])),
    ci95: rows.length ? [percentile(draws[index], 0.025), percentile(draws[index], 0.975)] : null,
  }]));
}

export function sampleTargets(rows, random, limit = 10) {
  const pairs = rows.flatMap(row => row.T.map(file => ({ id: row.id, file })));
  const size = Math.min(limit, pairs.length);
  for (let i = 0; i < size; i++) {
    const selected = i + Math.floor(random() * (pairs.length - i));
    [pairs[i], pairs[selected]] = [pairs[selected], pairs[i]];
  }
  return pairs.slice(0, size);
}
