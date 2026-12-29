import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { keyFor, secretsForAuth, targetOf } from '../judge.mjs';

test('cost report uses cached judgments and reports per-arm totals and launch order', t => {
  const root = mkdtempSync(join(tmpdir(), 'qr-cost-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cases = join(root, 'cases.json'), cache = join(root, 'cache');
  const claude = join(root, 'claude-arm'), codex = join(root, 'codex-arm');
  for (const dir of [cache, claude, codex]) mkdirSync(dir);
  const item = { id: 'real', kind: 'real', defects: [{ file: 'x', lines: [1, 1], summary: 'Broken', required: true }] };
  writeFileSync(cases, JSON.stringify({ cases: [item] }));
  const finding = { severity: 'major', security: false, file: 'x', line: 1, title: 'Broken', detail: 'Details', suggestion: 'Fix',
    failure_scenario: 'Input x', category: 'correctness', confidence: 0.9, introduced_by_diff: true };
  const targets = ['codex:judge-a', 'claude:judge-b:high'];
  for (const judge of targets.map(targetOf)) {
    const key = keyFor(judge, item, [finding], secretsForAuth(false));
    const matches = [{ gold: 'G1', finding: 'F1', confidence: 1, reason: 'fixture' }];
    writeFileSync(join(cache, key + '.json'), JSON.stringify({ judge, matches }));
  }
  const start = day => `2026-01-0${day}T00:00:00.000Z`;
  const common = { caseId: item.id, modelRequested: 'reviewer', effortRequested: 'high', status: 'ok', findings: [finding] };
  const paid = { ...common, runtime: 'claude', cost: 0.25, tokens: { input: 10, cachedInput: 50, cacheCreation: 20, output: 5, reasoningOutput: null } };
  const subscription = { ...common, runtime: 'codex', cost: null, tokens: { input: 100, cachedInput: 0, cacheCreation: 0, output: 20, reasoningOutput: 4 } };
  function writeTrials(dir, trials) {
    writeFileSync(join(dir, 'trials.jsonl'), trials.map(trial => JSON.stringify(trial)).join('\n') + '\n');
  }
  writeTrials(claude, [
    { ...paid, sample: 2, turns: 5, toolCallTotal: 9, turnCap: null, findings: [], startedAt: start(2) },
    { ...paid, sample: 1, turns: 2, toolCallTotal: 0, turnCap: null, startedAt: start(1) },
  ]);
  function report() {
    const script = fileURLToPath(new URL('../cost-report.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [script, '--cases', cases, '--judge-cache', cache,
      '--judges', targets.join(','), '--trials', codex, '--trials', claude], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /toolBudget claude-arm: 2\/2 known.*calls median\/p90\/max 0\/9\/9/);
    return result.stdout.trim().split('\n').map(JSON.parse);
  }
  const failed = { ...subscription, status: 'error', turns: null, toolCallTotal: null, turnCap: 10, maxTurns: true, tokens: undefined, startedAt: start(4) };
  writeTrials(codex, [{ ...subscription, startedAt: start(3) }, failed]);
  const [codexReport, claudeReport, summary] = report();
  assert.deepEqual(codexReport, {
    arm: 'codex-arm', runtime: 'codex', modelRequested: 'reviewer', effortRequested: 'high', trials: 2, okTrials: 1,
    cost: null, tokens: subscription.tokens, caught: 1, unjudged: 0, usdPerCaught: null, tokensPerCaught: subscription.tokens,
    toolBudget: { rows: 2, knownRows: 0, missingRows: 1, maxTurns: 1, turnCaps: [10],
      toolCallTotal: { median: null, p90: null, max: null }, turns: { median: null, max: null } },
    startedAt: { min: start(3), max: start(4) },
  });
  assert.deepEqual(claudeReport, {
    arm: 'claude-arm', runtime: 'claude', modelRequested: 'reviewer', effortRequested: 'high', trials: 2, okTrials: 2,
    cost: 0.5, tokens: { input: 20, cachedInput: 100, cacheCreation: 40, output: 10, reasoningOutput: null }, caught: 1, unjudged: 1,
    usdPerCaught: 0.5, tokensPerCaught: { input: 20, cachedInput: 100, cacheCreation: 40, output: 10, reasoningOutput: null },
    toolBudget: { rows: 2, knownRows: 2, missingRows: 0, maxTurns: 0, turnCaps: [null],
      toolCallTotal: { median: 0, p90: 9, max: 9 }, turns: { median: 2, max: 5 } },
    startedAt: { min: start(1), max: start(2) },
  });
  assert.deepEqual(summary, { arms: ['claude-arm', 'codex-arm'], sequentialArms: true });

  writeTrials(codex, [{ ...subscription, findings: [], startedAt: start(2), tokens: { input: 100 } }]);
  const [noCatch, , overlapping] = report();
  assert.equal(noCatch.caught, 0);
  assert.deepEqual(noCatch.tokens, { input: 100, cachedInput: null, cacheCreation: null, output: null, reasoningOutput: null });
  assert.deepEqual(noCatch.tokensPerCaught, { input: null, cachedInput: null, cacheCreation: null, output: null, reasoningOutput: null });
  assert.equal(overlapping.sequentialArms, undefined);
});
