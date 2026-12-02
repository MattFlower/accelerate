import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { addedLines, main, parkDecision } from '../colocated-report.mjs';
import { keyFor, secretsForAuth, targetOf } from '../judge.mjs';

const targets = ['codex:judge-a', 'claude:judge-b'];

function finding(file, line, severity = 'major') {
  return {
    file, line, title: 'Discard stale cache entry', failure_scenario: 'Invalidation leaves stale values',
    detail: 'A stale value persists.', suggestion: 'Invalidate the entry.', severity,
    security: false, category: 'correctness', confidence: 1, introduced_by_diff: true,
  };
}

const defect = (file, start, end = start) => ({ file, lines: [start, end], summary: 'Stale entry', required: true });

function fixture(t, defects, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qr-colocated-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  const cache = join(dir, 'cache');
  const cases = join(dir, 'cases.json');
  const out = join(dir, 'report.json');
  mkdirSync(repo);
  mkdirSync(cache);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = message => {
    git('add', '--all');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false',
      'commit', '--no-verify', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init');

  writeFileSync(join(repo, 'unchanged.js'), 'same\n');
  writeFileSync(join(repo, 'deleted.js'), 'keep\nremove\n');
  writeFileSync(join(repo, 'multi.js'), 'anchor\n');
  const base = commit('base');
  writeFileSync(join(repo, 'single.js'), 'one\n');
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src/a.ts'), 'one\n');
  writeFileSync(join(repo, 'multi.js'), 'added before\nanchor\nadded after\nalso added\n');
  writeFileSync(join(repo, 'deleted.js'), 'keep\n');
  const head = commit('head');
  const item = { id: 'case', kind: 'real', defects, base, head, ...overrides };
  writeFileSync(cases, JSON.stringify({ cases: [item] }));
  return {
    trial(sample, findings, runtime = 'codex') {
      return { caseId: item.id, runtime, sample, status: 'ok', findings };
    },
    cache(trial, judgeIndex, ids) {
      const judge = targetOf(targets[judgeIndex]);
      const matches = ids.map((id, i) => ({ gold: `G${i + 1}`, finding: id, confidence: 1, reason: 'fixture' }));
      const key = keyFor(judge, item, trial.findings, secretsForAuth(false));
      writeFileSync(join(cache, key + '.json'), JSON.stringify({ matches, judge, cost: null }));
    },
    report(trials, ...options) {
      writeFileSync(join(dir, 'trials.jsonl'), trials.map(trial => JSON.stringify(trial)).join('\n') + '\n');
      const report = main([
        '--trials', dir, '--cases', cases, '--judge', targets[0], '--judge', targets[1],
        '--cache', cache, '--limitless', repo, '--out', out, ...options,
      ]);
      assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), report);
      return report;
    },
  };
}

test('parses omitted counts, deletion-only hunks and multiple hunks', () => {
  assert.deepEqual(addedLines([
    '+++ b/multi.js', '@@ -1,0 +2 @@', '+++ line content starts with pluses',
    '@@ -4 +4,0 @@', '-gone', '@@ -7 +6,2 @@ function', '-before', '+after', '+another',
  ].join('\n')), [2, 6, 7]);
});

test('counts only included misses and preserves cached caught decisions', t => {
  const f = fixture(t, [
    defect('multi.js', 1), defect('multi.js', 3), defect('unchanged.js', 1), defect('deleted.js', 1),
    { ...defect('multi.js', 4), required: false },
  ]);
  const trial = f.trial(1, [finding('multi.js', 1), finding('multi.js', 3), finding('unchanged.js', 1)]);
  for (const judge of [0, 1]) f.cache(trial, judge, [null, 'F2', null, null, null]);
  const report = f.report([trial]);
  assert.deepEqual(report.units, [{
    caseId: 'case', runtime: 'codex', sample: 1, goldId: 'G1', file: 'multi.js', lines: [1, 1],
    colocated: true, mappedByAnyJudge: false, colocatedExcludingOwnMatch: true,
  }]);
  assert.equal(report.pooled.missed, 1);
  assert.equal(report.pooled.excludedOutOfDiff, 2);
  assert.deepEqual(report.pooled.observed, { count: 1, share: 1 });
  assert.deepEqual(report.byRuntime.codex, report.pooled);
});

test('finding paths ignore leading ./ segments and preserve case', t => {
  const f = fixture(t, [defect('src/a.ts', 1)]);
  const trials = ['./src/a.ts', '././src/a.ts', 'SRC/a.ts'].map((file, index) =>
    f.trial(index + 1, [finding(file, 1)]),
  );
  for (const trial of trials) {
    for (const judge of [0, 1]) f.cache(trial, judge, [null]);
  }
  const { units } = f.report(trials);
  assert.deepEqual(units.map(unit => [unit.sample, unit.file, unit.colocated]), [
    [1, 'src/a.ts', true],
    [2, 'src/a.ts', true],
    [3, 'src/a.ts', false],
  ]);
});

test('chance is seeded and retains the full gold width', t => {
  const f = fixture(t, [defect('multi.js', 1, 2)]);
  const trial = f.trial(1, [finding('multi.js', 2)]);
  for (const judge of [0, 1]) f.cache(trial, judge, [null]);
  const report = seed => f.report([trial], '--seed', String(seed), '--draws', '101');
  const first = report(1);
  assert.deepEqual(first, report(1));
  assert.notEqual(first.pooled.chance.mean, report(2).pooled.chance.mean);
  assert.deepEqual({ lo: first.pooled.chance.lo, hi: first.pooled.chance.hi }, { lo: 0, hi: 1 });
  assert.equal(first.pooled.observed.share, 1);
});

