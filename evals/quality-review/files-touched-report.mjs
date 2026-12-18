import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { buildCaseRepo, git } from './case-repo.mjs';
import { readInputs } from './judge-trials.mjs';
import {
  cachedJudgment, judgingTrials, redact, requiredGoldDecisions, secretsForAuth, targetOf, wilson,
} from './judge.mjs';
import { armKey } from './report-arm.mjs';

const note = 'Report only. This report is outside every pre-registered decision rule.';

function toolOutputs(stdout, runtime) {
  const outputs = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const e = JSON.parse(line);
    if (runtime === 'codex') {
      if (e.type === 'item.completed' && e.item?.type === 'command_execution' &&
          typeof e.item.aggregated_output === 'string') outputs.push(e.item.aggregated_output);
    } else if (runtime === 'claude' && e.type === 'user') {
      const blocks = e.message?.content;
      for (const block of Array.isArray(blocks) ? blocks : []) {
        if (block?.type !== 'tool_result') continue;
        if (typeof block.content === 'string') outputs.push(block.content);
        else if (Array.isArray(block.content)) {
          for (const part of block.content) {
            if (part?.type === 'text' && typeof part.text === 'string') outputs.push(part.text);
          }
        }
      }
    }
  }
  return outputs;
}

function changedFiles(repo, { base, head }) {
  if (![base, head].every(pin => /^[a-f0-9]{7,64}$/i.test(pin))) throw new Error('Invalid snapshot pins');
  const names = (...flags) => git(repo, 'diff', '--name-only', '--no-renames', '-z', ...flags, base, head, '--')
    .split('\0').filter(Boolean);
  const changed = new Set(names()), deleted = new Set(names('--diff-filter=D'));
  const lines = new Map(), owners = new Map();
  let filesBinary = 0;
  for (const file of changed) {
    const text = git(repo, 'cat-file', 'blob', `${deleted.has(file) ? base : head}:${file}`);
    if (text.includes('\0')) { filesBinary++; continue; }
    const candidates = new Set();
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if ([...line].length < 8 || !/[\p{L}\p{Nd}]/u.test(line) || candidates.has(line)) continue;
      candidates.add(line);
      owners.set(line, owners.has(line) ? null : file);
    }
    lines.set(file, candidates);
  }
  const eligible = new Map();
  for (const [file, candidates] of lines) {
    const unique = [...candidates].filter(line => owners.get(line) === file);
    if (unique.length) eligible.set(file, unique);
  }
  return { changed, eligible, filesBinary, filesUntestable: lines.size - eligible.size };
}

