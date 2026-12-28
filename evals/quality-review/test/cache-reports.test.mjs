import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JUDGE_PROMPT_VERSION, goldSourceReport, judgedMetrics, judgePayload, keyFor, metricsReport, targetOf, wilson } from '../judge.mjs';
import { main as volume } from '../matched-volume-report.mjs';

const judges = ['codex:one', 'claude:two'];
const item = { id: 'case', kind: 'real', defects: [1, 2, 3, 4].map(i => ({
  file: 'x', lines: [i, i], summary: `bug ${i}`, required: i !== 4,
})) };

function trial(sample, ...severities) {
  return { caseId: item.id, sample, status: 'ok', findings: severities.map((severity, i) => ({
    file: 'x', line: i + 1, title: `sample ${sample} ${severity}`, detail: 'detail', suggestion: 'fix',
    failure_scenario: 'input', category: 'correctness', introduced_by_diff: true, security: false, severity, confidence: 1,
  })) };
}

function fixture(t, caseItem = item) {
  const root = mkdtempSync(join(tmpdir(), 'qr-reports-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [a, b, cache, cases, out] = ['a', 'b', 'cache', 'cases.json', 'out.json'].map(name => join(root, name));
  for (const dir of [a, b, cache]) mkdirSync(dir);
  writeFileSync(cases, JSON.stringify({ cases: [caseItem, { id: 'clean', kind: 'clean' }] }));
  const flags = ['--cases', cases, '--judge', judges[0], '--judge', judges[1]];
  function write(dir, trials) {
    writeFileSync(join(dir, 'trials.jsonl'), trials.map(row => JSON.stringify(row)).join('\n'));
  }
  function put(dir, row, ids, { version, historical = false, targets = judges } = {}) {
    for (const target of targets) {
      const judge = targetOf(target);
      const matches = caseItem.defects.map((_, i) => ({
        gold: `G${i + 1}`, finding: ids[i] ?? null, confidence: 1, reason: 'fixture',
      }));
      const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
      const key = historical
        ? hash([version, judge, caseItem.id, hash(caseItem.defects), hash(judgePayload(caseItem, row.findings).findings)])
        : keyFor(judge, caseItem, row.findings);
      writeFileSync(join(dir, key + '.json'), JSON.stringify({ judge, matches, promptVersion: version }));
    }
  }
  return {
    a, b, cache, put,
    flips(rows) {
      write(root, rows);
      return JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../judge-flips.mjs', import.meta.url)),
        '--trials', root, '--a', a, '--b', b, ...flags]));
    },
    report(left, right) {
      write(a, left);
      write(b, right);
      const result = volume(['--trials-a', a, '--trials-b', b, '--cache', cache, '--out', out, ...flags]);
      assert.deepEqual(JSON.parse(readFileSync(out)), result);
      return result;
    },
  };
}

test('gold sources count all real cases and split only fully judged recall', t => {
  const mixed = { ...item, defects: item.defects.map((d, i) => ({ ...d, foundBy: ['a', 'b', 'a', 'optional'][i] })) };
  const cases = [mixed, { ...mixed, id: 'unused', defects: [mixed.defects[1]] }, { ...mixed, id: 'clean', kind: 'clean' }];
  const { cache, put } = fixture(t, mixed);
  const row = trial(1, 'major', 'blocker', 'minor'), partial = trial(2, 'major');
  put(cache, row, ['F1', 'F2', 'F3']);
  put(cache, row, ['F1', null, 'F3'], { targets: [judges[1]] });
  put(cache, partial, ['F1'], { targets: [judges[0]] });
  const rows = [row, { ...row, sample: 3 }, partial];
  const { singleSource, sources } = goldSourceReport(rows, cases, judges, cache);
  assert.equal(singleSource, false);
  assert.deepEqual(sources, {
    a: { cases: 1, requiredGold: 2, recall: { numerator: 2, denominator: 4, rate: 0.5, ci: wilson(2, 4) } },
    b: { cases: 2, requiredGold: 2, recall: { numerator: 0, denominator: 2, rate: 0, ci: wilson(0, 2) } },
  });
  const { recall } = judgedMetrics(rows, cases, judges, cache);
  assert.equal(sources.a.recall.numerator + sources.b.recall.numerator, recall.numerator);
  assert.equal(sources.a.recall.denominator + sources.b.recall.denominator, recall.denominator);
});

