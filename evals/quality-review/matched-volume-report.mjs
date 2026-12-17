import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { readInputs } from './judge-trials.mjs';
import {
  cachedJudgment, isBlocking, judgingTrials, redact, requiredGoldDecisions, secretsForAuth, targetOf, wilson,
} from './judge.mjs';

function indexTrials(trials, cases, judges, cache, secrets) {
  const index = new Map();
  for (const { trial, item, output } of judgingTrials(trials, cases)) {
    if (!Number.isInteger(trial.sample) || trial.sample < 1) continue;
    const key = JSON.stringify([item.id, trial.sample]);
    const matches = judges.map(j => cachedJudgment(cache, j, item, output, secrets)?.matches);
    // Duplicate successful samples are ambiguous even if only one is judged.
    index.set(key, index.has(key) || !matches.every(Boolean) ? null : {
      findings: output.findings, gold: [...requiredGoldDecisions(item, output, matches)],
    });
  }
  return index;
}

function armTotals() {
  return { findings: 0, blocking: 0, full: 0, matched: 0, truncatedPairs: 0, randomExpectedCaughtOnTruncatedPairs: 0 };
}

const severity = ['blocker', 'major', 'minor', 'nit'];
function accumulate(totals, { findings, gold }, n) {
  totals.findings += findings.length;
  totals.blocking += findings.filter(isBlocking).length;
  const truncated = n < findings.length;
  if (truncated) totals.truncatedPairs++;
  const kept = new Set(findings.map((f, i) => ({ id: `F${i + 1}`, rank: severity.indexOf(f.severity) }))
    .sort((a, b) => a.rank - b.rank).slice(0, n).map(f => f.id));
  for (const { caught, mapped } of gold) {
    if (!caught) continue;
    totals.full++;
    if (mapped.every(id => kept.has(id))) totals.matched++;
    if (truncated) totals.randomExpectedCaughtOnTruncatedPairs += n / findings.length;
  }
}

function volumeReport(a, b, judges) {
  const armA = armTotals(), armB = armTotals();
  let pairs = 0, total = 0, matchedFindings = 0;
  for (const [key, left] of a) {
    const right = b.get(key);
    if (!left || !right) continue;
    const n = Math.min(left.findings.length, right.findings.length);
    pairs++;
    total += left.gold.length;
    matchedFindings += n;
    accumulate(armA, left, n);
    accumulate(armB, right, n);
  }
  const mean = count => pairs ? count / pairs : null;
  const rate = count => total ? count / total : null;
  const recall = caught => ({ caught, total, rate: rate(caught), wilson95: wilson(caught, total) });
  const summarize = arm => ({
    meanFindings: mean(arm.findings), meanBlocking: mean(arm.blocking),
    full: recall(arm.full), matched: recall(arm.matched), truncatedPairs: arm.truncatedPairs,
    randomExpectedCaughtOnTruncatedPairs: arm.randomExpectedCaughtOnTruncatedPairs,
  });
  return {
    note: 'Report-only view after 2612.25690 (Sharma 2026). This is not a pre-registered decision metric.',
    judges, pairs, meanMatchedFindings: mean(matchedFindings),
    a: summarize(armA), b: summarize(armB),
    differenceBMinusA: { full: rate(armB.full - armA.full), matched: rate(armB.matched - armA.matched) },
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
  const report = volumeReport(arm(values['trials-a']), arm(values['trials-b']), judges);
  const json = redact(JSON.stringify(report, null, 2), secrets);
  if (values.out) writeFileSync(values.out, json + '\n');
  else console.log(json);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2));
}
