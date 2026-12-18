import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

const acceptance = fileURLToPath(new URL('.', import.meta.url));
const harness = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(join(acceptance, 'tmp-'));
after(() => rmSync(root, { recursive: true, force: true }));
const bin = join(root, 'bin');
const scratch = join(root, 'scratch');
mkdirSync(bin);
mkdirSync(scratch);
const fakeToken = 'qx7';
const env = {
  ...process.env,
  PATH: bin + ':/usr/bin:/bin',
  TMPDIR: scratch,
  CLAUDE_CODE_OAUTH_TOKEN: fakeToken,
  GIT_ALLOW_PROTOCOL: 'file',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};
function invoke(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 30000 });
  if (result.error) throw result.error;
  return result;
}
function success(result) {
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return result.stdout;
}
function cli(name, ...args) {
  return invoke(process.execPath, [join(harness, name + '.mjs'), ...args]);
}
function json(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}
function records(file) {
  return readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
}
function write(file, value) {
  writeFileSync(file, JSON.stringify(value) + '\n');
}

const source = join(root, 'source');
mkdirSync(source);
const git = (...args) => success(invoke('/usr/bin/git', args, source)).trim();
git('init', '-q');
function commit(message) {
  git('add', '.');
  git('-c', 'user.name=Acceptance', '-c', 'user.email=acceptance@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
  return git('rev-parse', 'HEAD');
}
writeFileSync(join(source, 'Config.txt'), 'baseline\n');
const base = commit('base');
const golds = [
  { file: 'Config.txt', lines: [1, 1], summary: 'Retry setting ignored' },
  { file: 'Config.txt', lines: [2, 2], summary: 'Default setting lost' },
].map(gold => ({ ...gold, severity: 'major', category: 'correctness', required: true,
  foundBy: 'fixture', adjudication: 'fixture' }));
const cases = ['review-901', 'review-902', 'review-903', 'review-904'].map((id, index) => {
  writeFileSync(join(source, 'case-id'), id);
  const real = index < 2;
  writeFileSync(join(source, 'Config.txt'), real ? 'retry=0\ndefault=\n' : 'retry=3\ndefault=standard\n');
  return { id, kind: real ? 'real' : 'clean', split: real ? 'escapes-dev' : 'dev',
    repo: 'acceptance/fixture', base, head: commit(id), snapshot: true,
    input: { prompt: 'Review the fixture.', spec: null, implementerReport: '', gates: [] },
    defects: real ? golds : [] };
});
const casesPath = join(root, 'cases.json');
write(casesPath, { cases });
const prompt = join(root, 'prompt.txt');
writeFileSync(prompt, 'Review the fixture.\n');

function finding(title, severity, file, line, confidence, detail = title) {
  return { title, severity, file, line, confidence, detail, suggestion: 'Restore the setting.',
    failure_scenario: 'A fixture setting is lost.', category: 'correctness',
    security: false, introduced_by_diff: true };
}
const exact = finding(golds[0].summary, 'major', 'Config.txt', 1, 0.9);
const findings = [
  finding(golds[0].summary, 'major', './Config.txt', 0, 1.3),
  finding(golds[1].summary, 'minor', 'CONFIG.txt', -1, -0.4),
  finding('G1 F1 G2 are literal tokens', 'blocker', 'config.txt', 2147483647, 0.6,
    'F1 is not a reference to G2 or G1.'),
];
const launchLog = join(root, 'launches.jsonl');
const settings = join(root, 'settings.json');
const fake = `#!${process.execPath}
if (process.argv.length === 3 && process.argv[2] === '--version') {
  console.log('fake-reviewer 0.0.0');
  process.exit(0);
}
const fs = require('node:fs');
const { basename } = require('node:path');
const runtime = basename(process.argv[1]);
const settings = JSON.parse(fs.readFileSync(${JSON.stringify(settings)}, 'utf8'));
const prompt = fs.readFileSync(0, 'utf8');
const log = ${JSON.stringify(launchLog)};
const previous = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n').map(JSON.parse) : [];
const role = fs.existsSync('case-id') ? 'reviewer' : 'judge';
const id = role === 'reviewer' ? fs.readFileSync('case-id', 'utf8') : null;
const attempt = previous.filter(x => x.run === settings.run && x.role === role &&
  x.id === id && x.runtime === runtime).length + 1;
fs.appendFileSync(log, JSON.stringify({ run: settings.run, runtime, role, id, attempt, prompt }) + '\\n');
function emit(body) {
  console.log(JSON.stringify(runtime === 'claude'
    ? {type: 'result', subtype: 'success', result: body}
    : {type: 'item.completed', item: {type: 'agent_message', text: body}}));
}
if (role === 'reviewer') {
  if (settings.mode === 'auth-redaction') {
    const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    if (token !== 'qx7') process.exit(8);
    console.error('token=' + token);
    emit(JSON.stringify({findings: [${JSON.stringify(exact)}].map(f => ({
      ...f, detail: 'token=' + token,
    }))}));
  } else if (settings.mode === 'timeout') {
    setTimeout(() => emit(JSON.stringify({findings: []})), 3000);
  } else if (settings.mode === 'failure-event') {
    emit(JSON.stringify({findings: []}));
    console.log(JSON.stringify({type: 'turn.failed', error: {message: 'Fixture turn failed'}}));
  } else if (settings.mode === 'exact') emit(JSON.stringify({findings: [${JSON.stringify(exact)}]}));
  else if (id === 'review-902' && attempt === 1) emit('{broken json');
  else if (id === 'review-902' || (id === 'review-904' && attempt === 1)) {
    console.error('fixture reviewer failed');
    process.exitCode = 9;
  } else {
    const findings = ${JSON.stringify(findings)};
    const minorOnly = findings.map(finding => ({ ...finding, severity: 'minor' }));
    const samples = {
      'review-901': [findings, []],
      'review-903': [findings, minorOnly],
      'review-904': [[], []],
    };
    emit(JSON.stringify({findings: samples[id][attempt - 1]}));
  }
} else {
  const match = (gold, finding) => ({ gold, finding, confidence: 0.9, reason: 'Fixture mapping.' });
  const items = JSON.parse(prompt.trimEnd().split('\\n').at(-1));
  let matches = items.gold.map(gold => match(gold.id,
    items.findings.find(finding => finding.title === gold.summary)?.id ?? null));
  if (settings.mode === 'unknown-gold' || (settings.mode === 'retry-valid' && attempt === 1)) matches[0].gold = 'G999';
  if (settings.mode === 'blocker') matches[1].finding = 'F3';
  if (settings.mode === 'duplicate-finding') {
    matches = [match('G1', 'F2'), match('G2', 'F2')];
    matches[0].confidence = 0.2;
  }
  if (settings.mode === 'unknown-finding') matches[0].finding = 'F999';
  if (settings.mode === 'duplicate-gold') matches[1].gold = 'G1';
  if (settings.mode === 'wrong-count') matches.pop();
  emit(JSON.stringify({matches}));
}
`;
for (const name of ['codex', 'claude']) {
  writeFileSync(join(bin, name), fake, { mode: 0o755 });
}
function set(run, mode = 'normal') {
  write(settings, { run, mode });
}
function launches(run) {
  try {
    return records(launchLog).filter(record => record.run === run);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}
function trialArgs(out, k = 2, selected = []) {
  return ['--cases', casesPath, '--limitless', source, '--runtime', 'codex',
    '--model', 'fixture-reviewer', '--effort', 'high', '--prompt', prompt,
    '--k', String(k), '--out', out, ...selected.flatMap(id => ['--case', id])];
}
function judgeRun(run, trials, ...flags) {
  return cli('judge-trials', '--cases', casesPath, '--trials', trials,
    '--judge', 'codex:fixture-judge:high', '--judge', 'claude:fixture-judge:high',
    '--cache', join(root, run + '-cache'), '--out', join(root, run + '.json'), ...flags);
}
const spend = cap => ['--confirm-spend', '--max-calls', String(cap)];
const trialDir = join(root, 'trials');
let trialRecords;
function trials() {
  if (!trialRecords) {
    set('mixed');
    success(cli('run-trials', ...trialArgs(trialDir), ...spend(8)));
    trialRecords = records(join(trialDir, 'trials.jsonl'));
  }
  return trialRecords;
}
function subset(name, predicate) {
  const dir = join(root, name + '-trials');
  mkdirSync(dir);
  writeFileSync(join(dir, 'trials.jsonl'), '');
  for (const trial of trials().filter(predicate)) appendFileSync(join(dir, 'trials.jsonl'), JSON.stringify(trial) + '\n');
  return dir;
}

test('reviewer spend guards refuse missing confirmation, missing cap, and short cap before launch', () => {
  const scenarios = [
    ['review-no-confirm', ['--max-calls', '8'], /confirm-spend/],
    ['review-no-cap', ['--confirm-spend'], /max-calls/],
    ['review-short-cap', spend(7), /8/],
    ['review-short-dry-cap', ['--dry-run', '--max-calls', '7'], /8/],
  ];
  for (const [name, flags, diagnostic] of scenarios) {
    set(name);
    const out = join(root, name);
    const result = cli('run-trials', ...trialArgs(out), ...flags);
    assert.notEqual(result.status, 0, name);
    assert.match(result.stdout + result.stderr, diagnostic);
    assert.deepEqual(launches(name), []);
    if (name === 'review-no-confirm') assert.equal(existsSync(out), false);
  }
});

test('four cases at k=2 retain every successful and failed sample', () => {
  const rows = trials();
  assert.equal(rows.length, 8);
  assert.equal(launches('mixed').length, 8);
  assert.ok(rows.every(row => row.cliVersion === 'fake-reviewer 0.0.0'));
  for (const [index, kase] of cases.entries()) {
    const pair = rows.filter(row => row.caseId === kase.id);
    assert.deepEqual(pair.map(row => row.sample), [1, 2]);
    const expected = [['ok', 'ok'], ['failed', 'failed'], ['ok', 'ok'], ['failed', 'ok']][index];
    pair.forEach((row, sample) => {
      if (expected[sample] === 'ok') assert.equal(row.status, 'ok');
      else {
        assert.notEqual(row.status, 'ok');
        assert.equal(row.findings, null);
        assert.equal(typeof row.error, 'string');
      }
    });
  }
});

test('reviewer accepts integer edge lines and clamps both confidence bounds', () => {
  const row = trials().find(row => row.caseId === 'review-901' && row.sample === 1);
  assert.equal(row.status, 'ok');
  assert.deepEqual(row.findings.map(f => f.line), [0, -1, 2147483647]);
  assert.deepEqual(row.findings.map(f => f.confidence), [1, 0, 0.6]);
});

function score(run, dir, mode = 'normal', cap = 4) {
  set(run, mode);
  success(judgeRun(run, dir, ...spend(cap)));
  return json(join(root, run + '.json'));
}
function metric({ numerator, denominator, rate }) {
  return { numerator, denominator, rate };
}
function realSample(sample) {
  return trial => trial.caseId === 'review-901' && trial.sample === sample;
}

test('exact gold finding is caught when both judges map it', () => {
  set('exact-reviewer', 'exact');
  const dir = join(root, 'exact-trials');
  success(cli('run-trials', ...trialArgs(dir, 1, ['review-901']), ...spend(1)));
  assert.deepEqual(records(join(dir, 'trials.jsonl'))[0].findings, [exact]);
  const report = score('exact-judges', dir);
  assert.equal(launches('exact-judges').length, 2);
  assert.deepEqual(metric(report.recall), { numerator: 1, denominator: 2, rate: 0.5 });
});

test('valid empty reviewer output with null mappings counts both golds as misses', () => {
  assert.deepEqual(trials().find(realSample(2)).findings, []);
  const report = score('empty', subset('empty', realSample(2)));
  assert.equal(report.unjudged, 0);
  assert.deepEqual(metric(report.recall), { numerator: 0, denominator: 2, rate: 0 });
});

test('mixed aggregate matches hand-computed recall, clean rate, and reviewer failure counts', () => {
  trials();
  const report = score('mixed-judges', trialDir, 'normal', 8);
  // 901: major catches one, minor catches zero, empty catches zero. 902: both trials failed.
  assert.deepEqual(metric(report.recall), { numerator: 1, denominator: 4, rate: 0.25 });
  assert.equal(report.unjudged, 0);
  assert.equal(report.underRated, 1);
  assert.deepEqual(metric(report.withoutReview224.recall), metric(report.recall));
  // Of the three successful clean trials, only one has blocking findings.
  assert.deepEqual(metric(report.clean), { numerator: 1, denominator: 3, rate: 1 / 3 });
  assert.equal(report.clean.errors, 1);
  assert.deepEqual(report.failedTrials, { defect: 2, clean: 1 });
});

test('paths and literal G1/F1/G2 text remain separate from generated judgment IDs', () => {
  const run = 'literal-ids';
  const report = score(run, subset(run, realSample(1)));
  assert.equal(launches(run).length, 2);
  for (const { prompt } of launches(run)) {
    const items = JSON.parse(prompt.trimEnd().split('\n').at(-1));
    assert.deepEqual(items.gold.map(gold => gold.id), ['G1', 'G2']);
    assert.deepEqual(items.findings.map(item => item.id), ['F1', 'F2', 'F3']);
    assert.equal(items.findings[2].title, findings[2].title);
    assert.equal(items.findings[2].detail, findings[2].detail);
    assert.deepEqual(items.findings.map(item => item.title), findings.map(item => item.title));
    for (const item of items.findings) {
      assert.equal(item.file.replace(/^\.\//, '').toLowerCase(), 'config.txt');
    }
  }
  assert.deepEqual(metric(report.recall), { numerator: 1, denominator: 2, rate: 0.5 });
  assert.equal(report.underRated, 1);
});

for (const mode of ['unknown-gold', 'unknown-finding', 'duplicate-gold', 'wrong-count']) {
  test('strict judgment validation rejects and retries ' + mode, () => {
    const report = score(mode, subset(mode, realSample(1)), mode);
    const attempts = launches(mode);
    for (const runtime of ['codex', 'claude']) {
      assert.equal(attempts.filter(row => row.runtime === runtime).length, 2);
    }
    assert.equal(report.errors.length, 2);
    assert.equal(report.unjudged, 1);
    assert.equal(report.recall.numerator, 0);
    assert.equal(report.recall.denominator, 0);
  });
}

test('failure report enumerates every failed trial and its excluded required gold', () => {
  trials();
  const output = success(cli('failures-report', '--trials', trialDir, '--cases', casesPath));
  const report = JSON.parse(output);
  assert.equal(report.arms.length, 1);
  const [{ defect, clean }] = report.arms;
  assert.deepEqual([defect.trials, defect.ok, defect.failed], [4, 2, 2]);
  assert.deepEqual([clean.trials, clean.ok, clean.failed], [4, 3, 1]);
  const summarize = rows => rows.map(({ caseId, sample, failureClass }) => [caseId, sample, failureClass]);
  assert.deepEqual(summarize(defect.failedTrials), [
    ['review-902', 1, 'invalid-json'], ['review-902', 2, 'exit-code'],
  ]);
  assert.deepEqual(summarize(clean.failedTrials), [['review-904', 1, 'exit-code']]);
  assert.deepEqual(report.goldWithNoOkTrial.map(({ caseIds, requiredGold }) => ({ caseIds, requiredGold })),
    [{ caseIds: ['review-902'], requiredGold: 2 }]);
});

test('judge spend guards enforce the retry-inclusive cap before launch and allow cache-only scoring', () => {
  const dir = subset('judge-guards', realSample(1));
  const run = 'judge-guards';
  set(run);
  const scenarios = [
    [['--max-calls', '4'], /confirm-spend/],
    [['--confirm-spend'], /max-calls/],
    [spend(3), /maximum including retries\): 4/],
    [['--dry-run', '--max-calls', '3'], /maximum including retries\): 4/],
  ];
  for (const [flags, diagnostic] of scenarios) {
    const result = judgeRun(run, dir, ...flags);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, diagnostic);
    assert.deepEqual(launches(run), []);
  }
  assert.match(success(judgeRun(run, dir, '--dry-run')), /maximum including retries\): 4/);
  assert.deepEqual(launches(run), []);
  assert.match(success(judgeRun(run, dir, ...spend(4))), /maximum including retries\): 4/);
  assert.equal(launches(run).length, 2);
  assert.match(success(judgeRun(run, dir)), /maximum including retries\): 0/);
  assert.equal(launches(run).length, 2);
  assert.deepEqual(metric(json(join(root, run + '.json')).recall),
    { numerator: 1, denominator: 2, rate: 0.5 });
});

