import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { diffSnapshots, git, primarySlices, readSnapshot, resolveCommit } from './extract.mjs';

function options(args) {
  const values = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i];
    const value = args[i + 1];
    if (!/^--(?:repo|cases|split|out|recent|tip)$/.test(name) || !value || value.startsWith('--') || values.has(name)) {
      throw new Error(`Invalid argument ${name}`);
    }
    values.set(name, value);
  }
  const get = name => values.get('--' + name);
  const recent = get('recent');
  if (!get('repo') || !get('out') || (recent
    ? !get('tip') || get('cases') || get('split') || !/^\d+$/.test(recent) || !Number.isSafeInteger(Number(recent)) || Number(recent) < 1
    : !get('cases') || !get('split') || get('tip'))) {
    throw new Error('Expected --repo <clone> --out <dir> and either --cases <file> --split <split> or --recent <N> --tip <sha>');
  }
  return { repo: realpathSync(get('repo')), out: resolve(get('out')), file: get('cases'), split: get('split'), recent, tip: get('tip') };
}

function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path) throw error;
    return join(canonicalPath(dirname(path)), relative(dirname(path), path));
  }
}

function checkOutput(repo, out) {
  const fromRepo = relative(repo, canonicalPath(out));
  if (!fromRepo || (fromRepo !== '..' && !fromRepo.startsWith('..' + sep) && !isAbsolute(fromRepo))) {
    throw new Error('Output directory must be outside the target clone');
  }
}

