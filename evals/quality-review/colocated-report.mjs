import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readInputs } from './judge-trials.mjs';
import {
  cachedJudgment, judgingTrials, redact, requiredGoldDecisions, secretsForAuth, targetOf,
} from './judge.mjs';

const PARK_RULE = 'park if excess < 0.10 OR observed share < 0.15, else continue';

export function addedLines(diff) {
  const lines = [];
  let line = 0;
  let remaining = 0;
  for (const row of diff.split('\n')) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(row);
    if (header) {
      line = Number(header[1]);
      remaining = Number(header[2] ?? 1);
    } else if (remaining && (row.startsWith('+') || row.startsWith(' '))) {
      if (row.startsWith('+')) lines.push(line);
      line++;
      remaining--;
    }
  }
  return lines;
}

function changedLinesReader(repo) {
  const byCase = new Map();
  const git = args => execFileSync('git', ['--no-lazy-fetch', '-C', repo, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
  });
  return (item, file) => {
    if (!byCase.has(item)) {
      for (const ref of [item.base, item.head]) {
        try {
          git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
        } catch (error) {
          throw new Error(`Case ${item.id}: cannot resolve commit ${ref}`, { cause: error });
        }
      }
      byCase.set(item, new Map());
    }
    const byFile = byCase.get(item);
    if (!byFile.has(file)) {
      byFile.set(file, addedLines(git([
        '--literal-pathspecs', 'diff', '--unified=0', '--no-color', '--no-ext-diff',
        '--no-textconv', '--inter-hunk-context=0', '--output-indicator-new=+',
        '--output-indicator-old=-', '--output-indicator-context= ',
        item.base, item.head, '--', file,
      ])));
    }
    return byFile.get(file);
  };
}

// Mulberry32, initialized with the low 32 bits of the integer seed.
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let bits = Math.imul(state ^ (state >>> 15), state | 1);
    bits ^= bits + Math.imul(bits ^ (bits >>> 7), bits | 61);
    return ((bits ^ (bits >>> 14)) >>> 0) / 4294967296;
  };
}

const colocated = (lines, start, width, window) =>
  lines.some(line => start - window <= line && line <= start + width + window);

function collect(trials, cases, opts, secrets) {
  const changedLines = changedLinesReader(opts.limitless);
  const runtimes = new Map();
  const units = [];
  for (const { trial, item, output } of judgingTrials(trials, cases)) {
    if (!runtimes.has(trial.runtime)) {
      runtimes.set(trial.runtime, { excludedOutOfDiff: 0, unjudgedTrials: 0 });
    }
    const runtime = runtimes.get(trial.runtime);
    const matches = opts.judge.map(judge => cachedJudgment(opts.cache, judge, item, output, secrets)?.matches);
    if (matches.some(match => !match)) {
      runtime.unjudgedTrials++;
      continue;
    }
    for (const { id, mapped, caught } of requiredGoldDecisions(item, output, matches)) {
      if (caught) continue;
      const { file, lines } = item.defects[Number(id.slice(1)) - 1];
      const starts = changedLines(item, file);
      if (!starts.length) {
        runtime.excludedOutOfDiff++;
        continue;
      }
      const ownMatches = new Set(mapped.filter(Boolean));
      const candidates = [];
      const otherCandidates = [];
      for (const [index, finding] of output.findings.entries()) {
        if (finding.file.replace(/^(?:\.\/)+/, '') !== file) continue;
        candidates.push(finding.line);
        if (!ownMatches.has(`F${index + 1}`)) otherCandidates.push(finding.line);
      }
      const width = lines[1] - lines[0];
      const unit = {
        caseId: trial.caseId, runtime: trial.runtime, sample: trial.sample, goldId: id, file, lines,
        colocated: colocated(candidates, lines[0], width, opts.window),
        mappedByAnyJudge: ownMatches.size > 0,
        colocatedExcludingOwnMatch: colocated(otherCandidates, lines[0], width, opts.window),
      };
      units.push({ unit, starts, width, candidates, otherCandidates });
    }
  }
  return { runtimes, units };
}

function accumulator(draws) {
  return { count: 0, draws: Array(draws).fill(0) };
}

function group(draws) {
  return {
    all: accumulator(draws),
    mapped: accumulator(draws),
    unmapped: accumulator(draws),
    excluding: accumulator(draws),
    mappedExcluding: accumulator(draws),
    unmappedExcluding: accumulator(draws),
    mappedUnits: 0,
    unmappedUnits: 0,
  };
}

