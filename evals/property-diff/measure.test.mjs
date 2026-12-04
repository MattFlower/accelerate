import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  cliFlags, configFields, dependencies, diffSnapshots, envNames, exportedNames,
  isNonTest, migrationStatements, routes, snapshot, workflowJobs
} from './extract.mjs';

test('dependencies use section-qualified keys and version strings', () => {
  assert.deepEqual([...dependencies(JSON.stringify({
    dependencies: { a: '^1', ignored: 1 }, devDependencies: { a: '2' },
    peerDependencies: { a: '3' }, optionalDependencies: { a: '4' }
  }))], [
    ['dependencies:a', '^1'], ['devDependencies:a', '2'],
    ['peerDependencies:a', '3'], ['optionalDependencies:a', '4']
  ]);
  assert.throws(() => dependencies('{'), SyntaxError);
});

test('workflow jobs use the first indentation and stop before other keys', () => {
  const source = 'name: test\njobs: # comment\n    build:\n      steps:\n        - run: test\n\n    "test-it":\n      runs-on: ubuntu\nother: value';
  assert.deepEqual([...workflowJobs(source)], [
    ['build', '    build:\n      steps:\n        - run: test\n'],
    ['test-it', '    "test-it":\n      runs-on: ubuntu']
  ]);
  assert.equal(workflowJobs('outer:\n  jobs:\n    ignored:').size, 0);
});

test('environment patterns require complete uppercase names', () => {
  assert.deepEqual([...envNames(`process.env.API_1 Bun.env.BUN import.meta.env.VITE
    process.env["BRACKET"] process.env['SINGLE'] process.env.FOOlower
    process.env.lower process.env.API_1 Bun.env['NO']`)], ['API_1', 'BUN', 'VITE', 'BRACKET', 'SINGLE']);
});

test('non-test filtering uses whole directory segments and basename markers', () => {
  for (const path of ['test/a.ts', 'a/tests/a.ts', 'a/__tests__/a.ts', 'spec/a.js', 'src/fixtures/a.ts',
    'src/a.test.ts', 'src/a.spec.ts', 'src/a_test.ts']) assert.equal(isNonTest(path), false, path);
  assert.equal(isNonTest('src/testing/test-helper.ts'), true);
});

test('migrations recognize the five operations and preserve repeated statements', () => {
  assert.deepEqual(migrationStatements(`
    -- CREATE TABLE ignored;
    create table IF NOT EXISTS "Users" (id INT);
    ALTER TABLE "Users" ADD col TEXT;
    ALTER TABLE "Users" DROP col;
    DROP TABLE IF EXISTS \`Old\`;
    CREATE UNIQUE INDEX IF NOT EXISTS "user_idx" ON "Users" (id);
    drop index IF EXISTS old_idx;
  `), ['create-table:Users', 'alter-table:Users', 'alter-table:Users', 'drop-table:Old',
    'create-index:user_idx', 'drop-index:old_idx']);
});

test('route literals require one of the complete route prefixes', () => {
  assert.deepEqual([...routes(`'/api' "/mcp/x" \`/worker/a\` '/webhooks/' '/apiary' '/api/a b'
    \`/api/\${name}\` // '/api/comment'`)], ['/api', '/mcp/x', '/worker/a', '/webhooks/']);
});

test('CLI flags must occupy the whole literal', () => {
  assert.deepEqual([...cliFlags(`"--help" '--a-1' \`--json\` '--a' '--UP' '--bad=1' 'prefix --long'
    /* '--ignored' */ \`--\${name}\``)], ['--help', '--a-1', '--json']);
});

test('Config fields use depth, strip comments and preserve strings', () => {
  assert.deepEqual([...configFields(`
export interface Config {
  readonly enabled?: boolean; // removed
  settings: {
    inner: "}" | "//";
  };
  tuple: [
    string, /* removed */ number
  ];
  fn: (
    value: string
  ) => void;
}
interface Other { ignored: string }
`)], [
    ['enabled', 'boolean;'], ['settings', '{ inner: "}" | "//"; };'],
    ['tuple', '[ string, number ];'], ['fn', '( value: string ) => void;']
  ]);
  assert.equal(configFields('// export interface Config {}'), null);
  assert.equal(configFields('export interface Config {'), null);
});

