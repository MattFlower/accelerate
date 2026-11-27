import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { requiredGoldIds } from './judge.mjs';

const [trialsFlag, dir, casesFlag, casesFile, ...rest] = process.argv.slice(2);
if (trialsFlag !== '--trials' || !dir || casesFlag !== '--cases' || !casesFile || rest.length) {
  throw new Error('Usage: node failures-report.mjs --trials <dir> --cases <cases.json>');
}

const { cases } = JSON.parse(readFileSync(casesFile, 'utf8'));
const casesById = new Map(cases.map(item => [item.id, item]));
const groups = new Map();
const counts = () => ({
  trials: 0, ok: 0, failed: 0, byFailureClass: Object.create(null),
  refusalSuspected: 0, okWithStopFlag: 0, failedTrials: [],
});

for (const line of readFileSync(join(dir, 'trials.jsonl'), 'utf8').split('\n')) {
  if (!line.trim()) continue;
  const trial = JSON.parse(line);
  const { caseId, sample, runtime, modelRequested, effortRequested, promptBuilder, droppedField } = trial;
  const item = casesById.get(caseId);
  if (!item) throw new Error(`Unknown case: ${caseId}`);
  const key = [runtime, modelRequested, effortRequested, promptBuilder ?? null, droppedField ?? 'off'];
  const encodedKey = JSON.stringify(key);
  if (!groups.has(encodedKey)) {
    groups.set(encodedKey, { arm: { key, defect: counts(), clean: counts() }, defectCases: new Map() });
  }
  const { arm, defectCases } = groups.get(encodedKey);
  const ok = trial.status === 'ok';
  const kind = item.kind === 'clean' ? 'clean' : 'defect';
  if (kind === 'defect') defectCases.set(caseId, Boolean(defectCases.get(caseId) || ok));
  const summary = arm[kind];
  summary.trials++;
  if (trial.refusalSuspected === true) summary.refusalSuspected++;
  if (trial.okWithStopFlag === true) summary.okWithStopFlag++;
  if (ok) {
    summary.ok++;
  } else {
    summary.failed++;
    const failureClass = trial.failureClass ?? 'unclassified';
    summary.byFailureClass[failureClass] = (summary.byFailureClass[failureClass] ?? 0) + 1;
    summary.failedTrials.push({ caseId, sample, failureClass, error: trial.error ?? null });
  }
}

const arms = [], goldWithNoOkTrial = [];
for (const { arm, defectCases } of groups.values()) {
  for (const summary of [arm.defect, arm.clean]) {
    summary.failedTrials.sort((a, b) => a.caseId.localeCompare(b.caseId) || a.sample - b.sample);
  }
  arms.push(arm);
  const caseIds = [...defectCases.keys()].filter(id => !defectCases.get(id)).sort();
  const requiredGold = caseIds.reduce((total, id) => {
    const item = casesById.get(id);
    return total + (Array.isArray(item.defects) ? [...requiredGoldIds(item)].length : 0);
  }, 0);
  goldWithNoOkTrial.push({ key: arm.key, caseIds, requiredGold });
}
console.log(JSON.stringify({ arms, goldWithNoOkTrial }, null, 2));
