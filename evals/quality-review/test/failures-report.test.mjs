import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keyFor, metricsReport } from '../judge.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'qr-failures-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('failure report groups by arm, splits case kinds and counts required gold', t => {
  const dir = fixture(t), casesFile = join(dir, 'cases.json');
  const cases = [
    { id: 'partial', kind: 'real', defects: [{ required: true }] },
    { id: 'lost', kind: 'real', defects: [{ required: true }, { required: false }] },
    { id: 'unknown-gold', kind: 'real' },
    { id: 'clean', kind: 'clean' },
  ];
  const arm = { runtime: 'claude', modelRequested: 'test', effortRequested: 'high' };
  const otherArm = { ...arm, promptBuilder: 'fixture', droppedField: 'on' };
  const trials = [
    { ...arm, caseId: 'partial', sample: 1, status: 'ok', promptSha256: 'first', okWithStopFlag: true },
    { ...arm, caseId: 'partial', sample: 2, status: 'error', failureClass: 'truncated', error: 'cut off' },
    { ...arm, caseId: 'lost', sample: 2, status: 'error', error: 'old record' },
    { ...arm, caseId: 'lost', sample: 1, status: 'error', promptSha256: 'second', failureClass: 'refusal', error: 'refused', refusalSuspected: true },
    { ...arm, caseId: 'unknown-gold', sample: 1, status: 'cancelled', failureClass: 'timeout', error: 'timed out' },
    { ...arm, caseId: 'clean', sample: 1, status: 'error', failureClass: 'truncated', error: 'cut off' },
    { ...otherArm, caseId: 'lost', sample: 1, status: 'ok' },
  ];
  writeFileSync(casesFile, JSON.stringify({ cases }));
  writeFileSync(join(dir, 'trials.jsonl'), trials.map(JSON.stringify).join('\n'));
  const cli = fileURLToPath(new URL('../failures-report.mjs', import.meta.url));
  const report = JSON.parse(execFileSync(process.execPath, [cli, '--trials', dir, '--cases', casesFile], { encoding: 'utf8' }));
  const key = ['claude', 'test', 'high', null, 'off'];
  const otherKey = ['claude', 'test', 'high', 'fixture', 'on'];
  const empty = { trials: 0, ok: 0, failed: 0, byFailureClass: {}, refusalSuspected: 0, okWithStopFlag: 0, failedTrials: [] };
  assert.deepEqual(report, {
    arms: [
      {
        key,
        defect: {
          trials: 5, ok: 1, failed: 4, byFailureClass: { truncated: 1, unclassified: 1, refusal: 1, timeout: 1 },
          refusalSuspected: 1, okWithStopFlag: 1,
          failedTrials: [
            { caseId: 'lost', sample: 1, failureClass: 'refusal', error: 'refused' },
            { caseId: 'lost', sample: 2, failureClass: 'unclassified', error: 'old record' },
            { caseId: 'partial', sample: 2, failureClass: 'truncated', error: 'cut off' },
            { caseId: 'unknown-gold', sample: 1, failureClass: 'timeout', error: 'timed out' },
          ],
        },
        clean: {
          ...empty, trials: 1, failed: 1, byFailureClass: { truncated: 1 },
          failedTrials: [{ caseId: 'clean', sample: 1, failureClass: 'truncated', error: 'cut off' }],
        },
      },
      { key: otherKey, defect: { ...empty, trials: 1, ok: 1 }, clean: empty },
    ],
    goldWithNoOkTrial: [
      { key, caseIds: ['lost', 'unknown-gold'], requiredGold: 1 },
      { key: otherKey, caseIds: [], requiredGold: 0 },
    ],
  });
});

test('metrics count failures while preserving recall and existing clean error counts', t => {
  const dir = fixture(t);
  const item = { id: 'defect', kind: 'real', defects: [{ file: 'x', lines: [1, 2], summary: 'Broken', required: true }] };
  const cases = [item, { ...item, id: 'lost' }, { id: 'clean', kind: 'clean' }];
  const judges = ['codex:fake:high', 'claude:fake:high'];
  const output = { findings: [] };
  for (const judge of judges) {
    writeFileSync(join(dir, keyFor(judge, item, output) + '.json'),
      JSON.stringify({ judge, matches: [{ gold: 'G1', finding: null, confidence: 1, reason: 'No findings' }] }));
  }
  const trials = [
    { caseId: 'defect', status: 'ok', findings: [] },
    { caseId: 'clean', status: 'ok', findings: [] },
  ];
  const { failedTrials: baselineFailures, ...baseline } = metricsReport(trials, cases, judges, dir);
  assert.deepEqual(baselineFailures, { defect: 0, clean: 0 });
  assert.equal(baseline.recall.denominator, 1);
  const failed = [
    { caseId: 'defect', status: 'error', findings: null },
    { caseId: 'lost', status: 'cancelled', findings: null },
  ];
  const { failedTrials, ...withDefectFailures } = metricsReport([...trials, ...failed], cases, judges, dir);
  assert.deepEqual(failedTrials, { defect: 2, clean: 0 });
  assert.deepEqual(withDefectFailures, baseline);
  const { failedTrials: allFailures, ...withCleanFailure } = metricsReport(
    [...trials, ...failed, { caseId: 'clean', status: 'error', findings: null }], cases, judges, dir);
  assert.deepEqual(allFailures, { defect: 2, clean: 1 });
  assert.deepEqual(withCleanFailure, { ...baseline, clean: { ...baseline.clean, errors: 1 } });
});