function measure(units, runtimes, { draws: drawCount, seed, window }) {
  const pooled = group(drawCount);
  const byRuntime = new Map([...runtimes.keys()].map(runtime => [runtime, group(drawCount)]));
  const entries = units.map(({ unit, starts, width, candidates, otherCandidates }) => {
    const mapped = unit.mappedByAnyJudge;
    const groups = [pooled, byRuntime.get(unit.runtime)];
    const all = groups.flatMap(g => [g.all, mapped ? g.mapped : g.unmapped]);
    const excluding = groups.flatMap(g => [g.excluding, mapped ? g.mappedExcluding : g.unmappedExcluding]);
    for (const g of groups) {
      if (mapped) g.mappedUnits++;
      else g.unmappedUnits++;
    }
    if (unit.colocated) for (const acc of all) acc.count++;
    if (unit.colocatedExcludingOwnMatch) for (const acc of excluding) acc.count++;
    return { starts, width, candidates, otherCandidates, all, excluding };
  });

  const random = mulberry32(seed);
  for (let i = 0; i < drawCount; i++) {
    for (const { starts, width, candidates, otherCandidates, all, excluding } of entries) {
      const start = starts[Math.floor(random() * starts.length)];
      if (colocated(candidates, start, width, window)) for (const acc of all) acc.draws[i]++;
      if (colocated(otherCandidates, start, width, window)) for (const acc of excluding) acc.draws[i]++;
    }
  }
  return { pooled, byRuntime };
}

function summarize({ count, draws }, missed) {
  const observed = { count, share: missed ? count / missed : null };
  if (!missed) return { observed, chance: { mean: null, lo: null, hi: null } };
  const sorted = draws.toSorted((a, b) => a - b);
  // Empirical nearest-rank percentiles.
  const percentile = p => sorted[Math.ceil(p * sorted.length) - 1] / missed;
  const mean = draws.reduce((sum, value) => sum + value, 0) / (missed * draws.length);
  return { observed, chance: { mean, lo: percentile(0.025), hi: percentile(0.975) } };
}

export function parkDecision(observedCount, missed, chanceHits, draws) {
  // Compare counts so rounding the displayed shares cannot shift either boundary.
  const opportunities = missed * draws;
  return !missed || 10 * (observedCount * draws - chanceHits) < opportunities ||
    20 * observedCount < 3 * missed ? 'park' : 'continue';
}

function summarizeGroup(g, excludedOutOfDiff, unjudgedTrials) {
  const missed = g.mappedUnits + g.unmappedUnits;
  const { observed, chance } = summarize(g.all, missed);
  const chanceHits = g.all.draws.reduce((sum, hits) => sum + hits, 0);
  return {
    missed, excludedOutOfDiff, unjudgedTrials, observed, chance,
    excess: missed ? observed.share - chance.mean : null,
    parkRule: parkDecision(observed.count, missed, chanceHits, g.all.draws.length),
    secondary: {
      mappedByAnyJudge: {
        missed: g.mappedUnits,
        ...summarize(g.mapped, g.mappedUnits),
        colocatedExcludingOwnMatch: summarize(g.mappedExcluding, g.mappedUnits),
      },
      unmapped: {
        missed: g.unmappedUnits,
        ...summarize(g.unmapped, g.unmappedUnits),
        colocatedExcludingOwnMatch: summarize(g.unmappedExcluding, g.unmappedUnits),
      },
      colocatedExcludingOwnMatch: summarize(g.excluding, missed),
    },
  };
}

export function main(args) {
  const opts = { judge: [], seed: 20261116, draws: 1000, window: 0 };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--pass-auth') {
      opts.passAuth = true;
      continue;
    }
    const value = args[++i];
    if (!['--trials', '--cases', '--judge', '--cache', '--limitless', '--out', '--seed', '--draws', '--window'].includes(flag) ||
        !value || value.startsWith('--')) {
      throw new Error(`Invalid argument: ${flag}`);
    }
    if (flag === '--judge') opts.judge.push(targetOf(value));
    else if (flag === '--seed' || flag === '--draws' || flag === '--window') {
      const number = Number(value);
      if (!/^[+-]?\d+$/.test(value) || !Number.isSafeInteger(number) ||
          (flag === '--draws' && number < 1) || (flag === '--window' && number < 0)) {
        throw new Error(`Invalid integer for ${flag}: ${value}`);
      }
      opts[flag.slice(2)] = number;
    } else opts[flag.slice(2)] = value;
  }
  if (opts.judge.length !== 2) throw new Error('exactly two --judge flags are required');
  for (const key of ['trials', 'cases', 'cache', 'limitless', 'out']) {
    if (!opts[key]) throw new Error(`Required: --${key}`);
  }

  const { trials, cases } = readInputs(opts);
  const secrets = secretsForAuth(opts.passAuth);
  const { runtimes, units } = collect(trials, cases, opts, opts.passAuth ? secrets : []);
  const measured = measure(units, runtimes, opts);
  const byRuntime = Object.fromEntries([...runtimes].map(([runtime, counts]) => [
    runtime, summarizeGroup(measured.byRuntime.get(runtime), counts.excludedOutOfDiff, counts.unjudgedTrials),
  ]));
  const totals = Object.values(byRuntime);
  const pooled = summarizeGroup(measured.pooled,
    totals.reduce((sum, g) => sum + g.excludedOutOfDiff, 0),
    totals.reduce((sum, g) => sum + g.unjudgedTrials, 0));
  const report = {
    judges: opts.judge, seed: opts.seed, draws: opts.draws, window: opts.window, parkRuleText: PARK_RULE,
    byRuntime, pooled, units: units.map(entry => entry.unit),
  };
  const json = redact(JSON.stringify(report, null, 2), secrets);
  writeFileSync(opts.out, json + '\n');
  return JSON.parse(json);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
