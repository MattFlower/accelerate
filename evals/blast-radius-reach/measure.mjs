import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  ARM_NAMES, bootstrap, coChanges, exclude, extractTerms, mulberry32, parseLog,
  percentile, recallMetrics, sampleTargets,
} from './metrics.mjs';

const MAX_BUFFER = 256 * 1024 * 1024;
const GIT_READ_ONLY_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
const DEFAULT_HR = fileURLToPath(new URL('../../skills/human-review/scripts/human-review.mjs', import.meta.url));
const nulPaths = output => output.split('\0').filter(Boolean);
const sorted = paths => [...new Set(paths)].sort();

function git(repo, args, allowed = [0]) {
  const result = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', maxBuffer: MAX_BUFFER, env: GIT_READ_ONLY_ENV,
  });
  if (result.error) throw result.error;
  if (!allowed.includes(result.status)) {
    throw new Error(`git ${args[0]} failed (${result.signal ?? result.status}): ${result.stderr.trim()}`);
  }
  return result;
}

function fixShas(defects) {
  const fixes = new Set();
  for (const defect of defects) {
    const matches = (defect.adjudication ?? '').matchAll(
      /\bfixed in\s+([0-9a-f]{7,40}\b(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+|\s+)[0-9a-f]{7,40}\b)*)/gi,
    );
    for (const [, list] of matches) {
      for (const sha of list.match(/\b[0-9a-f]{7,40}\b/gi)) fixes.add(sha.toLowerCase());
    }
  }
  return fixes;
}

function resolves(repo, ref) {
  return git(repo, ['cat-file', '-e', '--', `${ref}^{commit}`], [0, 1, 128]).status === 0;
}

function scoreable(path, diff, headFiles) {
  return !diff.has(path) && headFiles.has(path) && !exclude(path);
}

function eligibility(repo, entry) {
  const { id, base, head, defects } = entry;
  const fixes = fixShas(defects);
  const record = { id, eligible: false, reason: null, '|D|': null, '|T|': null, '|T2|': null };
  const baseExists = resolves(repo, base);
  if (!baseExists || !resolves(repo, head)) {
    record.reason = baseExists ? 'unresolved_head' : 'unresolved_base';
    return { record };
  }
  const diff = new Set(nulPaths(git(repo, ['diff', '--name-only', '-z', '--no-renames', base, head, '--']).stdout));
  const T2 = sorted(defects.map(defect => defect.file).filter(file => !diff.has(file) && !exclude(file)));
  record['|D|'] = diff.size;
  record['|T2|'] = T2.length;
  for (const fix of fixes) {
    if (!resolves(repo, fix)) {
      record.reason = 'unresolved_fix';
      return { record };
    }
  }
  for (const fix of fixes) {
    if (git(repo, ['merge-base', '--is-ancestor', head, fix], [0, 1]).status === 1) {
      record.reason = 'fix_not_descendant';
      return { record };
    }
  }
  const headFiles = new Set(nulPaths(git(repo, ['ls-tree', '-r', '--name-only', '-z', head]).stdout));
  const commits = new Set();
  for (const fix of fixes) {
    const output = git(repo, ['rev-list', '--first-parent', '--no-merges', `${head}..${fix}`]).stdout;
    for (const commit of output.split('\n').filter(Boolean)) commits.add(commit);
  }
  const fixFiles = new Set();
  for (const commit of commits) {
    const output = git(repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--no-renames', commit]).stdout;
    for (const path of nulPaths(output)) fixFiles.add(path);
  }
  const T = sorted([...fixFiles].filter(path => scoreable(path, diff, headFiles)));
  record['|T|'] = T.length;
  record.eligible = T.length > 0;
  if (!record.eligible) record.reason = 'empty_T';
  return { record, entry, diff, headFiles, T, T2 };
}

function prospectivePath(path) {
  try {
    return realpathSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path) throw error;
    return join(prospectivePath(dirname(path)), basename(path));
  }
}

function outsideRepo(path, repo) {
  const canonical = prospectivePath(path);
  const rel = relative(repo, canonical);
  if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../'))) {
    throw new Error(`Output must be outside the read-only repository: ${path}`);
  }
  return canonical;
}

