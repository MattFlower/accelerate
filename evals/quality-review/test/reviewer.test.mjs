import { callBudget } from '../call-budget.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { git, buildCaseRepo } from '../case-repo.mjs';
import { changedInstructionFiles } from '../isolated-env.mjs';
import { buildArgv, runReviewer, parseTranscript, validateFindings } from '../run-reviewer.mjs';

const finding = { severity: 'major', security: false, file: 'x', line: 1, title: 'Broken', detail: 'Details', suggestion: 'Fix',
  failure_scenario: 'Input x', category: 'correctness', confidence: 0.9, introduced_by_diff: true };
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'qr-review-test-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source'); mkdirSync(source); git(source, 'init', '-q', '--template=');
  writeFileSync(join(source, 'AGENTS.md'), 'base'); git(source, 'add', '.'); git(source, 'commit', '-qm', 'base');
  const base = git(source, 'rev-parse', 'HEAD');
  writeFileSync(join(source, 'AGENTS.md'), 'head'); mkdirSync(join(source, '.claude')); writeFileSync(join(source, '.claude/settings.json'), '{}');
  mkdirSync(join(source, '.agents')); writeFileSync(join(source, '.agents/rules'), 'rules');
  git(source, 'add', '.'); git(source, 'commit', '-qm', 'head'); const head = git(source, 'rev-parse', 'HEAD');
  const caseRepo = join(root, 'case'), expectedShas = buildCaseRepo({ sourceRepo: source, base, head, dest: caseRepo });
  const promptFile = join(root, 'prompt'); writeFileSync(promptFile, Buffer.from('exact prompt\r\n\u00e9\n\0'));
  return { budget: callBudget(10), root, source, base, head, caseRepo, expectedShas, promptFile, caseId: 'test-1', model: 'fake-model', effort: 'high', sample: 1, outDir: join(root, 'out'), scratchRoot: root };
}
const dismissal = { file: 'x', line: 1, title: 'Resolved', reason: 'disproved', why_dropped: 'Guard rejects it', evidence: 'x:2' };
function fake(opts, runtime, mode) {
  const bin = join(opts.root, runtime), marker = join(opts.root, 'received.json');
  writeFileSync(bin, `#!${process.execPath}
import { writeFileSync } from 'node:fs';
const chunks=[]; for await (const b of process.stdin) chunks.push(b);
if (process.argv[2] === '--version') {
  if (chunks.length || process.argv.length !== 3) process.exit(9);
  if (${JSON.stringify(mode)} === 'bad-version') process.exit(8);
  console.log('  fake-cli 1.2  ');
  process.exit(0);
}
writeFileSync(${JSON.stringify(marker)}, JSON.stringify({env: process.env, prompt:Buffer.concat(chunks).toString('base64'), argv:process.argv.slice(2)}));
const emit = e => console.log(JSON.stringify(e));
const runtime=${JSON.stringify(runtime)}, mode=${JSON.stringify(mode)};
if(mode==='hang') { setInterval(()=>{},1000); } else {
const output=mode==='invalid'?{findings:[{severity:'critical'}]}:mode==='finding'?{findings:[${JSON.stringify(finding)}]}:{findings:[]};
if(mode==='dropped') output.dropped = [${JSON.stringify(dismissal)}];
if(runtime==='codex') {
emit({type:'thread.started',thread_id:'t'});
for(const phase of ['item.started','item.completed']) emit({type:phase,item:{id:'s1',type:'command_execution',command:'git diff'}});
emit({type:'item.completed',item:{id:'s2',type:'command_execution',command:'git show'}});
emit({type:'item.started',item:{id:'m1',type:'mcp_tool_call',server:'test',tool:'read'}});
emit({type:'item.completed',item:{id:'m1',type:'mcp_tool_call',server:'test',tool:'read'}});
if(mode!=='missing') emit({type:'item.completed',item:{id:'a',type:'agent_message',text:mode==='garbage'?'garbage':JSON.stringify(output)}});
emit({type:'turn.completed',usage:{input_tokens:100,cached_input_tokens:0,output_tokens:20}});
} else {
emit({type:'system',subtype:'init',model:'reported-model',claude_code_version:'1.2'});
emit({type:'assistant',message:{content:[{type:'tool_use',id:'r1',name:'Read',input:{}},{type:'tool_use',id:'g1',name:'Grep',input:{}},{type:'tool_use',id:'r2',name:'Read',input:{}}]}});
if(mode!=='missing') emit({type:'result',subtype:'success',num_turns:4,is_error:false,...(mode==='garbage'?{result:'garbage'}:{structured_output:output})});
}
if(mode==='rawgarbage') console.log('not JSONL');
console.error('fake stderr'); process.exitCode=mode==='exit'?7:0;
}
`, { mode: 0o755 });
  return { bin, marker };
}
test('changed instructions include edits and added configuration, including .agents', t => {
  const f = fixture(t);
  assert.deepEqual(changedInstructionFiles(f.caseRepo), [
    { status: 'A', path: '.agents/rules' }, { status: 'A', path: '.claude/settings.json' }, { status: 'M', path: 'AGENTS.md' },
  ]);
  // Deleted and nested instructions are reported too, without touching checkout.
  mkdirSync(join(f.source, 'nested')); writeFileSync(join(f.source, 'nested/CLAUDE.md'), 'rules');
  rmSync(join(f.source, 'AGENTS.md')); git(f.source, 'add', '.'); git(f.source, 'commit', '-qm', 'delete');
  assert.deepEqual(changedInstructionFiles(f.source), [{ status: 'D', path: 'AGENTS.md' }, { status: 'A', path: 'nested/CLAUDE.md' }]);
});
for (const runtime of ['codex', 'claude']) {
  test(`${runtime}: isolated child, exact prompt bytes, provenance and tool counts`, async t => {
    const f = fixture(t), { bin, marker } = fake(f, runtime, 'empty');
    const old = process.env.FOO_SECRET; process.env.FOO_SECRET = 'parent-only-secret';
    t.after(() => { if (old === undefined) delete process.env.FOO_SECRET; else process.env.FOO_SECRET = old; });
    const result = await runReviewer({ ...f, runtime, bin });
    assert.equal(result.status, 'ok', result.error); assert.deepEqual(result.findings, []);
    assert.equal(result.cliVersion, 'fake-cli 1.2');
    assert.equal(result.cliVersionReported, runtime === 'claude' ? '1.2' : null);
    assert.equal(f.budget.used, 1);
    const received = JSON.parse(readFileSync(marker));
    for (const key of ['HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) assert.ok(received.env[key].startsWith(f.root + '/qr-env-'));
    assert.equal(received.env.FOO_SECRET, undefined);
    const bytes = readFileSync(f.promptFile);
    assert.deepEqual(Buffer.from(received.prompt, 'base64'), bytes);
    assert.equal(result.promptSha256, createHash('sha256').update(bytes).digest('hex'));
    assert.deepEqual(received.argv, buildArgv({ ...f, runtime }));
    assert.equal(result.base, f.expectedShas.base); assert.equal(result.head, f.expectedShas.head);
    assert.equal(result.modelReported, runtime === 'claude' ? 'reported-model' : null);
    assert.equal(result.turns, runtime === 'codex' ? 1 : 4);
    assert.equal(result.toolCallTotal, 3);
    assert.equal(result.turnCap, null);
    assert.deepEqual(result.toolCalls, runtime === 'codex' ? { shell: 2, 'test.read': 1 } : { Read: 2, Grep: 1 });
    assert.ok(result.instructionManifest.some(e => e.path === '.agents/rules'));
    assert.equal(result.instructionFilesChanged.length, 3);
    const prefix = join(f.outDir, `test-1.${runtime}.s1`);
    assert.deepEqual(result.tokens, runtime === 'codex'
      ? { input: 100, cachedInput: 0, cacheCreation: null, output: 20, reasoningOutput: null }
      : { input: null, cachedInput: null, cacheCreation: null, output: null, reasoningOutput: null });
    assert.equal(new Date(result.startedAt).toISOString(), result.startedAt);
    assert.deepEqual(JSON.parse(readFileSync(prefix + '.json')), result);
    assert.match(readFileSync(prefix + '.stderr', 'utf8'), /fake stderr/);
    assert.match(readFileSync(prefix + '.jsonl', 'utf8'), /result|turn.completed/);
  });
  for (const mode of ['finding', 'garbage', 'rawgarbage', 'invalid', 'missing', 'exit', 'hang']) test(`${runtime}: ${mode}`, async t => {
    const f = fixture(t), { bin } = fake(f, runtime, mode);
    const r = await runReviewer({ ...f, runtime, bin, timeoutMs: mode === 'hang' ? 100 : 5000 });
    assert.equal(r.status, mode === 'finding' ? 'ok' : mode === 'hang' ? 'cancelled' : 'error', r.error);
    assert.deepEqual(r.findings, mode === 'finding' ? [finding] : null);
    assert.equal(r.failureClass, {
      finding: null, garbage: 'invalid-json', rawgarbage: 'transcript-error', invalid: 'invalid-schema',
      missing: 'missing-final', exit: 'exit-code', hang: 'timeout',
    }[mode]);
    assert.deepEqual(r.stopReasons, []);
    assert.equal(r.refusalSuspected, false);
    assert.equal(r.okWithStopFlag, false);
    if (mode !== 'finding') assert.equal(typeof r.error, 'string');
    if (mode === 'exit') assert.equal(r.exitCode, 7);
    if (mode === 'hang') assert.deepEqual([r.turns, r.toolCallTotal, r.turnCap], [null, null, null]);
    if (mode === 'hang') assert.deepEqual(r.tokens, { input: null, cachedInput: null, cacheCreation: null, output: null, reasoningOutput: null });
  });
}
test('future history refuses before fake launch', async t => {
  const f = fixture(t), { bin, marker } = fake(f, 'codex', 'empty');
  git(f.caseRepo, 'commit', '--allow-empty', '-qm', 'future');
  await assert.rejects(runReviewer({ ...f, runtime: 'codex', bin }), /Check 5/);
  assert.equal(existsSync(marker), false);
});
test('argv is explicit about read-only, effort, schema and unattended settings', () => {
  const codex = buildArgv({ runtime: 'codex', caseRepo: '/tmp/case', model: 'm', effort: 'high' });
  assert.ok(codex.includes('read-only')); assert.ok(codex.includes('approval_policy="never"'));
  assert.ok(codex.includes('model_reasoning_effort="high"')); assert.ok(codex.includes('--output-schema')); assert.equal(codex.at(-1), '-');
  const claude = buildArgv({ runtime: 'claude', model: 'm', effort: 'high' });
  for (const argv of [codex, claude]) assert.doesNotMatch(argv.join(' '), /--max-turns|max_turns/);
  assert.equal(claude[claude.indexOf('--setting-sources') + 1], '');
  assert.equal(claude[claude.indexOf('--tools') + 1], 'Read,Grep,Glob,Bash');
  assert.equal(claude[claude.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.deepEqual(claude.slice(claude.indexOf('--allowedTools') + 1, claude.indexOf('--disallowedTools')),
    ['Read', 'Grep', 'Glob', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git status:*)']);
  assert.deepEqual(claude.slice(claude.indexOf('--disallowedTools') + 1, claude.indexOf('--effort')),
    ['Bash(git diff --output:*)', 'Bash(git diff --output=*)', 'Bash(git log --output:*)',
      'Bash(git log --output=*)', 'Bash(git show --output:*)', 'Bash(git show --output=*)']);
});
test('CLI refuses spend and dry-run prints keys without environment or prompt values', t => {
  const f = fixture(t), { bin, marker } = fake(f, 'codex', 'empty');
  const casesFile = join(f.root, 'cases.json');
  writeFileSync(casesFile, JSON.stringify({ cases: [{ id: f.caseId, repo: 'fixture/repo', split: 'dev', base: f.base, head: f.head }] }));
  const args = [resolve('evals/quality-review/run-trials.mjs'), '--cases', casesFile, '--limitless', f.source, '--runtime', 'codex', '--model', 'm', '--effort', 'high', '--prompt', f.promptFile, '--k', '2', '--out', f.outDir];
  const env = { ...process.env, PATH: `${f.root}:${process.env.PATH}`, FOO_SECRET: 'SECRET_VALUE_DO_NOT_PRINT', LANG: 'PRIVATE_LANG_VALUE' };
  const denied = spawnSync(process.execPath, args, { env, encoding: 'utf8' });
  assert.notEqual(denied.status, 0); assert.match(denied.stderr, /confirm-spend/); assert.equal(existsSync(marker), false);
  for (const extra of [[], ['--max-calls', '1']]) {
    const capped = spawnSync(process.execPath, [...args, '--confirm-spend', ...extra], { env, encoding: 'utf8' });
    assert.notEqual(capped.status, 0); assert.match(capped.stderr, /max-calls/); assert.equal(existsSync(marker), false);
  }
  const dry = spawnSync(process.execPath, [...args, '--dry-run'], { env, encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr); assert.equal(existsSync(marker), false);
  assert.ok(!dry.stdout.includes(env.FOO_SECRET)); assert.ok(!dry.stdout.includes(env.LANG)); assert.ok(!dry.stdout.includes('exact prompt'));
  const plans = dry.stdout.trim().split('\n').slice(1).map(JSON.parse); assert.deepEqual(plans.map(p => p.sample), [1, 2]);
  assert.ok(plans[0].envKeys.includes('HOME')); assert.ok(!plans[0].envKeys.includes('FOO_SECRET'));
  assert.ok(plans[0].argv.includes('--json'));
  assert.equal(existsSync(join(f.outDir, 'trials.jsonl')), false);
  assert.equal(bin, join(f.root, 'codex'));
});

test('parser rejects runtime failures and keeps counts on malformed output', () => {
  const codex = parseTranscript([
    {type:'item.completed',item:{id:'a',type:'command_execution'}},
    {type:'turn.failed',error:{message:'failure'}},
  ].map(JSON.stringify).join('\n'), 'codex');
  assert.equal(codex.error, 'failure'); assert.deepEqual(codex.toolCalls, {shell:1});
  assert.ok(parseTranscript('{"type":"result","is_error":true,"subtype":"error_max_turns"}', 'claude').error);
  const malformed = parseTranscript('{"type":"assistant","message":{"content":[{"type":"tool_use","id":"a","name":"Read"}]}}\ninvalid', 'claude');
  assert.deepEqual(malformed.toolCalls, {Read:1}); assert.match(malformed.error, /Unparseable/);
});

test('Codex sums usage across completed turns and preserves reported zero', () => {
  const { tokens, turns } = parseTranscript(`{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":20}}
{"type":"turn.completed","usage":{"input_tokens":50,"output_tokens":10,"cache_creation_input_tokens":12}}
{"type":"turn.failed","usage":{"input_tokens":500}}`, 'codex');
  assert.equal(turns, 2);
  assert.equal(parseTranscript('{"type":"turn.failed"}', 'codex').turns, 0);
  assert.equal(parseTranscript('bad JSON', 'codex').turns, null);
  assert.deepEqual(tokens, { input: 150, cachedInput: 0, cacheCreation: null, output: 30, reasoningOutput: null });
});

test('Codex parses usage reported by codex-cli 0.173.0', () => {
  const { tokens } = parseTranscript('{"type":"turn.completed","usage":{"input_tokens":890124,"cached_input_tokens":819328,"cache_write_input_tokens":0,"output_tokens":12876,"reasoning_output_tokens":2046}}', 'codex');
  assert.deepEqual(tokens, {
    input: 890124, cachedInput: 819328, cacheCreation: 0, output: 12876, reasoningOutput: 2046,
  });
});

test('Codex sums cache writes and reasoning output across completed turns', () => {
  const { tokens } = parseTranscript(`{"type":"turn.completed","usage":{"cache_write_input_tokens":12,"reasoning_output_tokens":3}}
{"type":"turn.completed","usage":{"cache_write_input_tokens":8,"reasoning_output_tokens":7}}`, 'codex');
  assert.deepEqual(tokens, { input: null, cachedInput: null, cacheCreation: 20, output: null, reasoningOutput: 10 });
});

test('Claude sums result usage including cache reads and writes', () => {
  const { tokens } = parseTranscript(`{"type":"result","usage":{"input_tokens":10,"cache_read_input_tokens":80,"cache_creation_input_tokens":50,"output_tokens":5}}
{"type":"assistant","message":{"usage":{"input_tokens":100}}}
{"type":"result","usage":{"input_tokens":5,"cache_read_input_tokens":20,"output_tokens":10}}`, 'claude');
  assert.deepEqual(tokens, { input: 15, cachedInput: 100, cacheCreation: 50, output: 15, reasoningOutput: null });
});

test('unreported and invalid token counts remain null', () => {
  const absent = { input: null, cachedInput: null, cacheCreation: null, output: null, reasoningOutput: null };
  assert.deepEqual(parseTranscript('{"type":"turn.completed"}', 'codex').tokens, absent);
  const nan = JSON.stringify({ type: 'result', usage: { input_tokens: NaN } });
  const invalid = '{"type":"result","usage":{"cache_read_input_tokens":-1,"cache_creation_input_tokens":1e999,"output_tokens":-2}}';
  assert.deepEqual(parseTranscript(`${nan}\n${invalid}`, 'claude').tokens, absent);
});
test('schema requires every ported field and checks types, enums and confidence clamp', () => {
  for (const key of Object.keys(finding)) {
    const value = {...finding}; delete value[key];
    assert.throws(() => validateFindings({findings:[value]}), /Missing/);
  }
  for (const patch of [{line:1.5}, {confidence:'high'}, {security:'false'}, {category:'invented'}, {severity:'critical'}, {extra:true}])
    assert.throws(() => validateFindings({findings:[{...finding,...patch}]}));
  assert.equal(validateFindings({findings:[{...finding,confidence:2}]})[0].confidence, 1);
  assert.equal(validateFindings({findings:[{...finding,confidence:-1}]})[0].confidence, 0);
});

test('Claude Bash counts include the first two command words and deduplicate call ids', () => {
  const calls = [
    { id: 'd1', command: 'git diff HEAD^ HEAD' },
    { id: 'd1', command: 'git diff HEAD^ HEAD' },
    { id: 'd2', command: '  git\t diff --stat' },
    { id: 'l1', command: 'git log --oneline' },
    { id: 's1', command: 'git show HEAD' },
    { id: 's2', command: 'git status --short' },
    { id: 'empty', command: '   ' },
    { id: 'missing' },
  ].map(({ id, command }) => ({ type: 'tool_use', id, name: 'Bash', input: { command } }));
  const transcript = JSON.stringify({ type: 'assistant', message: { content: calls } });
  const parsed = parseTranscript(transcript, 'claude');
  assert.equal(parsed.turns, null);
  assert.equal(parsed.toolCallTotal, 7);
  assert.deepEqual(parsed.toolCalls,
    { Bash: 7, 'Bash:git diff': 2, 'Bash:git log': 1, 'Bash:git show': 1, 'Bash:git status': 1 });
});

test('auth shares only real Codex home; tokens are redacted from all reviewer artifacts', async t => {
  const f = fixture(t), realHome = join(f.root, 'real-codex-home');
  const old = { CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN };
  const token = 'fake-oauth-token-round4';
  Object.assign(process.env, { CODEX_HOME: realHome, CLAUDE_CODE_OAUTH_TOKEN: token });
  t.after(() => { for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  // The home does not exist: the harness must neither read nor create it.
  const { bin, marker } = fake(f, 'codex', 'empty');
  await runReviewer({ ...f, runtime: 'codex', bin, passAuth: true });
  assert.equal(JSON.parse(readFileSync(marker)).env.CODEX_HOME, realHome);
  assert.equal(existsSync(realHome), false);
  const casesFile = join(f.root, 'auth-cases.json');
  writeFileSync(casesFile, JSON.stringify({ cases: [{ id: f.caseId, split: 'dev', base: f.base, head: f.head }] }));
  const args = [resolve('evals/quality-review/run-trials.mjs'), '--cases', casesFile, '--limitless', f.source,
    '--runtime', 'codex', '--model', 'fake', '--effort', 'high', '--prompt', f.promptFile, '--k', '1',
    '--out', f.outDir, '--confirm-spend', '--max-calls', '1'];
  for (const flags of [[], ['--pass-auth']]) {
    const result = spawnSync(process.execPath, [...args, ...flags], { env: { ...process.env, PATH: `${f.root}:${process.env.PATH}` }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const home = JSON.parse(readFileSync(marker)).env.CODEX_HOME;
    if (flags.length) assert.equal(home, realHome); else assert.ok(home.includes('/qr-env-'));
  }
  assert.equal(existsSync(realHome), false);
  await runReviewer({ ...f, runtime: 'codex', bin, passAuth: false });
  assert.ok(JSON.parse(readFileSync(marker)).env.CODEX_HOME.startsWith(f.root + '/qr-env-'));
  const claude = join(f.root, 'fake-claude');
  writeFileSync(claude, `#!${process.execPath}
for await (const b of process.stdin) {}
if (process.argv[2] === '--version') {
  console.log('fake ' + process.env.CLAUDE_CODE_OAUTH_TOKEN);
  process.exit(0);
}
console.error(process.env.CLAUDE_CODE_OAUTH_TOKEN);
console.log(JSON.stringify({type:'result',total_cost_usd:0.25,structured_output:{findings:[]},echo:process.env.CLAUDE_CODE_OAUTH_TOKEN}));
`, { mode: 0o755 });
  const r = await runReviewer({ ...f, runtime: 'claude', bin: claude, passAuth: true });
  assert.equal(r.cost, .25);
  assert.equal(r.cliVersion, 'fake [redacted]');
  function walk(dir) { for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    assert.ok(!['auth.json', '.credentials.json'].includes(e.name));
    if (e.isDirectory()) walk(path); else assert.ok(!readFileSync(path).includes(Buffer.from(token)), path);
  } }
  walk(f.outDir);
  for (const name of readdirSync(f.root).filter(n => n.startsWith('qr-env-'))) walk(join(f.root, name));
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  await assert.rejects(runReviewer({ ...f, runtime: 'claude', bin: claude, passAuth: true }), /CLAUDE_CODE_OAUTH_TOKEN not set \(run claude setup-token\)/);
});

test('direct reviewer refuses an uncapped call before spawning', async t => {
  const f = fixture(t), { bin, marker } = fake(f, 'codex', 'empty');
  await assert.rejects(runReviewer({ ...f, runtime: 'codex', bin, budget: undefined }), /max-calls/);
  assert.equal(existsSync(marker), false);
});

test('Claude observes init, assistants including helpers, and sums model usage costs', () => {
  const parsed = parseTranscript(`{"type":"system","subtype":"init","model":"A"}
{"type":"assistant","message":{"model":"A"}}
{"type":"assistant","parent_tool_use_id":"helper","message":{"model":"B"}}
{"type":"result","modelUsage":{"A":{"costUSD":0.5},"B":{"costUSD":0.2},"usage-only":{"costUSD":0}}}
{"type":"result","modelUsage":{"A":{"costUSD":0.25}}}`, 'claude');
  assert.equal(parsed.modelReported, 'A');
  assert.deepEqual(parsed.modelsObserved, {
    A: { events: 1, costUsd: 0.75 }, B: { events: 1, costUsd: 0.2 },
    'usage-only': { events: 0, costUsd: 0 },
  });
  assert.equal(parsed.extraModels, true);
});

test('Claude tolerates malformed usage and counts an init-only model', () => {
  const parsed = parseTranscript(`{"type":"system","subtype":"init","model":"A"}
{"type":"assistant","message":{"content":[null]}}
{"type":"result","modelUsage":"invalid"}
{"type":"result","modelUsage":[null]}
{"type":"result","modelUsage":{"A":null}}
{"type":"result","modelUsage":{"A":{"costUSD":"invalid"}}}`, 'claude');
  assert.deepEqual(parsed.modelsObserved, { A: { events: 0, costUsd: null } });
  assert.equal(parsed.extraModels, false);
  const single = parseTranscript(`{"type":"system","subtype":"init","model":"A"}
{"type":"assistant","message":{"model":"A"}}`, 'claude');
  assert.deepEqual(single.modelsObserved, { A: { events: 1, costUsd: null } });
  assert.equal(single.extraModels, false);
});

test('Codex counts each model field and preserves top-level reporting', () => {
  const missing = parseTranscript('{"type":"thread.started"}', 'codex');
  assert.deepEqual(missing.modelsObserved, {});
  assert.equal(missing.extraModels, false);
  const parsed = parseTranscript(`{"type":"thread.started","model":"A"}
{"type":"item.started","model":"A","item":{"model":"A"}}
{"type":"item.completed","item":{"model":"B"}}`, 'codex');
  assert.equal(parsed.modelReported, 'A');
  assert.deepEqual(parsed.modelsObserved, { A: { events: 3, costUsd: null }, B: { events: 1, costUsd: null } });
  assert.equal(parsed.extraModels, true);
});

test('off preserves both CLI schema arguments and on selects the extended schema', () => {
  const schemaUrl = new URL('../findings.schema.json', import.meta.url);
  const original = readFileSync(schemaUrl);
  assert.equal(createHash('sha256').update(original).digest('hex'),
    '093bebddd9fd65363c5d2c7dff90e114fb74663d814956b06621ad78466ffe50');
  const extended = readFileSync(new URL('../findings-dropped.schema.json', import.meta.url));
  for (const runtime of ['codex', 'claude']) {
    const opts = { runtime, caseRepo: '/tmp/case', model: 'm', effort: 'high' };
    const base = buildArgv(opts);
    const off = buildArgv({ ...opts, promptMetadata: { droppedField: 'off' } });
    const on = buildArgv({ ...opts, promptMetadata: { droppedField: 'on' } });
    assert.deepEqual(off, base);
    if (runtime === 'codex') {
      const pathArg = base.indexOf('--output-schema') + 1;
      assert.deepEqual(readFileSync(off[pathArg]), original);
      assert.deepEqual(readFileSync(on[pathArg]), extended);
    } else {
      assert.equal(off.at(-1), JSON.stringify(JSON.parse(original)));
      assert.equal(on.at(-1), JSON.stringify(JSON.parse(extended)));
    }
  }
});

test('reviewer validates and retains dropped candidates only in the on arm', async t => {
  assert.throws(() => validateFindings({ findings: [], dropped: [dismissal] }), /Unknown review.dropped/);
  assert.throws(() => validateFindings({ findings: [] }, 'on'), /Missing review.dropped/);
  assert.throws(() => validateFindings({ findings: [], dropped: [{ ...dismissal, line: '1' }] }, 'on'), /Invalid type/);
  const f = fixture(t), runtime = 'claude';
  assert.throws(() => validateFindings({ findings: [], dropped: [{ ...dismissal, reason: 'unknown' }] }, 'on'), /Invalid enum/);
  const { bin } = fake(f, runtime, 'dropped');
  const result = await runReviewer({ ...f, runtime, bin, promptMetadata: { droppedField: 'on' } });
  assert.equal(result.status, 'ok', result.error);
  assert.equal(result.droppedField, 'on');
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.dropped, [dismissal]);
  assert.deepEqual(result.modelsObserved, { 'reported-model': { events: 0, costUsd: null } });
  assert.equal(result.extraModels, false);
});

const stopFixtures = [
  {
    name: 'refusal takes precedence over a Claude result error and exit code',
    runtime: 'claude', exitCode: 7, failureClass: 'refusal', refusalSuspected: true,
    stopReasons: ['max_tokens', 'refusal'], error: 'Reviewer exit code 7',
    events: [
      { type: 'assistant', message: { stop_reason: 'refusal' } },
      { type: 'assistant', message: { stop_reason: 'refusal' } },
      { type: 'assistant', message: { stop_reason: null } },
      { type: 'result', is_error: true, stop_reason: 'max_tokens' },
    ],
  },
  {
    name: 'token limit with cut-off JSON', runtime: 'claude', failureClass: 'truncated',
    stopReasons: ['max_tokens'], events: [{ type: 'result', result: '{"findings":[', stop_reason: 'max_tokens' }],
  },
  {
    name: 'maximum turns without a stop reason', runtime: 'claude', failureClass: 'truncated',
    stopReasons: [], error: 'Claude result: error_max_turns',
    events: [{ type: 'result', subtype: 'error_max_turns', is_error: true }],
  },
  {
    name: 'Codex failed turn with a safety hint', runtime: 'codex', failureClass: 'transcript-error',
    stopReasons: ['other'], refusalSuspected: true, error: 'Safety check failed',
    events: [{ type: 'turn.failed', stop_reason: 'other', error: { message: 'Safety check failed' } }],
  },
  {
    name: 'valid Claude output with a stop flag', runtime: 'claude', failureClass: null,
    stopReasons: ['refusal'], events: [{ type: 'result', structured_output: { findings: [] }, stop_reason: 'refusal' }],
  },
];
for (const { name, runtime, events, exitCode = 0, failureClass, stopReasons, refusalSuspected = false, error } of stopFixtures) {
  test(name, async t => {
    const f = fixture(t), bin = join(f.root, 'fixture-reviewer');
    const transcript = events.map(JSON.stringify).join('\n');
    writeFileSync(bin, `#!${process.execPath}
for await (const chunk of process.stdin) {}
console.log(${JSON.stringify(transcript)});
process.exitCode = ${exitCode};
`, { mode: 0o755 });
    const result = await runReviewer({ ...f, runtime, bin });
    assert.equal(result.status, failureClass ? 'error' : 'ok');
    assert.equal(result.failureClass, failureClass);
    assert.equal(result.maxTurns, events.some(event => event.subtype === 'error_max_turns'));
    assert.deepEqual(result.stopReasons, stopReasons);
    assert.equal(result.refusalSuspected, refusalSuspected);
    assert.equal(result.okWithStopFlag, failureClass === null);
    if (error) assert.equal(result.error, error);
  });
}

test('failed version probe leaves review intact', async t => {
  const f = fixture(t), { bin } = fake(f, 'codex', 'bad-version');
  const record = await runReviewer({ ...f, runtime: 'codex', bin });
  assert.equal(record.status, 'ok');
  assert.equal(record.cliVersion, null);
  assert.match(record.cliVersionError, /--version.*8/);
  assert.equal(f.budget.used, 1);
});

test('Codex transcript versions come from event metadata only', () => {
  const event = { type: 'thread.started', thread_id: 't', cli_version: 'fixture' };
  assert.equal(parseTranscript(JSON.stringify(event), 'codex').cliVersionReported, 'fixture');
  const command = { type: 'item.completed', item: { type: 'command_execution', aggregated_output: 'codex-cli 1.2' } };
  assert.equal(parseTranscript(JSON.stringify(command), 'codex').cliVersionReported, null);
});
