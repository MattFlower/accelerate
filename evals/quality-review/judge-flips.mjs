import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { readInputs } from './judge-trials.mjs';
import {
  cachedJudgment, judgingTrials, keyForVersion, normalizeJudgment, redact,
  requiredGoldDecisions, secretsForAuth, targetOf,
} from './judge.mjs';

// A different prompt hash also changes the filename. Only this comparison
// can consult historical keys, and only when the normal lookup misses.
function cacheReader(dir, judges, secrets) {
  let versions;
  function historical(judge, item, output) {
    versions ??= new Set(readdirSync(dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name))
      .map(name => JSON.parse(readFileSync(join(dir, name))).promptVersion).filter(Boolean));
    const candidates = [];
    for (const version of versions) {
      const key = keyForVersion(version, judge, item, output, secrets);
      const path = join(dir, key + '.json');
      if (!existsSync(path)) continue;
      const record = JSON.parse(readFileSync(path));
      candidates.push({ ...record, matches: normalizeJudgment({ matches: record.matches }, item, output) });
    }
    if (candidates.length > 1) throw new Error(`Ambiguous historical judgments in ${dir} for ${item.id}`);
    return candidates[0];
  }
  return (item, output) => judges.map(judge =>
    cachedJudgment(dir, judge, item, output, secrets) ?? historical(judge, item, output));
}

export function main(args) {
  const string = { type: 'string' };
  const { values } = parseArgs({ args, options: {
    'pass-auth': { type: 'boolean' },
    a: string, b: string, trials: string, cases: string, judge: { ...string, multiple: true },
  } });
  for (const key of ['a', 'b', 'trials']) if (!values[key]) throw new Error(`Required: --${key}`);
  if (values.judge?.length !== 2) throw new Error('exactly two --judge flags are required');
  const judges = values.judge.map(targetOf);
  const { trials, cases } = readInputs(values);
  const secrets = secretsForAuth(values['pass-auth']);
  const cacheSecrets = values['pass-auth'] ? secrets : [];
  const readA = cacheReader(values.a, judges, cacheSecrets), readB = cacheReader(values.b, judges, cacheSecrets);
  const versionsA = new Set(), versionsB = new Set();
  const counts = { failToPass: 0, passToFail: 0, unchanged: 0 };
  for (const { item, output } of judgingTrials(trials, cases)) {
    const a = readA(item, output), b = readB(item, output);
    if (![...a, ...b].every(Boolean)) continue;
    for (const record of a) versionsA.add(record.promptVersion ?? null);
    for (const record of b) versionsB.add(record.promptVersion ?? null);
    const decisions = records => [...requiredGoldDecisions(item, output, records.map(r => r.matches))];
    const after = decisions(b);
    for (const [i, { caught }] of decisions(a).entries()) {
      if (caught === after[i].caught) counts.unchanged++;
      else if (caught) counts.passToFail++;
      else counts.failToPass++;
    }
  }
  const report = { ...counts, promptVersions: { a: [...versionsA], b: [...versionsB] } };
  console.log(redact(JSON.stringify(report, null, 2), secrets));
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2));
}
