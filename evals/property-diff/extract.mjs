import { spawnSync } from 'node:child_process';

export const primarySlices = ['deps', 'ci', 'env', 'schema', 'routes', 'cli', 'config'];

export function isNonTest(path) {
  return !path.split('/').some(part => /^(test|tests|__tests__|spec|fixtures)$/.test(part))
    && !/[._]test\.|\.spec\./.test(path.split('/').at(-1));
}

export function dependencies(source) {
  const pkg = JSON.parse(source);
  const entries = new Map();
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const [name, version] of Object.entries(pkg?.[section] ?? {})) {
      if (typeof version === 'string') entries.set(`${section}:${name}`, version);
    }
  }
  return entries;
}

export function workflowJobs(source) {
  const jobs = new Map();
  const lines = source.split('\n');
  const start = lines.findIndex(line => /^jobs:[ \t]*(?:#.*)?\r?$/.test(line));
  if (start < 0) return jobs;
  let indent;
  let job;
  let jobStart;
  for (let i = start + 1; i <= lines.length; i++) {
    const line = lines[i] ?? '';
    if (i < lines.length && !line.trim()) continue;
    const width = line.match(/^\s*/)[0].length;
    if (job && width <= indent) {
      jobs.set(job, lines.slice(jobStart, i).join('\n'));
      job = undefined;
    }
    if (!width) break;
    indent ??= width;
    if (width === indent) {
      job = line.trimStart().match(/^(?:"([^"]+)"|'([^']+)'|([\w-]+))\s*:/)?.slice(1).find(Boolean);
      jobStart = i;
    }
  }
  return jobs;
}

export function envNames(source) {
  const references = /(?<![\w$.])(?:process\.env|Bun\.env|import\.meta\.env)\.([A-Z][A-Z0-9_]*)(?![\w$])|(?<![\w$.])process\.env\[(["'])([A-Z][A-Z0-9_]*)\2\]/g;
  return new Set(Array.from(source.matchAll(references), match => match[1] ?? match[3]));
}

const sourceTokens = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|`(?:\\[\s\S]|[^`\\])*`/g;

function literals(source, pattern) {
  const result = new Set();
  for (const [token] of source.matchAll(sourceTokens)) {
    if (token.startsWith('/') || (token.startsWith('`') && token.includes('${'))) continue;
    const value = token.slice(1, -1);
    if (pattern.test(value)) result.add(value);
  }
  return result;
}

export const routes = source => literals(source, /^\/(api|webhooks|mcp|worker)(\/[^\s'"`]*)?$/);
export const cliFlags = source => literals(source, /^--[a-z][a-z0-9-]+$/);

export function migrationStatements(source) {
  const sql = /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|\b(CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|ALTER\s+TABLE|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|CREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+IF\s+NOT\s+EXISTS)?|DROP\s+INDEX(?:\s+IF\s+EXISTS)?)\s+((?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|[\w$]+)(?:\.(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|[\w$]+))*)/gi;
  const keys = [];
  for (const [, operation, name] of source.matchAll(sql)) {
    if (!operation) continue;
    const verb = operation.toLowerCase().split(/\s+/).filter(word => word !== 'unique').slice(0, 2).join('-');
    keys.push(`${verb}:${name.replace(/["`]/g, '')}`);
  }
  return keys;
}

function stripComments(source) {
  return source.replace(sourceTokens, token => token.startsWith('/') ? token.replace(/[^\r\n]/g, ' ') : token);
}

function maskStrings(source) {
  return source.replace(sourceTokens, token => token.replace(/[^\r\n]/g, ' '));
}

export function configFields(source) {
  const clean = stripComments(source);
  const masked = maskStrings(clean);
  const opening = /\bexport\s+interface\s+Config\s*\{/.exec(masked);
  if (!opening) return null;
  const start = opening.index + opening[0].length;
  let depth = 1;
  let end = start;
  for (; end < masked.length; end++) {
    if (masked[end] === '{') depth++;
    if (masked[end] === '}' && --depth === 0) break;
  }
  if (depth) return null;
  const lines = clean.slice(start, end).split('\n');
  const maskedLines = masked.slice(start, end).split('\n');
  const fields = new Map();
  const indent = lines.find(line => line.trim())?.match(/^\s*/)[0].length;
  for (let i = 0; i < lines.length; i++) {
    const field = /^(\s*)(?:readonly\s+)?([A-Za-z_]\w*)\??\s*:/.exec(lines[i]);
    if (!field || field[1].length !== indent) continue;
    let type = lines[i].slice(field[0].length);
    let syntax = maskedLines[i].slice(field[0].length);
    let nesting = 0;
    for (;;) {
      for (const char of syntax) {
        if ('{[('.includes(char)) nesting++;
        if ('}])'.includes(char)) nesting--;
      }
      if (nesting <= 0 || i + 1 === lines.length) break;
      type += '\n' + lines[++i];
      syntax = maskedLines[i];
    }
    fields.set(field[2], type.trim().replace(/\s+/g, ' '));
  }
  return fields;
}

export function exportedNames(source) {
  const names = new Set();
  const tokens = /\bexport\s+(?:(?:type\s+)?\{([^}]*)\}(\s*from\b)?|(?:default\s+)?(?:(?:async\s+)?function|(?:abstract\s+)?class)\s+([\w$]+)|(?:declare\s+)?(?:interface|type|enum)\s+([\w$]+)|(?:const|let|var)\s+([\w$]+)|(default)\b)/g;
  for (const match of maskStrings(source).matchAll(tokens)) {
    const [, list, from, declaration, type, binding, fallback] = match;
    if (list !== undefined) {
      if (from) continue;
      for (const member of list.split(',')) {
        const match = /^(?:type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(member.trim());
        if (match) names.add(match[2] ?? match[1]);
      }
    } else {
      const name = declaration ?? type ?? binding ?? fallback;
      if (declaration === 'extends' && /^export\s+default\s+class\b/.test(match[0])) names.add('default');
      else if (/^[A-Za-z_$]/.test(name)) names.add(name);
    }
  }
  return names;
}

export function git(repo, args, input, { allowStatusOne = false } = {}) {
  const result = spawnSync('git', ['--no-replace-objects', '-C', repo, ...args], {
    input, maxBuffer: 512 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: ''
    }
  });
  if (result.error) throw result.error;
  if (allowStatusOne && result.status === 1 && !result.stderr.length) return null;
  if (result.status !== 0) throw new Error(result.stderr.toString().trim() || `git ${args[0]} exited with status ${result.status}`);
  return result.stdout;
}

export function resolveCommit(repo, rev) {
  const sha = git(repo, ['rev-list', '-1', '--end-of-options', rev + '^{commit}', '--']).toString().trim();
  if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error(`Cannot resolve commit ${rev}`);
  return sha;
}

const packagePath = path => /(?:^|\/)package\.json$/.test(path) && !path.includes('node_modules/');
const workflowPath = path => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path);
const migrationPath = path => /^src\/db\/migrations\/.*\.sql$/.test(path);
const envPath = path => /\.(?:ts|tsx|js|mjs|cjs)$/.test(path);
const routePath = path => path.startsWith('src/server/');
const cliPath = path => path.startsWith('src/cli/');

function needed(path) {
  return packagePath(path) || workflowPath(path) || migrationPath(path)
    || (isNonTest(path) && (envPath(path) || routePath(path) || cliPath(path)));
}

export function snapshot(files) {
  const result = {
    deps: new Map(), ci: new Map(), schema: new Map(), env: new Map(), routes: new Map(),
    cli: new Map(), config: null, exports: new Map(), invalidPackages: new Set()
  };
  const addFirst = (map, keys, path) => {
    for (const key of keys) if (!map.has(key)) map.set(key, path);
  };
  for (const path of [...files.keys()].sort()) {
    const source = files.get(path);
    if (packagePath(path)) {
      try {
        result.deps.set(path, dependencies(source));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        result.invalidPackages.add(path);
      }
    }
    if (workflowPath(path)) result.ci.set(path, workflowJobs(source));
    if (migrationPath(path)) result.schema.set(path, source);
    if (path === 'src/config.ts') result.config = configFields(source);
    if (!isNonTest(path)) continue;
    if (envPath(path)) addFirst(result.env, envNames(source), path);
    if (routePath(path)) addFirst(result.routes, routes(source), path);
    if (cliPath(path)) addFirst(result.cli, cliFlags(source), path);
    if (path.startsWith('src/') && /\.tsx?$/.test(path)) {
      for (const name of exportedNames(source)) result.exports.set(`${path}#${name}`, { name, path });
    }
  }
  return result;
}

export function readSnapshot(repo, sha) {
  const paths = git(repo, ['ls-tree', '-r', '-z', '--name-only', sha]).toString().split('\0').filter(path => path && needed(path));
  if (!paths.length) return snapshot(new Map());
  const requests = paths.map(path => `${sha}:${path}\0`).join('');
  const output = git(repo, ['cat-file', '--batch', '-Z'], requests);
  const files = new Map();
  let offset = 0;
  for (const path of paths) {
    const end = output.indexOf(0, offset);
    const header = end < 0 ? null : /^\w+ (\w+) (\d+)$/.exec(output.toString('ascii', offset, end));
    if (!header) throw new Error(`Cannot read ${sha}:${path}`);
    const size = Number(header[2]);
    offset = end + 1;
    if (output[offset + size] !== 0) throw new Error(`Incomplete Git response for ${sha}:${path}`);
    if (header[1] === 'blob') files.set(path, output.toString('utf8', offset, offset + size));
    offset += size + 1;
  }
  return snapshot(files);
}

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const order = (a, b) => compare(a.slice, b.slice) || compare(a.key, b.key) || compare(a.path, b.path);

export function diffSnapshots(base, head, { includeExports = true } = {}) {
  const entries = [];
  const notChecked = [];
  const emit = (slice, key, change, path) => entries.push({ slice, key, change, path });
  const compareValues = (before, after, report) => {
    for (const [key, value] of before) {
      if (!after.has(key)) report(key, 'removed');
      else if (after.get(key) !== value) report(key, 'modified');
    }
    for (const key of after.keys()) if (!before.has(key)) report(key, 'added');
  };

  const invalidPackages = new Set([...base.invalidPackages, ...head.invalidPackages]);
  if (invalidPackages.size) notChecked.push('deps');
  for (const path of new Set([...base.deps.keys(), ...head.deps.keys()])) {
    if (invalidPackages.has(path)) continue;
    compareValues(base.deps.get(path) ?? new Map(), head.deps.get(path) ?? new Map(),
      (key, change) => emit('deps', key, change, path));
  }
  for (const path of new Set([...base.ci.keys(), ...head.ci.keys()])) {
    if (!base.ci.has(path)) emit('ci', `workflow:${path}`, 'added', path);
    else if (!head.ci.has(path)) emit('ci', `workflow:${path}`, 'removed', path);
    else compareValues(base.ci.get(path), head.ci.get(path),
      (key, change) => emit('ci', `job:${path}#${key}`, change, path));
  }
  for (const slice of ['env', 'routes', 'cli']) {
    for (const [key, path] of base[slice]) if (!head[slice].has(key)) emit(slice, key, 'removed', path);
    for (const [key, path] of head[slice]) if (!base[slice].has(key)) emit(slice, key, 'added', path);
  }
  compareValues(base.schema, head.schema, (key, change) => {
    const statements = change === 'added' ? migrationStatements(head.schema.get(key)) : [];
    for (const statement of statements.length ? statements : [`migration:${key}`]) {
      emit('schema', statement, change, key);
    }
  });
  if (base.config && head.config) {
    compareValues(base.config, head.config, (key, change) => emit('config', key, change, 'src/config.ts'));
  } else notChecked.push('config');

  const exports = [];
  let exportsMoves = 0;
  if (includeExports) {
    const removed = new Map();
    for (const [key, { name, path }] of base.exports) {
      if (head.exports.has(key)) continue;
      if (!removed.has(name)) removed.set(name, []);
      removed.get(name).push({ slice: 'exports', key, change: 'removed', path });
    }
    for (const [key, { name, path }] of head.exports) {
      if (base.exports.has(key)) continue;
      if (removed.get(name)?.length) {
        removed.get(name).pop();
        exportsMoves++;
      } else exports.push({ slice: 'exports', key, change: 'added', path });
    }
    for (const remaining of removed.values()) exports.push(...remaining);
  }
  return { entries: entries.sort(order), exports: exports.sort(order), exportsMoves, notChecked: notChecked.sort() };
}