function snapshotFiles(trial, item, sourceRepo) {
  const repo = trial.caseRepo ?? trial.repo;
  if (repo && existsSync(join(repo, '.git'))) return changedFiles(repo, trial);
  if (!sourceRepo) throw new Error(`${trial.caseId}: case repo missing, supply --limitless <source-clone>`);
  const root = mkdtempSync(join(tmpdir(), 'qr-touched-'));
  try {
    const dest = join(root, 'case');
    const pins = buildCaseRepo({ sourceRepo, base: item.base, head: item.head, dest });
    if (pins.base !== trial.base || pins.head !== trial.head) throw new Error(`${trial.caseId}: snapshot SHA mismatch`);
    return changedFiles(dest, trial);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const misses = () => ({ misses: 0, untouched: 0, touched: 0, unknown: 0 });
const recall = () => ({ trials: 0, caught: 0, gold: 0, unjudged: 0 });
const ratio = (n, d) => d ? n / d : null;

function summarizeMisses(counts) {
  const known = counts.untouched + counts.touched;
  return { ...counts, untouchedShare: ratio(counts.untouched, known), wilson95: wilson(counts.untouched, known) };
}

function attribute(defect, changed, touched) {
  // cases.json uses file + a numeric range. Also accept per-location files.
  const files = [defect.file, ...(defect.lines ?? []).map(line => line?.file)].filter(Boolean);
  if (files.some(file => touched.has(file))) return 'touched';
  return files.length && files.every(file => changed.has(file)) ? 'untouched' : 'unknown';
}

function report(opts, judges, cache, secrets) {
  const { trials, cases } = readInputs({ trials: opts.runs, cases: opts.cases });
  const inputs = new Map(judgingTrials(trials, cases).map(entry => [entry.trial, entry]));
  const snapshots = new Map(), groups = new Map(), overall = misses(), rows = [];
  let skipped = 0;
  for (const trial of trials) {
    const { caseId, runtime, sample } = trial;
    const key = armKey(trial), id = JSON.stringify(key);
    if (!groups.has(id)) groups.set(id, {
      key, trials: 0, skipped: 0, coverageSum: 0, measurable: 0, full: 0,
      recall: { full: recall(), partial: recall() }, unjudged: 0, attribution: misses(),
    });
    const arm = groups.get(id);
    if (trial.status !== 'ok') { skipped++; arm.skipped++; continue; }
    const item = cases.find(c => c.id === caseId);
    if (!item) throw new Error(`Unknown case: ${caseId}`);
    const pins = JSON.stringify([trial.base, trial.head]);
    if (!snapshots.has(pins)) snapshots.set(pins, snapshotFiles(trial, item, opts.limitless ?? process.env.QR_EVAL_LIMITLESS));
    const { changed, eligible, filesBinary, filesUntestable } = snapshots.get(pins);
    const transcript = readFileSync(join(opts.runs, `${caseId}.${runtime}.s${sample}.jsonl`), 'utf8');
    const outputs = toolOutputs(transcript, runtime);
    const touched = new Set(), untouched = [];
    for (const [file, lines] of eligible) {
      if (lines.some(line => outputs.some(text => text.includes(line)))) touched.add(file);
      else untouched.push(file);
    }
    const coverage = ratio(touched.size, eligible.size), full = coverage === 1;
    rows.push({ key, caseId, runtime, sample, filesChanged: changed.size, filesUntestable, filesBinary,
      filesTouched: touched.size, coverage, full, untouched });
    arm.trials++;
    if (coverage !== null) { arm.coverageSum += coverage; arm.measurable++; }
    if (full) arm.full++;
    if (item.kind !== 'real') continue;
    const bucket = full ? arm.recall.full : arm.recall.partial;
    const output = inputs.get(trial)?.output;
    const matches = output && judges.map(j => cachedJudgment(cache, j, item, output, secrets)?.matches);
    if (matches?.length !== 2 || !matches.every(Boolean)) {
      arm.unjudged++;
      bucket.unjudged++;
      continue;
    }
    bucket.trials++;
    for (const decision of requiredGoldDecisions(item, output, matches)) {
      bucket.gold++;
      if (decision.caught) { bucket.caught++; continue; }
      const defect = item.defects[Number(decision.id.slice(1)) - 1];
      const kind = attribute(defect, changed, touched);
      for (const counts of [arm.attribution, overall]) { counts.misses++; counts[kind]++; }
    }
  }
  const arms = [...groups.values()].map(({ coverageSum, measurable, full, ...arm }) => {
    for (const bucket of Object.values(arm.recall)) {
      bucket.rate = ratio(bucket.caught, bucket.gold);
      bucket.wilson95 = wilson(bucket.caught, bucket.gold);
    }
    return { ...arm, meanCoverage: ratio(coverageSum, measurable), fullShare: ratio(full, arm.trials),
      attribution: summarizeMisses(arm.attribution) };
  });
  return { note, judges, skipped, arms, overall: summarizeMisses(overall), rows };
}

function cacheJudges(cache) {
  const targets = new Map();
  if (existsSync(cache)) for (const name of readdirSync(cache)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const { judge } = JSON.parse(readFileSync(join(cache, name)));
    if (!judge) continue;
    const target = targetOf(judge);
    targets.set(JSON.stringify(target), target);
  }
  if (targets.size > 2) throw new Error('Ambiguous cache, supply two --judge targets');
  return [...targets.values()];
}

export function main(args) {
  const string = { type: 'string' };
  const { values } = parseArgs({ args, options: {
    runs: string, cases: string, cache: string, limitless: string, judge: { ...string, multiple: true },
    'pass-auth': { type: 'boolean' }, json: { type: 'boolean' },
  } });
  if (!values.runs) throw new Error('Required: --runs <dir>');
  if (values.judge && values.judge.length !== 2) throw new Error('exactly two --judge flags are required');
  const cache = values.cache ?? join(values.runs, 'cache');
  const judges = values.judge?.map(targetOf) ?? cacheJudges(cache);
  const secrets = secretsForAuth(values['pass-auth']);
  const result = report(values, judges, cache, values['pass-auth'] ? secrets : []);
  if (values.json) console.log(redact(JSON.stringify(result), secrets));
  else {
    const { note, ...data } = result;
    console.log(note);
    console.log(redact(JSON.stringify(data, null, 2), secrets));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2));
