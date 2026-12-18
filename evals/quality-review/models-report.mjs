import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { armKey } from './report-arm.mjs';

const [flag, dir, ...rest] = process.argv.slice(2);
if (flag !== '--trials' || !dir || rest.length) throw new Error('Usage: node models-report.mjs --trials <dir>');

const groups = new Map(), versions = new Map();
let extraModels = 0;
for (const line of readFileSync(join(dir, 'trials.jsonl'), 'utf8').split('\n')) {
  if (!line.trim()) continue;
  const trial = JSON.parse(line);
  const arm = JSON.stringify(armKey(trial));
  const counts = versions.get(arm) ?? new Map();
  const version = trial.cliVersion ?? null;
  counts.set(version, (counts.get(version) ?? 0) + 1);
  versions.set(arm, counts);
  const models = Object.keys(trial.modelsObserved ?? {}).sort();
  const key = JSON.stringify([trial.modelRequested, models]);
  const group = groups.get(key) ?? { modelRequested: trial.modelRequested, modelsObserved: models, trials: 0 };
  group.trials++;
  groups.set(key, group);
  if (trial.extraModels === true) extraModels++;
}
const arms = [...versions].map(([key, counts]) => ({
  key: JSON.parse(key),
  cliVersions: [...counts].map(([cliVersion, count]) => ({ cliVersion, count })),
  mixedCliVersions: counts.size - Number(counts.has(null)) > 1,
}));
console.log(JSON.stringify({ groups: [...groups.values()], extraModels, arms }, null, 2));