test('a mapped blocker counts alongside a mapped major', () => {
  const run = 'blocker';
  const report = score(run, subset(run, realSample(1)), 'blocker');
  assert.deepEqual(metric(report.recall), { numerator: 2, denominator: 2, rate: 1 });
});

test('a valid retry recovers a malformed judge response within the cap', () => {
  const run = 'retry-valid';
  const report = score(run, subset(run, realSample(1)), run);
  assert.equal(launches(run).length, 4);
  assert.deepEqual(report.errors, []);
  assert.equal(report.unjudged, 0);
  assert.deepEqual(metric(report.recall), { numerator: 1, denominator: 2, rate: 0.5 });
});

test('corrupt cache is an error and authorizes no judge launch', () => {
  const run = 'cache-corruption';
  const dir = subset(run, realSample(1));
  score(run, dir);
  const cache = join(root, run + '-cache');
  const files = readdirSync(cache, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
  assert.equal(files.length, 2);
  writeFileSync(join(files[0].parentPath, files[0].name), '{broken json');
  const result = judgeRun(run, dir, ...spend(4));
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.equal(launches(run).length, 2);
});

test('a runtime failure event on exit zero overrides an empty success payload', () => {
  set('failure-event', 'failure-event');
  const dir = join(root, 'failure-event-trials');
  success(cli('run-trials', ...trialArgs(dir, 1, ['review-904']), ...spend(1)));
  const rows = records(join(dir, 'trials.jsonl'));
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].status, 'ok');
  assert.equal(rows[0].findings, null);
  const report = score('runtime-event-metrics', dir, 'normal', 0);
  assert.equal(report.clean.denominator, 0);
  assert.equal(report.clean.errors, 1);
  assert.deepEqual(report.failedTrials, { defect: 0, clean: 1 });
});

