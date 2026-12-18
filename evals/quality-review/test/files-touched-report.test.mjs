import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildCaseRepo, git } from '../case-repo.mjs';
import { keyFor, targetOf, wilson } from '../judge.mjs';

const script = fileURLToPath(new URL('../files-touched-report.mjs', import.meta.url));
const token = 'dummy-secret-for-cache';
const alpha = 'const alpha = 12;', beta = 'const beta = 34;', shared = 'common line';
const jsonl = events => events.map(JSON.stringify).join('\n');
const claude = [
  { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', id: 'r' }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'r', content: '   12→' + alpha }] } },
  { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', id: 'd', input: { command: 'git diff' } }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'd', content: [{ type: 'text', text: '-' + beta }] }] } },
];
// codex-run17.jsonl, with a shorter command and output.
const codex = [
  { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'deleted.js ' + beta } },
  { type: 'item.completed', item: { id: 'item_1', type: 'command_execution',
    command: "/bin/zsh -lc 'cat deleted.js # " + beta + "'", aggregated_output: alpha + '\n' + shared + '\n',
    exit_code: 0, status: 'completed' } },
];

function fixture(t, binaryOnly = false) {
  const root = mkdtempSync(join(tmpdir(), 'qr-touched-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'source'), cache = join(root, 'cache'), cases = join(root, 'cases.json');
  mkdirSync(repo); mkdirSync(cache);
  git(repo, 'init', '-q', '--template=');
  function commit(name) {
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', name);
    return git(repo, 'rev-parse', 'HEAD');
  }
  writeFileSync(join(repo, 'deleted.js'), beta);
  const base = commit('base');
  if (binaryOnly) writeFileSync(join(repo, 'binary'), alpha + '\0');
  else {
    rmSync(join(repo, 'deleted.js'));
    writeFileSync(join(repo, 'alpha.js'), [alpha, alpha, shared].join('\n'));
    writeFileSync(join(repo, 'short'), ['abc', '  ' + shared, '!!!!!!!!!!'].join('\n'));
  }
  const head = commit('head');
  const item = { id: 'case', kind: 'real', base, head, defects: ['alpha.js', 'deleted.js', 'outside', 'alpha.js']
    .map(file => ({ file, lines: [1, 1], required: true, summary: 'bug' })) };
  writeFileSync(cases, JSON.stringify({ cases: [item] }));
  const trial = { caseId: item.id, repo, base, head, status: 'ok', sample: 1, runtime: 'claude',
    findings: [{ file: 'alpha.js', line: 1, severity: 'major', title: token, detail: 'detail', suggestion: 'fix',
      failure_scenario: 'input', category: 'correctness', introduced_by_diff: true, security: false, confidence: 1 }] };
  function run(rows, ...flags) {
    writeFileSync(join(root, 'trials.jsonl'), jsonl(rows));
    return JSON.parse(execFileSync(process.execPath, [script, '--runs', root, '--cases', cases, '--json', ...flags],
      { env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: token } }));
  }
  function transcript(row, events) {
    writeFileSync(join(root, `case.${row.runtime}.s${row.sample}.jsonl`), jsonl(events));
  }
  function judge(row, secrets = []) {
    for (const target of ['codex:one', 'claude:two']) {
      const judge = targetOf(target);
      const matches = item.defects.map((_, i) => ({
        gold: `G${i + 1}`, finding: row.findings.length && i === 3 ? 'F1' : null, confidence: 1, reason: 'fixture',
      }));
      writeFileSync(join(cache, keyFor(judge, item, row.findings, secrets) + '.json'), JSON.stringify({ judge, matches }));
    }
  }
  return { root, trial, run, transcript, judge };
}

test('Read and diff show both eligible files, Codex command and agent text do not count', t => {
  const { trial, run, transcript, judge } = fixture(t);
  const other = { ...trial, runtime: 'codex' };
  transcript(trial, claude);
  transcript(other, codex);
  judge(trial);
  const result = run([trial, other, { ...trial, status: 'cancelled', sample: 3 }]);
  assert.match(result.note, /outside every pre-registered decision rule/);
  assert.equal(result.skipped, 1);
  const [full, partial] = result.rows;
  assert.equal(full.filesChanged, 3);
  assert.equal(full.filesUntestable, 1);
  assert.equal(full.filesTouched, 2);
  assert.equal(full.coverage, 1);
  assert.equal(full.full, true);
  assert.deepEqual(full.untouched, []);
  assert.equal(partial.filesTouched, 1);
  assert.equal(partial.coverage, 0.5);
  assert.equal(partial.full, false);
  assert.deepEqual(partial.untouched, ['deleted.js']);
  assert.deepEqual(result.arms[1].attribution, {
    misses: 3, touched: 1, untouched: 1, unknown: 1, untouchedShare: 0.5, wilson95: wilson(1, 2),
  });
  assert.deepEqual(result.overall, {
    misses: 6, touched: 3, untouched: 1, unknown: 2, untouchedShare: 0.25, wilson95: wilson(1, 4),
  });
});

test('pooled recall splits within an arm and uses the authenticated cache key', t => {
  const { trial, run, transcript, judge } = fixture(t);
  const second = { ...trial, sample: 2, findings: [] };
  transcript(trial, claude);
  transcript(second, [...claude.slice(0, 2), { type: 'user', message: { content: [{ type: 'text', text: beta }] } }]);
  judge(trial, [token]);
  judge(second);
  const rows = [trial, second];
  assert.equal(run(rows).arms[0].recall.full.unjudged, 1);
  const [arm] = run(rows, '--pass-auth', '--judge', 'codex:one', '--judge', 'claude:two').arms;
  assert.equal(arm.unjudged, 0);
  assert.equal(arm.meanCoverage, 0.75);
  assert.equal(arm.fullShare, 0.5);
  assert.deepEqual(arm.recall.full, { trials: 1, caught: 1, gold: 4, unjudged: 0, rate: 0.25, wilson95: wilson(1, 4) });
  assert.equal(arm.recall.partial.rate, 0);
});

test('binary-only rebuilt snapshots have undefined coverage', t => {
  const { root, trial, run, transcript } = fixture(t, true);
  const pins = buildCaseRepo({ sourceRepo: trial.repo, base: trial.base, head: trial.head, dest: join(root, 'case') });
  transcript(trial, claude);
  const result = run([{ ...trial, ...pins, repo: 'owner/project' }], '--limitless', trial.repo);
  assert.equal(result.rows[0].filesBinary, 1);
  assert.equal(result.rows[0].coverage, null);
  assert.equal(result.rows[0].full, false);
  assert.equal(result.arms[0].meanCoverage, null);
});