test('one gold source is reported even without judged trials', t => {
  const { cache } = fixture(t);
  const single = { ...item, defects: item.defects.map(d => ({ ...d, foundBy: 'review' })) };
  assert.deepEqual(goldSourceReport([], [single], judges, cache), {
    singleSource: true, sources: { review: { cases: 1, requiredGold: 3,
      recall: { numerator: 0, denominator: 0, rate: null, ci: null } } },
  });
});

test('missing and empty foundBy share unknown without changing existing metrics', t => {
  const { cache, put } = fixture(t);
  const rows = [trial(1, 'major')];
  put(cache, rows[0], ['F1'], { version: JUDGE_PROMPT_VERSION });
  const cases = [item, { ...item, id: 'empty', defects: [{ ...item.defects[0], foundBy: '' }] }];
  const metrics = judgedMetrics(rows, cases, judges, cache);
  const { goldSources, ...report } = metricsReport(rows, cases, judges, cache);
  assert.deepEqual(goldSources, {
    singleSource: true, sources: { unknown: { cases: 2, requiredGold: 4, recall: metrics.recall } },
  });
  assert.deepEqual(report, {
    ...metrics, clean: { numerator: 0, denominator: 0, rate: null, ci: null, errors: 0 },
    defectSilent: { numerator: 0, denominator: 1, rate: 0, ci: wilson(0, 1) },
    judgePromptVersion: JUDGE_PROMPT_VERSION, judgeVersionMismatches: 0,
    failedTrials: { defect: 0, clean: 0 }, withoutReview224: metrics,
    findingsPerTrial: { trials: 1, all: 1, blocking: 1 },
  });
});

test('metrics report defect trials with no blocking finding even with an empty judge cache', t => {
  const { cache } = fixture(t);
  const rows = [
    trial(1, 'major'), trial(2, 'minor'), trial(3),
    { ...trial(4), status: 'error', findings: null },
    { ...trial(5), caseId: 'clean' },
  ];
  const report = metricsReport(rows, [item, { id: 'clean', kind: 'clean' }], judges, cache);
  assert.deepEqual(report.defectSilent, { numerator: 2, denominator: 3, rate: 2 / 3, ci: wilson(2, 3) });
});

test('metrics count distinct missing and stale versions without changing recall or counting the secondary report', t => {
  const { cache, put } = fixture(t);
  const row = trial(1, 'major');
  put(cache, row, ['F1']);
  put(cache, row, ['F1'], { targets: [judges[1]], version: 'old' });
  const rows = [row, { ...row, sample: 2 }];
  const before = metricsReport(rows, [item], judges, cache);
  assert.equal(before.judgePromptVersion, JUDGE_PROMPT_VERSION);
  assert.equal(before.judgeVersionMismatches, 2);
  assert.equal(before.recall.numerator, 2);
  put(cache, row, ['F1'], { version: JUDGE_PROMPT_VERSION });
  assert.deepEqual(metricsReport(rows, [item], judges, cache), { ...before, judgeVersionMismatches: 0 });
});

test('flips compare only complete required decisions, including legacy and historical cache paths', t => {
  const { a, b, put, flips } = fixture(t);
  const row = trial(1, 'major', 'blocker', 'minor', 'major'), partial = trial(2, 'major');
  put(a, row, ['F1', null, 'F3', 'F4']);
  put(b, row, [null, 'F2', null], { version: 'other', historical: true });
  put(a, partial, ['F1']);
  put(b, partial, [], { targets: [judges[0]] });
  assert.deepEqual(flips([row, partial]), {
    failToPass: 1, passToFail: 1, unchanged: 1, promptVersions: { a: [null], b: ['other'] },
  });
});