test('explicit window zero matches the default report', t => {
  const f = fixture(t, [defect('single.js', 1)]);
  const trial = f.trial(1, [finding('single.js', 1)]);
  for (const judge of [0, 1]) f.cache(trial, judge, [null]);
  const report = f.report([trial]);
  assert.equal(report.window, 0);
  assert.deepEqual(f.report([trial], '--window', '0'), report);
});

test('window three includes a finding three lines away in observed counts and chance draws', t => {
  const f = fixture(t, [defect('multi.js', 1)]);
  const trial = f.trial(1, [finding('multi.js', 4)]);
  for (const judge of [0, 1]) f.cache(trial, judge, [null]);
  // Added lines are 1, 3, and 4. Seed 1 samples lines 3 and 1 in the first two draws.
  for (const window of [0, 3]) {
    const { pooled, byRuntime, units, window: recordedWindow } = f.report(
      [trial], '--seed', '1', '--draws', '2', '--window', String(window),
    );
    const hit = window === 3 ? 1 : 0;
    const observed = { count: hit, share: hit };
    const chance = { mean: hit, lo: hit, hi: hit };
    assert.equal(recordedWindow, window);
    assert.equal(units[0].colocated, Boolean(hit));
    assert.equal(units[0].colocatedExcludingOwnMatch, Boolean(hit));
    assert.deepEqual(pooled.observed, observed);
    assert.deepEqual(pooled.chance, chance);
    assert.deepEqual(pooled.secondary.unmapped, {
      missed: 1, observed, chance, colocatedExcludingOwnMatch: { observed, chance },
    });
    assert.deepEqual(pooled.secondary.colocatedExcludingOwnMatch, { observed, chance });
    assert.deepEqual(byRuntime.codex, pooled);
  }
});

test('rejects negative and fractional windows', () => {
  for (const value of ['-1', '1.5']) {
    assert.throws(() => main(['--window', value]), /Invalid integer for --window/);
  }
});

test('one changed line makes chance certain, with own matches removed in secondary draws', t => {
  const f = fixture(t, [defect('single.js', 1)]);
  const mapped = f.trial(1, [finding('single.js', 1, 'minor')]);
  const unmapped = f.trial(2, [finding('single.js', 1)], 'claude');
  f.cache(mapped, 0, ['F1']);
  f.cache(mapped, 1, [null]);
  // Finding severity is absent from cache keys. Give the second finding a distinct payload.
  unmapped.findings[0].title = 'Another stale entry';
  for (const judge of [0, 1]) f.cache(unmapped, judge, [null]);
  const { byRuntime, pooled, units } = f.report([mapped, unmapped]);
  assert.deepEqual(pooled.chance, { mean: 1, lo: 1, hi: 1 });
  assert.deepEqual(units.map(unit => [unit.colocated, unit.mappedByAnyJudge, unit.colocatedExcludingOwnMatch]),
    [[true, true, false], [true, false, true]]);
  assert.deepEqual(pooled.secondary.mappedByAnyJudge.observed, { count: 1, share: 1 });
  assert.deepEqual(pooled.secondary.mappedByAnyJudge.colocatedExcludingOwnMatch, {
    observed: { count: 0, share: 0 }, chance: { mean: 0, lo: 0, hi: 0 },
  });
  assert.deepEqual(pooled.secondary.unmapped.colocatedExcludingOwnMatch, {
    observed: { count: 1, share: 1 }, chance: { mean: 1, lo: 1, hi: 1 },
  });
  assert.deepEqual(pooled.secondary.colocatedExcludingOwnMatch.chance, { mean: 0.5, lo: 0.5, hi: 0.5 });
  assert.equal(byRuntime.claude.missed, 1);
  assert.equal(byRuntime.codex.missed, 1);
  assert.equal(pooled.parkRule, 'park');
});

test('park rule includes equality at both thresholds', () => {
  assert.equal(parkDecision(15, 100, 5, 1), 'continue');
  assert.equal(parkDecision(15, 100, 6, 1), 'park');
  assert.equal(parkDecision(14, 100, 0, 1), 'park');
  assert.equal(parkDecision(0, 0, 0, 1), 'park');
});

test('counts unjudged eligible trials and skips their golds', t => {
  const f = fixture(t, [defect('single.js', 1)]);
  const trial = f.trial(1, [finding('single.js', 1)]);
  f.cache(trial, 0, [null]);
  const report = f.report([trial, { ...trial, sample: 2, status: 'error' }]);
  assert.equal(report.pooled.unjudgedTrials, 1);
  assert.equal(report.byRuntime.codex.unjudgedTrials, 1);
  assert.deepEqual(report.units, []);
  assert.deepEqual(report.pooled.observed, { count: 0, share: null });
  assert.deepEqual(report.pooled.chance, { mean: null, lo: null, hi: null });
});

test('reports the missing commit by name', t => {
  const f = fixture(t, [defect('single.js', 1)], { head: 'missing-head' });
  const trial = f.trial(1, []);
  for (const judge of [0, 1]) f.cache(trial, judge, [null]);
  assert.throws(() => f.report([trial]), /cannot resolve commit missing-head/);
});