test('exports cover declarations, local aliases and anonymous defaults', () => {
  assert.deepEqual([...exportedNames(`
    export default async function run() {}
    export default abstract class Worker {}
    export declare interface Shape {}
    export type Id = string;
    export enum State {}
    export const A = 1; export let B = 2; export var C = 3;
    export { A, B as Public, type Id as PublicId };
    export { Other as Hidden } from './other';
    export type { Remote } from './other';
    export * from './other';
    export default () => 1;
    // export const Ignored = 0;
  `)], ['run', 'Worker', 'Shape', 'Id', 'State', 'A', 'B', 'C', 'Public', 'PublicId', 'default']);
  assert.deepEqual([...exportedNames('export default class extends Parent {}')], ['default']);
});

test('diffs omit uncertain packages, prefer sorted set paths and collapse export moves', () => {
  const before = snapshot(new Map([
    ['package.json', '{'], ['nested/package.json', '{"dependencies":{"stay":"1","old":"1"}}'],
    ['.github/workflows/gone.yaml', 'jobs:\n  test: {}'],
    ['.github/workflows/keep.yaml', 'jobs:\n  test: {}\n  gone: {}'],
    ['src/a.ts', 'export const Move = Bun.env.SAME;'],
    ['src/db/migrations/old.sql', 'SELECT 1;'], ['src/db/migrations/keep.sql', 'SELECT 1;']
  ]));
  const after = snapshot(new Map([
    ['package.json', '{"dependencies":{"uncertain":"1"}}'],
    ['nested/package.json', '{"dependencies":{"stay":"2","new":"1"}}'],
    ['node_modules/package.json', '{"dependencies":{"ignored":"1"}}'],
    ['.github/workflows/new.yml', 'jobs:\n  test: {}'],
    ['.github/workflows/keep.yaml', 'jobs:\n  test: {x: y}\n  added: {}'],
    ['src/z.ts', 'export const Move = Bun.env.SAME; Bun.env.NEW;'],
    ['src/b.ts', 'Bun.env.NEW;'], ['src/test/ignored.ts', 'Bun.env.IGNORED;'],
    ['src/db/migrations/new.sql', 'SELECT 1;'], ['src/db/migrations/keep.sql', 'SELECT 2;']
  ]));
  const result = diffSnapshots(before, after);
  assert.deepEqual(result.notChecked, ['config', 'deps']);
  assert.equal(result.exportsMoves, 1);
  assert.deepEqual(result.exports, []);
  assert.deepEqual(result.entries.map(e => [e.key, e.change]), [
    ['job:.github/workflows/keep.yaml#added', 'added'],
    ['job:.github/workflows/keep.yaml#gone', 'removed'],
    ['job:.github/workflows/keep.yaml#test', 'modified'],
    ['workflow:.github/workflows/gone.yaml', 'removed'],
    ['workflow:.github/workflows/new.yml', 'added'],
    ['dependencies:new', 'added'], ['dependencies:old', 'removed'], ['dependencies:stay', 'modified'],
    ['NEW', 'added'], ['migration:src/db/migrations/keep.sql', 'modified'],
    ['migration:src/db/migrations/new.sql', 'added'], ['migration:src/db/migrations/old.sql', 'removed']
  ]);
  assert.equal(result.entries.find(e => e.key === 'NEW').path, 'src/b.ts');
});