function collectArms(repo, out, hr, { entry, diff, headFiles, T, T2 }) {
  const { id, base, head } = entry;
  const key = encodeURIComponent(id);
  const caseName = ['', '.', '..'].includes(key) ? '%' + key : key;
  const caseDir = outsideRepo(join(out, 'hr', caseName), repo);
  mkdirSync(caseDir, { recursive: true });
  const scratch = mkdtempSync(join(caseDir, 'collect-'));
  execFileSync(process.execPath, [hr, 'collect', '--base', base, '--head', head,
    '--no-uncommitted', '--out', scratch], {
    cwd: repo, encoding: 'utf8', maxBuffer: MAX_BUFFER, env: GIT_READ_ONLY_ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const { blast } = JSON.parse(readFileSync(join(scratch, 'diff.json'), 'utf8'));
  const symbolNames = sorted(blast.symbols.map(symbol => symbol.name));
  const filter = paths => sorted([...paths].filter(path => scoreable(path, diff, headFiles)));
  const A = filter(blast.symbols.flatMap(symbol => symbol.outside.at.map(entry => entry.path)));

  const grepCache = new Map();
  function grep(term) {
    if (!grepCache.has(term)) {
      const prefix = `${head}:`;
      const output = git(repo, ['grep', '-l', '-z', '-w', '-F', '-e', term, head, '--'], [0, 1]).stdout;
      const paths = nulPaths(output).map(path => {
        if (!path.startsWith(prefix)) throw new Error(`Unexpected git grep path: ${path}`);
        return path.slice(prefix.length);
      });
      grepCache.set(term, [...new Set(paths.filter(path => !diff.has(path)))]);
    }
    return grepCache.get(term);
  }

  const A_all = filter(symbolNames.flatMap(grep));
  const partners = new Set();
  for (const path of diff) {
    const log = git(repo, ['--literal-pathspecs', 'log', '-n', '200', '--format=%x00',
      '--name-only', '--no-renames', '--full-diff', head, '--', path]).stdout;
    for (const partner of coChanges(parseLog(log), headFiles, diff)) partners.add(partner);
  }
  const B = filter(partners);
  const patch = git(repo, ['diff', '--no-renames', '-U0', base, head, '--']).stdout;
  const { terms, capped: termsCapped } = extractTerms(patch);
  const broadTerms = [];
  const proxyHits = new Set();
  for (const term of terms) {
    const paths = grep(term);
    if (paths.length > 30) broadTerms.push({ term, count: paths.length });
    else for (const path of paths) proxyHits.add(path);
  }
  const C = filter(proxyHits);
  const BC = sorted([...B, ...C]);
  const ABC = sorted([...A, ...BC]);
  return { id, arms: { A, A_all, B, C, BC, ABC }, T, T2, broadTerms, termsCapped,
    hrNotes: blast.notes, symbolNames };
}

function writeOutput(out, name, contents) {
  const temp = mkdtempSync(join(out, '.write-'));
  try {
    const file = join(temp, name);
    writeFileSync(file, contents);
    renameSync(file, join(out, name));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function writeJson(out, name, data) {
  writeOutput(out, name, JSON.stringify(data, null, 2) + '\n');
}

function run() {
  const { values } = parseArgs({
    options: Object.fromEntries(['repo', 'cases', 'split', 'stage', 'out', 'hr']
      .map(name => [name, { type: 'string' }])),
  });
  for (const name of ['repo', 'cases', 'split', 'stage', 'out']) {
    if (!values[name]) throw new Error(`Missing --${name}`);
  }
  if (!['eligibility', 'arms'].includes(values.stage)) throw new Error('Expected --stage eligibility or arms');
  const checkout = realpathSync(resolve(values.repo));
  const root = git(checkout, ['rev-parse', '--show-toplevel']).stdout.replace(/\n$/, '');
  const repo = realpathSync(root);
  const out = outsideRepo(resolve(values.out), repo);
  const cases = JSON.parse(readFileSync(values.cases, 'utf8')).cases.filter(entry => entry.split === values.split);
  const evaluated = cases.map(entry => eligibility(repo, entry));
  const eligible = evaluated.filter(({ record }) => record.eligible);
  mkdirSync(out, { recursive: true });
  if (values.stage === 'eligibility') {
    const records = evaluated.map(({ record }) => record);
    const sizes = records.map(record => record['|T|']).filter(size => size !== null);
    const reasons = new Map();
    for (const { eligible, reason } of records) {
      if (!eligible) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
    writeJson(out, 'eligibility.json', records);
    console.log(JSON.stringify({
      casesInSplit: cases.length,
      eligible: eligible.length,
      ineligibleByReason: Object.fromEntries(reasons),
      totalT: sizes.reduce((sum, size) => sum + size, 0),
      medianT: percentile(sizes, 0.5),
      casesWithT2: records.filter(record => record['|T2|'] > 0).length,
    }));
    return;
  }
  const hr = values.hr ? resolve(values.hr) : DEFAULT_HR;
  const rows = eligible.map(item => collectArms(repo, out, hr, item));
  const random = mulberry32(20261203);
  const arms = Object.fromEntries(ARM_NAMES.map(arm => [arm, recallMetrics(rows, arm)]));
  const differences = bootstrap(rows, random);
  writeOutput(out, 'arms.jsonl', rows.map(row => JSON.stringify(row) + '\n').join(''));
  writeJson(out, 'summary.json', { eligibleCases: rows.length, arms, differences });
  writeJson(out, 't-sample.json', sampleTargets(rows, random));
  console.table(arms);
  console.table(differences);
}

try {
  run();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