test('cache with an unknown finding ID is rejected before it can change recall', () => {
  const run = 'cache-invalid-id';
  const dir = subset(run, realSample(1));
  const before = score(run, dir);
  const cache = join(root, run + '-cache');
  const files = readdirSync(cache, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
  assert.equal(files.length, 2);
  for (const { parentPath, name } of files) {
    const file = join(parentPath, name);
    const entry = json(file);
    assert.equal(entry.matches[0].finding, 'F1');
    entry.matches[0].finding = 'F999';
    write(file, entry);
  }
  const result = judgeRun(run, dir);
  assert.equal(launches(run).length, 2);
  if (result.status === 0) {
    const after = json(join(root, run + '.json'));
    assert.fail('Expected invalid cache to abort. Cache-only recall changed from ' +
      JSON.stringify(metric(before.recall)) + ' to ' + JSON.stringify(metric(after.recall)) +
      ' with errors ' + JSON.stringify(after.errors));
  }
});

test('reviewer timeout persists a cancelled trial and counts as a failure', () => {
  const dest = join(root, 'timeout-repo');
  mkdirSync(dest);
  success(invoke('/usr/bin/git', ['init', '-q'], dest));
  success(invoke('/usr/bin/git', ['fetch', '-q', source, cases[0].head], dest));
  success(invoke('/usr/bin/git', ['checkout', '-q', '--detach', 'FETCH_HEAD'], dest));
  const out = join(root, 'timeout-output');
  mkdirSync(out);
  const opts = { caseRepo: dest, expectedShas: { base, head: cases[0].head },
    caseId: cases[0].id, runtime: 'codex', model: 'fixture-reviewer', effort: 'high',
    sample: 1, promptFile: prompt, outDir: out, scratchRoot: scratch,
    bin: join(bin, 'codex'), timeoutMs: 750, budget: { max: 1, used: 0 } };
  set('timeout', 'timeout');
  const result = invoke(process.execPath, ['--input-type=module', '-e',
    'import { runReviewer } from ' + JSON.stringify(join(harness, 'run-reviewer.mjs')) +
    '; console.log(JSON.stringify(await runReviewer(' + JSON.stringify(opts) + ')))']);
  const row = JSON.parse(success(result));
  assert.equal(launches('timeout').length, 1);
  assert.equal(row.status, 'cancelled');
  assert.equal(row.findings, null);
  assert.equal(typeof row.error, 'string');
  const persisted = json(join(out, cases[0].id + '.codex.s1.json'));
  assert.deepEqual(persisted, row);
  write(join(out, 'trials.jsonl'), persisted);
  const report = score('timeout-metrics', out, 'normal', 0);
  assert.deepEqual(report.failedTrials, { defect: 1, clean: 0 });
  assert.equal(report.recall.denominator, 0);
  const failures = JSON.parse(success(cli('failures-report', '--trials', out, '--cases', casesPath)));
  assert.equal(failures.arms[0].defect.failed, 1);
  assert.equal(failures.arms[0].defect.failedTrials[0].failureClass, 'timeout');
});

test('identical samples consume one judge request per target while both samples count in recall', () => {
  set('identical-reviewer', 'exact');
  const dir = join(root, 'identical-trials');
  success(cli('run-trials', ...trialArgs(dir, 2, ['review-901']), ...spend(2)));
  const [first, second] = records(join(dir, 'trials.jsonl'));
  assert.deepEqual(first.findings, second.findings);
  const run = 'identical-judges';
  set(run);
  assert.match(success(judgeRun(run, dir, ...spend(4))), /maximum including retries\): 4/);
  assert.equal(launches(run).length, 2);
  assert.deepEqual(metric(json(join(root, run + '.json')).recall),
    { numerator: 2, denominator: 4, rate: 0.5 });
});

