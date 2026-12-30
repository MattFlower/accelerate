import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { readInputs } from './judge-trials.mjs';
import { cachedJudgment, judgingTrials, redact, requiredGoldDecisions, secretsForAuth, targetOf } from './judge.mjs';

function indexTrials(trials, cases, judges, cache, secrets) {
  // Reserve positions before filtering failed, malformed or unjudged trials.
  const positions = new Map(), counts = new Map(), index = new Map();
  for (const trial of trials) {
    const position = counts.get(trial.caseId) ?? 0;
    positions.set(trial, position);
    counts.set(trial.caseId, position + 1);
  }
  for (const { trial, item, output } of judgingTrials(trials, cases)) {
    const matches = judges.map(j => cachedJudgment(cache, j, item, output, secrets)?.matches);
    if (!matches.every(Boolean)) continue;
    for (const { id, caught } of requiredGoldDecisions(item, output, matches)) {
      const category = item.defects[Number(id.slice(1)) - 1].category || 'unknown';
      index.set(JSON.stringify([item.id, positions.get(trial), id]), { category, caught });
    }
  }
  return index;
}

function mcnemar(a, b) {
  const d = a + b;
  if (Math.abs(a - b) <= 1) return 1;
  // Sum the smaller binomial tail exactly, then double and divide by 2^d.
  let term = 1n, sum = 1n;
  for (let i = 1; i <= Math.min(a, b); i++) {
    term = term * BigInt(d - i + 1) / BigInt(i);
    sum += term;
  }
  // Scale before conversion so large balanced samples don't overflow Number.
  const shift = Math.max(0, sum.toString(2).length - 54);
  return Number(sum >> BigInt(shift)) * 2 ** (shift + 1 - d);
}

function counts() {
  return { n: 0, both: 0, onlyA: 0, onlyB: 0, neither: 0, unpairedA: 0, unpairedB: 0 };
}

function summarize(group) {
  const { n, onlyA, onlyB } = group;
  const netBMinusA = onlyB - onlyA;
  return {
    ...group, netBMinusA, netBMinusAPoints: n ? 100 * netBMinusA / n : null,
    pValue: mcnemar(onlyA, onlyB),
    minDetectableNetGold: n >= 6 ? 6 : null, // First k with 2 * 0.5 ** k < 0.05.
  };
}

function pairedReport(a, b, judges) {
  const overall = counts(), categories = new Map();
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const left = a.get(key), right = b.get(key);
    const { category } = left ?? right;
    if (!categories.has(category)) categories.set(category, counts());
    const group = categories.get(category);
    if (!left || !right) {
      const field = left ? 'unpairedA' : 'unpairedB';
      overall[field]++;
      group[field]++;
      continue;
    }
    const field = left.caught ? (right.caught ? 'both' : 'onlyA') : (right.caught ? 'onlyB' : 'neither');
    overall.n++;
    group.n++;
    overall[field]++;
    group[field]++;
  }
  return {
    note: 'Report-only. Use the same arm twice (A/A) to get the noise floor per slice; an A/B slice difference smaller than the A/A one is not read.',
    judges, overall: summarize(overall),
    categories: Object.fromEntries(Array.from(categories, ([category, group]) => [category, summarize(group)])),
  };
}

export function main(args) {
  const string = { type: 'string' };
  const { values } = parseArgs({ args, options: {
    'pass-auth': { type: 'boolean' },
    'trials-a': string, 'trials-b': string, cases: string, cache: string, out: string, judge: { ...string, multiple: true },
  } });
  for (const key of ['trials-a', 'trials-b', 'cache']) if (!values[key]) throw new Error(`Required: --${key}`);
  if (values.judge?.length !== 2) throw new Error('exactly two --judge flags are required');
  const judges = values.judge.map(targetOf), secrets = secretsForAuth(values['pass-auth']);
  function arm(trials) {
    const inputs = readInputs({ trials, cases: values.cases });
    return indexTrials(inputs.trials, inputs.cases, judges, values.cache, values['pass-auth'] ? secrets : []);
  }
  const report = pairedReport(arm(values['trials-a']), arm(values['trials-b']), judges);
  const json = redact(JSON.stringify(report, null, 2), secrets);
  if (values.out) writeFileSync(values.out, json + '\n');
  else console.log(json);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2));
}
