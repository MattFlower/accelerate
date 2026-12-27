import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { armKey } from './report-arm.mjs';

const [flag, dir, ...rest] = process.argv.slice(2);
if (flag !== '--trials' || !dir || rest.length) throw new Error('Usage: node dropped-report.mjs --trials <dir>');

const reference = /[A-Za-z0-9_./-]+:\d+/;
const schema = JSON.parse(readFileSync(new URL('./findings-dropped.schema.json', import.meta.url), 'utf8'));
const reasons = schema.properties.dropped.items.properties.reason.enum;
const labels = [...reasons, 'unknown'];
const arms = new Map();
const rows = [];
let totalDropped = 0, totalReferenced = 0, totalProseOnly = 0, totalEmpty = 0, emptyTrials = 0;
for (const line of readFileSync(join(dir, 'trials.jsonl'), 'utf8').split('\n')) {
  if (!line.trim()) continue;
  const trial = JSON.parse(line);
  if (trial.droppedField !== 'on' || trial.status !== 'ok') continue;
  const dropped = trial.dropped.length;
  const key = armKey(trial), id = JSON.stringify(key);
  if (!arms.has(id)) arms.set(id, {
    key,
    byReason: Object.fromEntries(labels.map(reason => [reason, 0])),
    evidenceByReason: Object.fromEntries(labels.map(reason => [reason, { referenced: 0, proseOnly: 0, empty: 0 }])),
  });
  const arm = arms.get(id);
  const counts = { referenced: 0, proseOnly: 0, empty: 0 };
  for (const item of trial.dropped) {
    const evidence = item.evidence.trim();
    const bucket = reference.test(evidence) ? 'referenced' : evidence ? 'proseOnly' : 'empty';
    const reason = reasons.includes(item.reason) ? item.reason : 'unknown';
    counts[bucket]++;
    arm.byReason[reason]++;
    arm.evidenceByReason[reason][bucket]++;
  }
  const { referenced, proseOnly, empty } = counts;
  rows.push({ caseId: trial.caseId, runtime: trial.runtime, modelRequested: trial.modelRequested,
    sample: trial.sample, dropped, referenced, proseOnly, empty });
  totalDropped += dropped;
  totalReferenced += referenced;
  totalProseOnly += proseOnly;
  totalEmpty += empty;
  if (dropped === 0) emptyTrials++;
}
console.log(JSON.stringify({
  rows,
  trials: rows.length,
  meanDroppedPerTrial: rows.length ? totalDropped / rows.length : null,
  shareReferenced: totalDropped ? totalReferenced / totalDropped : null,
  shareProseOnly: totalDropped ? totalProseOnly / totalDropped : null,
  shareEmpty: totalDropped ? totalEmpty / totalDropped : null,
  shareWithoutCodeProof: totalDropped ? (totalProseOnly + totalEmpty) / totalDropped : null,
  emptyTrials,
  arms: [...arms.values()],
}, null, 2));