test('CLI measures a throwaway Git repo in case-file and recent modes', t => {
  const root = mkdtempSync(join(tmpdir(), 'property-diff-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args) => {
    const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '--quiet', '--template=');
  git('config', 'user.name', 'Property Diff');
  git('config', 'user.email', 'property-diff@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const put = (path, source) => {
    const full = join(repo, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, source);
  };
  const commit = subject => {
    git('add', '.');
    git('commit', '--quiet', '-m', subject);
    return git('rev-list', '-1', 'HEAD');
  };

  put('src/config.ts', 'export interface Config {\n  enabled: boolean;\n}\n');
  put('src/server/router.ts', 'export const route = "/api";');
  const base = commit('Base');
  put('package.json', '{"dependencies":{"test-lib":"1"}}');
  put('src/config.ts', 'export interface Config {\n  enabled: string;\n}\n');
  put('src/server/router.ts', "export const route = '/api/v2';\nexport const token = process.env.TOKEN;");
  put('src/cli/flags.json', '["--help"]');
  put('src/db/migrations/0001.sql', 'CREATE TABLE "Example" (id INT);');
  put('.github/workflows/test.yml', 'jobs:\n  test: {}');
  const head = commit('Head (#42)');
  put('package.json', '{"dependencies":{"test-lib":"2"}}');
  const fix = commit('Fix');
  const cases = join(root, 'cases.json');
  const one = { id: 'one', base, head, split: 'test', source: 'pr #42 followed by pr #43',
    defects: [{ adjudication: `fixed in ${fix.slice(0, 7)} and ${fix}` }] };
  writeFileSync(cases, JSON.stringify({ cases: [
    one,
    { ...one, id: 'two', base: head, defects: [{ adjudication: `fixed in ${base}` }] },
    { ...one, id: 'three', source: '', base: head, defects: [] },
    { ...one, id: 'bad', base: '0000000' },
    { ...one, id: 'skipped', split: 'train' }
  ] }));
  const cli = fileURLToPath(new URL('./measure.mjs', import.meta.url));
  const run = (out, ...args) => spawnSync(process.execPath, [cli, '--repo', repo, '--out', out, ...args], { encoding: 'utf8' });
  const out = join(root, 'out');
  const caseArgs = ['--cases', cases, '--split', 'test'];
  const result = run(out, ...caseArgs);
  assert.equal(result.status, 0, result.stderr);
  const read = name => readFileSync(join(out, name), 'utf8');
  const rows = read('blocks.jsonl').trimEnd().split('\n').map(JSON.parse);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[0].entries.map(e => e.slice), ['ci', 'cli', 'config', 'deps', 'env', 'routes', 'routes', 'schema']);
  assert.deepEqual(rows[0].exports.map(e => e.key), ['src/server/router.ts#token']);
  assert.equal(rows[0].pr, 42);
  assert.equal(rows[0].fixTouchesProperty, true);
  assert.equal(rows[0].fixSameKey, true);
  assert.equal(rows[1].fixTouchesProperty, null);
  assert.equal(rows[2].pr, null);
  assert.equal(rows[3].ok, false);
  assert.ok(rows[3].reason);
  assert.equal(result.stdout, read('summary.json'));
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.n, 3);
  assert.equal(summary.rate, 1 / 3);
  assert.deepEqual(summary.perPr, { units: 2, nonEmpty: 1, rate: 0.5, wilson95: summary.perPr.wilson95 });
  assert.ok(Math.abs(summary.perPr.wilson95[0] - 0.094531) < 0.000001);
  assert.deepEqual(summary.entriesPerNonEmptyCase, { median: 8, p90: 8 });
  assert.deepEqual(summary.p3, { validFix: 1, fixTouchesProperty: 1, fixSameKey: 1 });
  const samples = JSON.parse(read('sample.json'));
  assert.equal(samples.length, 8);
  assert.deepEqual(samples.map(row => row.entry.key).sort(), rows[0].entries.map(entry => entry.key).sort());
  assert.ok(samples.every(row => row.caseId === 'one' && row.base === base && row.head === head));

  const recent = run(out, '--recent', '3', '--tip', fix);
  assert.equal(recent.status, 0, recent.stderr);
  const [last, middle, first] = read('blocks.jsonl').trimEnd().split('\n').map(JSON.parse);
  assert.equal(last.id, 'commit-' + fix.slice(0, 7));
  assert.equal(last.base, fix + '^1');
  assert.equal(last.pr, null);
  assert.equal(middle.pr, 42);
  assert.equal(first.ok, false);

  const alias = join(root, 'alias');
  symlinkSync(repo, alias, 'dir');
  const blocked = run(join(alias, 'output'), ...caseArgs);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /outside the target clone/);
});
