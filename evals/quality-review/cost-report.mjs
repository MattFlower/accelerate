import { basename, resolve } from 'node:path';
import { judgedMetrics, secretsForAuth, targetOf } from './judge.mjs';
import { readInputs } from './judge-trials.mjs';

const tokenFields = ['input', 'cachedInput', 'cacheCreation', 'output', 'reasoningOutput'];

function sum(trials, getValue) {
  let total = 0;
  for (const trial of trials) {
    const value = getValue(trial);
    if (!Number.isFinite(value)) return null;
    total += value;
  }
  return total;
}

function armReport(dir, opts, secrets) {
  const { trials, cases } = readInputs({ trials: dir, cases: opts.cases });
  const ok = trials.filter(trial => trial.status === 'ok');
  const { recall, unjudged } = judgedMetrics(trials, cases, opts.judges, opts['judge-cache'], secrets);
  const caught = recall.numerator;
  const cost = sum(ok, trial => trial.cost);
  const tokens = Object.fromEntries(tokenFields.map(field => [field, sum(ok, trial => trial.tokens?.[field])]));
  const perCaught = value => value === null || caught === 0 ? null : value / caught;
  const starts = trials.map(trial => trial.startedAt)
    .filter(start => typeof start === 'string' && Number.isFinite(Date.parse(start))).sort();
  return {
    completeStarts: starts.length === trials.length && starts.length > 0,
    report: {
      arm: basename(resolve(dir)),
      runtime: trials[0]?.runtime ?? null,
      modelRequested: trials[0]?.modelRequested ?? null,
      effortRequested: trials[0]?.effortRequested ?? null,
      trials: trials.length,
      okTrials: ok.length,
      cost,
      tokens,
      caught,
      unjudged,
      usdPerCaught: perCaught(cost),
      tokensPerCaught: Object.fromEntries(tokenFields.map(field => [field, perCaught(tokens[field])])),
      startedAt: { min: starts[0] ?? null, max: starts.at(-1) ?? null },
    },
  };
}

const args = process.argv.slice(2);
const opts = { trials: [], judges: [] };
for (let i = 0; i < args.length; i++) {
  const flag = args[i];
  if (flag === '--pass-auth') {
    opts.passAuth = true;
    continue;
  }
  const value = args[++i];
  if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
  if (flag === '--trials') opts.trials.push(value);
  else if (flag === '--judges') opts.judges.push(...value.split(',').map(targetOf));
  else if (['--cases', '--judge-cache'].includes(flag)) opts[flag.slice(2)] = value;
  else throw new Error(`Invalid argument: ${flag}`);
}
if (!opts.cases || !opts['judge-cache'] || !opts.trials.length || opts.judges.length !== 2) {
  throw new Error('Usage: node cost-report.mjs --cases <file> --judge-cache <dir> --judges <target1,target2> --trials <dir> [--trials <dir> ...] [--pass-auth]');
}

const secrets = secretsForAuth(opts.passAuth);
const arms = opts.trials.map(dir => armReport(dir, opts, secrets));
for (const { report } of arms) console.log(JSON.stringify(report));

const ordered = arms.map(({ report }) => report)
  .sort((a, b) => Date.parse(a.startedAt.min) - Date.parse(b.startedAt.min));
const sequential = arms.every(arm => arm.completeStarts)
  && ordered.every((arm, i) => i === 0 || Date.parse(ordered[i - 1].startedAt.max) < Date.parse(arm.startedAt.min));
console.log(JSON.stringify({ arms: ordered.map(arm => arm.arm), ...(sequential && { sequentialArms: true }) }));
