import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  bootstrap, coChanges, exclude, extractTerms, isNoise, mulberry32,
  parseLog, recallMetrics, sampleTargets,
} from './metrics.mjs';

test('exclusions distinguish scoring exclusions from MergeAtlas noise', () => {
  for (const path of [
    'test/a.js', 'src/tests/a.js', '__tests__/a.js', 'src/spec/a.js', 'src/a.test.js',
    'src/a.spec.py', 'src/a_test.go', 'README.md', 'evals/a.js', 'src/bun.lockb',
    'src/yarn.lock', '__snapshots__/data', 'goldens/data', 'golden/data', 'a.snap',
    'a.golden', 'a.lock', 'a.min.js', 'a.min.css', 'a.map', 'npm-shrinkwrap.json',
    'package-lock.json', 'pnpm-lock.yaml', 'go.sum', 'src/ReleaseS.TXT', 'HISTORY',
  ]) assert.equal(exclude(path), true, path);
  for (const path of ['contest/a.js', 'nested/evals/a.js', 'src/tester.js', 'package.json']) {
    assert.equal(exclude(path), false, path);
  }
  assert.equal(isNoise('tests/example.js'), false);
  assert.equal(isNoise('README.md'), false);
});

test('terms follow diff and source order, deduplicate and cap unique terms', () => {
  const patch = [
    'diff --git a/ignored b/ignored', '--- a/ignored', '+++ b/ignored',
    '@@ -1 +1,3 @@ label', '-const oldName = "alpha beta";',
    '+return Promise.resolve(newName, \'123\', `live-mode`, "alpha beta");',
    '+  ++anotherName;', '+++validName;', ' unchangedContext',
    'diff --git a/ignored b/ignored', '--- a/headerOnly', '+++ b/headerOnly',
  ].join('\n');
  assert.deepEqual(extractTerms(patch), {
    terms: ['oldName', 'alpha beta', 'alpha', 'beta', 'resolve', 'newName', 'live-mode',
      'live', 'mode', 'anotherName', 'validName'],
    capped: false,
  });
  assert.deepEqual(extractTerms(patch, 2), { terms: ['oldName', 'alpha beta'], capped: true });
});

test('co-change drops large commits, uses the retained denominator and preserves first-seen ties', () => {
  const parsed = parseLog('preamble\0\nchanged\nz-last\na-first\na-first\nREADME.md\nnoise.snap\n"tab\\tfile"\n'
    + '\0\nchanged\nz-last\na-first\nREADME.md\nnoise.snap\n'
    + '\0\nchanged\nz-last\na-first\nREADME.md\nnoise.snap\n');
  assert.ok(parsed[0].has('tab\tfile'));
  assert.equal(parsed[0].size, 6);
  const large = new Set(Array.from({ length: 51 }, (_, i) => String(i)));
  const head = new Set(['changed', 'a-first', 'z-last', 'README.md', 'noise.snap']);
  const diff = new Set(['changed']);
  assert.deepEqual(coChanges([...parsed, large, ...Array(7).fill(new Set(['changed']))], head, diff),
    ['z-last', 'a-first', 'README.md']);
  assert.deepEqual(coChanges([...parsed, ...Array(8).fill(new Set(['changed']))], head, diff), []);
  const tied = new Set(Array.from({ length: 11 }, (_, i) => `file-${i}`));
  assert.deepEqual(coChanges([tied, tied, tied], tied, diff), [...tied].slice(0, 10));
});

test('recall, yield, percentile sizes and paired bootstrap', () => {
  const rows = [
    { id: 'one', T: ['a', 'b'], T2: ['c'], arms: { A: ['a'], B: ['a', 'b', 'c'] } },
    { id: 'two', T: ['d'], T2: [], arms: { A: [], B: ['d'] } },
  ];
  for (const { arms } of rows) Object.assign(arms, { C: arms.B, BC: arms.B, A_all: arms.A, ABC: arms.B });
  assert.deepEqual(recallMetrics(rows, 'A'), {
    macroRecall: 0.25, microRecall: 1 / 3, macroRecallT2: 0, medianSize: 0.5, p90Size: 0.9, yield: 10,
  });
  assert.deepEqual(recallMetrics(rows, 'B'), {
    macroRecall: 1, microRecall: 1, macroRecallT2: 1, medianSize: 2, p90Size: 2.8, yield: 7.5,
  });
  const result = bootstrap(rows);
  assert.deepEqual(result['BC−A'], { difference: 0.75, ci95: [0.5, 1] });
  assert.deepEqual(result['A_all−A'], { difference: 0, ci95: [0, 0] });
  assert.deepEqual(bootstrap(rows), result);
  assert.deepEqual(bootstrap([])['BC−A'], { difference: null, ci95: null });
  const pairs = sampleTargets(rows, mulberry32(20261203));
  assert.equal(pairs.length, 3);
  assert.equal(new Set(pairs.map(pair => pair.file)).size, 3);
  assert.deepEqual(sampleTargets(rows, mulberry32(20261203)), pairs);
});