function loadCases({ repo, file, split, recent, tip }) {
  if (recent) {
    const sha = resolveCommit(repo, tip);
    const log = git(repo, ['rev-list', '--first-parent', '-n', recent, '--format=%s', sha, '--']).toString();
    return Array.from(log.matchAll(/^commit ([a-f0-9]+)\r?\n([^\r\n]*)/gm), ([, head, subject]) => ({
      id: 'commit-' + head.slice(0, 7), base: head + '^1', head,
      pr: prNumber(subject.match(/\(#(\d+)\)\s*$/)), fixes: []
    }));
  }
  const { cases } = JSON.parse(readFileSync(file, 'utf8'));
  return cases.filter(item => item.split === split).map(({ id, base, head, source, defects }) => {
    const fixes = new Set();
    for (const { adjudication } of defects) {
      for (const [phrase] of (adjudication ?? '').matchAll(/\bfixed in\s+[a-f0-9]{7,40}\b(?:(?:\s*[,/]\s*(?:and\s+)?|\s+and\s+|\s+)[a-f0-9]{7,40}\b)*/gi)) {
        for (const [sha] of phrase.slice(8).matchAll(/\b[a-f0-9]{7,40}\b/gi)) fixes.add(sha.toLowerCase());
      }
    }
    return { id, base, head, pr: prNumber(source.match(/\bpr #(\d+)/i)), fixes: [...fixes] };
  });
}

const prNumber = match => match ? Number(match[1]) : null;
const identity = ({ slice, key }) => JSON.stringify([slice, key]);

function measure(repo, cases) {
  const snapshots = new Map();
  const revisions = new Map();

  function commit(rev) {
    if (!revisions.has(rev)) revisions.set(rev, resolveCommit(repo, rev));
    return revisions.get(rev);
  }

  function snapshot(sha) {
    if (!snapshots.has(sha)) snapshots.set(sha, readSnapshot(repo, sha));
    return snapshots.get(sha);
  }

  return cases.map(({ id, pr, base, head, fixes }) => {
    const row = { id, pr, base, head, ok: false, reason: null, entries: [], exports: [], exportsMoves: 0,
      notChecked: [], fixTouchesProperty: null, fixSameKey: null };
    let headSha;
    try {
      const baseSha = commit(base);
      headSha = commit(head);
      Object.assign(row, diffSnapshots(snapshot(baseSha), snapshot(headSha)), { ok: true });
    } catch (error) {
      row.reason = error.message;
      return row;
    }
    if (!fixes.length) return row;

    try {
      const fixShas = new Set(fixes.map(commit));
      for (const sha of fixShas) {
        if (git(repo, ['merge-base', '--is-ancestor', headSha, sha], undefined, { allowStatusOne: true }) === null) return row;
      }
      const fixKeys = new Set();
      for (const sha of fixShas) {
        const { entries } = diffSnapshots(snapshot(headSha), snapshot(sha), { includeExports: false });
        for (const entry of entries) fixKeys.add(identity(entry));
      }
      row.fixTouchesProperty = fixKeys.size > 0;
      row.fixSameKey = row.entries.some(entry => fixKeys.has(identity(entry)));
    } catch {
      // An unresolved or unreadable fix leaves the P3 fields null.
    }
    return row;
  });
}

function rate(n, nonEmpty) {
  if (!n) return { nonEmpty, rate: null, wilson95: [null, null] };
  const p = nonEmpty / n;
  const z = 1.959964;
  const denominator = 1 + z ** 2 / n;
  const center = (p + z ** 2 / (2 * n)) / denominator;
  const radius = z * Math.sqrt(p * (1 - p) / n + z ** 2 / (4 * n ** 2)) / denominator;
  return { nonEmpty, rate: p, wilson95: [nonEmpty === 0 ? 0 : center - radius, nonEmpty === n ? 1 : center + radius] };
}

function quantile(sorted, p) {
  if (!sorted.length) return null;
  const rank = p * (sorted.length - 1);
  const lower = Math.floor(rank);
  return sorted[lower] + (rank - lower) * (sorted[Math.ceil(rank)] - sorted[lower]);
}

function summarize(rows) {
  const ok = rows.filter(row => row.ok);
  const counts = ok.map(row => row.entries.length).filter(Boolean).sort((a, b) => a - b);
  const prs = new Map();
  for (const row of ok) {
    const unit = row.pr ?? row;
    prs.set(unit, Boolean(prs.get(unit) || row.entries.length));
  }
  return {
    n: ok.length, ...rate(ok.length, counts.length),
    perPr: { units: prs.size, ...rate(prs.size, [...prs.values()].filter(Boolean).length) },
    perSlice: Object.fromEntries(primarySlices.map(slice => [slice, ok.filter(row => row.entries.some(entry => entry.slice === slice)).length])),
    entriesPerNonEmptyCase: { median: quantile(counts, 0.5), p90: quantile(counts, 0.9) },
    exports: {
      cases: ok.filter(row => row.exports.length).length,
      moves: ok.reduce((total, row) => total + row.exportsMoves, 0)
    },
    p3: {
      validFix: ok.filter(row => row.fixTouchesProperty !== null).length,
      fixTouchesProperty: ok.filter(row => row.fixTouchesProperty).length,
      fixSameKey: ok.filter(row => row.fixSameKey).length
    },
    notChecked: Object.fromEntries([...primarySlices, 'exports'].map(slice => [slice, ok.filter(row => row.notChecked.includes(slice)).length]))
  };
}

function mulberry32(a) {
  return function () {
    a |= 0;
    a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

function sample(rows) {
  const population = rows.filter(row => row.ok).flatMap(({ id, base, head, entries }) =>
    entries.map(entry => ({ caseId: id, base, head, entry })));
  const random = mulberry32(20261204);
  const size = Math.min(10, population.length);
  for (let i = 0; i < size; i++) {
    const j = i + Math.floor(random() * (population.length - i));
    [population[i], population[j]] = [population[j], population[i]];
  }
  return population.slice(0, size);
}

function main() {
  const opts = options(process.argv.slice(2));
  checkOutput(opts.repo, opts.out);
  const rows = measure(opts.repo, loadCases(opts));
  const json = value => JSON.stringify(value, null, 2) + '\n';
  const summary = json(summarize(rows));
  mkdirSync(opts.out, { recursive: true });
  checkOutput(opts.repo, opts.out);
  const staging = mkdtempSync(join(opts.out, '.property-diff-'));
  try {
    const files = {
      'blocks.jsonl': rows.map(row => JSON.stringify(row) + '\n').join(''),
      'summary.json': summary,
      'sample.json': json(sample(rows))
    };
    for (const [name, data] of Object.entries(files)) writeFileSync(join(staging, name), data);
    for (const name of Object.keys(files)) renameSync(join(staging, name), join(opts.out, name));
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  process.stdout.write(summary);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