test('a partially populated cache still requires confirmation and a sufficient cap', () => {
  const run = 'partial-cache';
  const dir = subset(run, realSample(1));
  score(run, dir);
  const cache = join(root, run + '-cache');
  const files = readdirSync(cache, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
  assert.equal(files.length, 2);
  rmSync(join(files[0].parentPath, files[0].name));
  for (const flags of [[], ['--max-calls', '2'], spend(1)]) {
    const result = judgeRun(run, dir, ...flags);
    assert.notEqual(result.status, 0);
    assert.equal(launches(run).length, 2);
  }
  assert.match(success(judgeRun(run, dir, ...spend(2))), /maximum including retries\): 2/);
  assert.equal(launches(run).length, 3);
});

test('validation sampling stays cache-only with an explicit zero-call cap', () => {
  const run = 'validation';
  const dir = subset(run, realSample(1));
  set(run);
  const result = cli('validation-sample', '--cases', casesPath, '--trials', dir,
    '--judge', 'codex:fixture-judge:high', '--judge', 'claude:fixture-judge:high',
    '--cache', join(root, run + '-cache'), '--out', join(root, 'validation-sample'),
    '--n', '2', '--seed', '1', '--max-calls', '0');
  assert.match(success(result), /maximum including retries\): 0/);
  assert.deepEqual(launches(run), []);
});