test('both stages on a throwaway Git repository with a fake Human Review collector', t => {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'blast-reach-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = join(temp, 'repo');
  const out = join(temp, 'out');
  const cli = fileURLToPath(new URL('./measure.mjs', import.meta.url));
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const file = (name, content) => writeFileSync(join(repo, name), content);
  function commit(message) {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  }
  git('init', '-q');
  for (let i = 1; i <= 3; i++) {
    file('change.js', `export function routeWidget() { return ${i}; }\n`);
    file('partner.js', `export const partner = routeWidget(${i});\n`);
    if (i === 1) {
      file('other:use.js', 'routeWidget();\n');
      file('tests.txt', 'routeWidget();\n');
      for (let j = 0; j < 31; j++) file(`broad-${j}.md`, 'widespread\n');
    }
    commit(`history ${i}`);
  }
  const base = git('rev-parse', 'HEAD');
  file('change.js', 'export function routeWidget() { return "widespread"; }\n');
  const head = commit('PR head');
  file('partner.js', 'export const partner = routeWidget(4);\n');
  file('new.js', 'new after head\n');
  const fix = commit('fix');
  const cases = join(temp, 'cases.json');
  const makeCase = (id, changes = {}) => ({
    id, base, head, split: 'test', defects: [{ file: 'partner.js', adjudication: `fixed in ${fix.slice(0, 10)}` },
      { file: 'not-at-head.js', adjudication: 'unresolved' }], ...changes,
  });
  writeFileSync(cases, JSON.stringify({ cases: [
    makeCase('one'), makeCase('ignored', { split: 'train' }), makeCase('empty', { defects: [] }),
    makeCase('bad-base', { base: 'deadbeef' }),
    makeCase('bad-fix', { defects: [{ file: 'partner.js', adjudication: `fixed in ${fix}, deadbeef` }] }),
    makeCase('too-early', { defects: [{ file: 'partner.js', adjudication: `fixed in ${base}` }] }),
  ] }));
  const fake = join(temp, 'fake-hr.mjs');
  writeFileSync(fake, `
    import assert from 'node:assert/strict';
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const args = process.argv.slice(2);
    assert.deepEqual(args.slice(0, -1), ['collect', '--base', '${base}', '--head', '${head}', '--no-uncommitted', '--out']);
    assert.equal(process.cwd(), ${JSON.stringify(repo)});
    writeFileSync(join(args.at(-1), 'diff.json'), JSON.stringify({ blast: {
      symbols: [{ name: 'routeWidget', outside: { at: [{ path: 'partner.js' }, { path: 'change.js' }] },
        inChange: { at: [{ path: 'other:use.js' }] } }],
      notes: ['fixture note'],
    } }));
  `);
  const run = (stage, hr, output = out) => execFileSync(process.execPath,
    [cli, '--repo', repo, '--cases', cases, '--split', 'test', '--stage', stage, '--out', output, ...(hr ? ['--hr', hr] : [])],
    { encoding: 'utf8' });
  const read = (name, output = out) => JSON.parse(readFileSync(join(output, name), 'utf8'));
  assert.deepEqual(JSON.parse(run('eligibility', join(temp, 'missing.mjs'))), {
    casesInSplit: 5, eligible: 1,
    ineligibleByReason: { empty_T: 1, unresolved_base: 1, unresolved_fix: 1, fix_not_descendant: 1 },
    totalT: 1, medianT: 0.5, casesWithT2: 3,
  });
  assert.deepEqual(read('eligibility.json')[0], {
    id: 'one', eligible: true, reason: null, '|D|': 1, '|T|': 1, '|T2|': 2,
  });
  assert.throws(() => read('arms.jsonl'), { code: 'ENOENT' });
  assert.match(run('arms', fake), /macroRecall/);
  const row = read('arms.jsonl');
  assert.deepEqual(row.T, ['partner.js']);
  assert.deepEqual(row.T2, ['not-at-head.js', 'partner.js']);
  assert.deepEqual(row.arms, {
    A: ['partner.js'], A_all: ['other:use.js', 'partner.js', 'tests.txt'], B: ['partner.js'],
    C: ['other:use.js', 'partner.js', 'tests.txt'], BC: ['other:use.js', 'partner.js', 'tests.txt'],
    ABC: ['other:use.js', 'partner.js', 'tests.txt'],
  });
  assert.deepEqual(row.hrNotes, ['fixture note']);
  assert.deepEqual(row.symbolNames, ['routeWidget']);
  assert.deepEqual(row.broadTerms, [{ term: 'widespread', count: 31 }]);
  assert.equal(row.termsCapped, false);
  assert.equal(read('summary.json').arms.A.macroRecall, 1);
  assert.deepEqual(read('t-sample.json'), [{ id: 'one', file: 'partner.js' }]);
  const rerunOut = join(temp, 'rerun');
  run('arms', fake, rerunOut);
  for (const name of ['arms.jsonl', 'summary.json', 't-sample.json']) {
    assert.equal(readFileSync(join(out, name), 'utf8'), readFileSync(join(rerunOut, name), 'utf8'));
  }
  if (process.env.BLAST_REACH_TEST_REAL_HR === '1') {
    const realOut = join(temp, 'real-hr');
    run('arms', undefined, realOut);
    assert.ok(read('arms.jsonl', realOut).arms.A.includes('partner.js'));
  }
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-parse', 'HEAD'), fix);
});