test('matched counts keep original IDs, prioritize blockers, break ties stably and preserve both mappings', t => {
  const { cache, put, report } = fixture(t);
  const left = trial(1, 'major', 'major', 'blocker', 'nit'), right = trial(1, 'major', 'minor');
  put(cache, left, ['F1', 'F2', 'F3']);
  put(cache, right, ['F1', 'F2']);
  const r = report([left], [right]);
  assert.equal(r.pairs, 1);
  assert.equal(r.a.meanFindings, 4);
  assert.equal(r.b.meanFindings, 2);
  assert.equal(r.meanMatchedFindings, 2);
  assert.deepEqual(r.a.full, { caught: 3, total: 3, rate: 1, wilson95: wilson(3, 3) });
  assert.deepEqual(r.a.matched, { caught: 2, total: 3, rate: 2/3, wilson95: wilson(2, 3) });
  assert.equal(r.a.randomExpectedCaughtOnTruncatedPairs, 1.5);
  assert.equal(r.b.randomExpectedCaughtOnTruncatedPairs, 0);
  assert.deepEqual(r.differenceBMinusA, { full: -2/3, matched: -1/3 });
  assert.match(r.note, /2612\.25690.*not a pre-registered decision metric/);
  put(cache, left, ['F1', null, 'F3']);
  assert.equal(report([left], [right]).a.matched.caught, 2);
  put(cache, left, ['F2', null, 'F3'], { targets: [judges[1]] });
  const split = report([left], [right]);
  assert.equal(split.a.full.caught, 2);
  assert.equal(split.a.matched.caught, 1);
});

test('pairs by case and sample, skipping errors, missing judgments, duplicates and unmatched rows', t => {
  const { cache, put, report } = fixture(t);
  const empty = trial(1), longer = trial(1, 'major'), other = trial(2, 'major'), partial = trial(3, 'major');
  put(cache, empty, []);
  put(cache, longer, ['F1']);
  put(cache, other, ['F1']);
  put(cache, partial, ['F1'], { targets: [judges[0]] });
  const failed = { ...other, status: 'error', findings: null };
  const clean = { ...other, caseId: 'clean' };
  const r = report([empty, other, partial, clean], [failed, partial, longer, clean]);
  assert.equal(r.pairs, 1);
  assert.equal(r.b.truncatedPairs, 1);
  assert.equal(r.b.randomExpectedCaughtOnTruncatedPairs, 0);
  assert.deepEqual(r.differenceBMinusA, { full: 1/3, matched: 0 });
  const none = report([empty, empty, other], [longer]);
  assert.equal(none.pairs, 0);
  assert.equal(none.a.full.wilson95, null);
  assert.equal(none.differenceBMinusA.matched, null);
});

test('out-of-order samples can truncate opposite arms and equal lengths add no random expectation', t => {
  const { cache, put, report } = fixture(t);
  const short = trial(1, 'major'), long = trial(1, 'minor', 'major', 'nit');
  const two = trial(2, 'major', 'major'), one = trial(2, 'nit'), equal = trial(3, 'major');
  for (const row of [short, equal]) put(cache, row, ['F1']);
  put(cache, long, ['F2']);
  put(cache, two, ['F1', 'F2']);
  put(cache, one, []);
  const r = report([short, two, equal], [equal, one, long]);
  assert.equal(r.pairs, 3);
  assert.equal(r.a.randomExpectedCaughtOnTruncatedPairs, 1);
  assert.equal(r.b.randomExpectedCaughtOnTruncatedPairs, 1/3);
  assert.equal(r.b.matched.caught, 2);
  assert.deepEqual(r.differenceBMinusA, { full: -2/9, matched: -1/9 });
});