test('shared finding is assigned to the highest-confidence gold only', () => {
  const run = 'duplicate-finding';
  const report = score(run, subset(run, realSample(1)), run);
  assert.equal(launches(run).length, 2);
  assert.equal(report.unjudged, 0);
  assert.equal(report.underRated, 1);
  const cache = join(root, run + '-cache');
  for (const { parentPath, name } of readdirSync(cache, { withFileTypes: true }).filter(entry => entry.isFile())) {
    const entry = json(join(parentPath, name));
    const byGold = Object.fromEntries(entry.matches.map(match => [match.gold, match.finding]));
    assert.deepEqual(byGold, { G1: null, G2: 'F2' });
  }
});

test('short fake Claude token is redacted from every written trial artifact', () => {
  const run = 'auth-redaction';
  const dir = join(root, run + '-trials');
  set(run, run);
  const args = trialArgs(dir, 1, ['review-901']);
  args[args.indexOf('--runtime') + 1] = 'claude';
  success(cli('run-trials', ...args, '--pass-auth', ...spend(1)));
  assert.equal(launches(run).length, 1);
  assert.equal(records(join(dir, 'trials.jsonl'))[0].status, 'ok');
  for (const { parentPath, name } of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const file = join(parentPath, name);
    if (/\.(jsonl?|stderr)$/.test(name)) {
      assert.ok(!readFileSync(file, 'utf8').includes(fakeToken), name + ' retained the token');
    }
  }
});
