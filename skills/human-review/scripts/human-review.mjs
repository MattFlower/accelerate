#!/usr/bin/env node
// human-review — turn a git diff into a self-contained, reviewable HTML page.
//
//   collect  read the change from git, write diff.json + review.txt + a recap.json skeleton
//   build    validate recap.json against the diff and write one self-contained review.html
//   open     open a built review in the default browser
//
// Zero npm dependencies. Runs under Node 18+ or Bun.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "0.6.3";
const RUNTIME = process.versions.bun ? "bun" : "node";
const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ASSETS = path.join(SKILL_DIR, "assets");

const MAX_EMBED_FILE_BYTES = 400_000; // full-file context for "expand" rows
const MAX_EMBED_TOTAL_BYTES = 6_000_000;
const MAX_SCREENSHOT_BYTES = 4_000_000;

// ───────────────────────────────────────────────────────────── utilities

class CliError extends Error {
  constructor(msg, code = 1) {
    super(msg);
    this.code = code;
  }
}

// Throws (rather than exiting) so callers can recover; main() prints it once.
function die(msg, code = 1) {
  throw new CliError(msg, code);
}

function git(args, { cwd, allowFail = false, okCodes = [0], input } = {}) {
  const r = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    input,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  if (r.error || !okCodes.includes(r.status)) {
    if (allowFail) return null;
    if (r.error) die(`could not run git in ${cwd}: ${r.error.message}`);
    die(`git ${args.join(" ")} failed:\n${r.stderr.trim()}`);
  }
  return r.stdout;
}

function sh(cmd, args, { cwd } = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

const BOOLEAN_FLAGS = new Set(["open", "check", "help", "no-uncommitted", "no-merge-base", "uncommitted"]);

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) out[k] = v;
      else if (!BOOLEAN_FLAGS.has(k) && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) out[k] = argv[++i];
      else out[k] = true;
    } else out._.push(a);
  }
  return out;
}

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const slugify = (s) =>
  s.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "review";

function readJSON(file, what) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    die(`${what} not found: ${file}`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    // Point at the line/column of the syntax error — agents fix JSON faster with a location.
    const m = /position (\d+)/.exec(e.message);
    let where = "";
    if (m) {
      const pos = Number(m[1]);
      const before = text.slice(0, pos);
      const line = before.split("\n").length;
      const col = pos - before.lastIndexOf("\n");
      const src = text.split("\n")[line - 1] ?? "";
      where = `\n  at line ${line}, column ${col}:\n  ${src.slice(Math.max(0, col - 60), col + 40)}\n  ${" ".repeat(Math.min(col, 60) - 1)}^`;
    }
    die(`${what} is not valid JSON: ${e.message}${where}`);
  }
}

// ───────────────────────────────────────────────────────────── diff parsing

function unquote(p) {
  if (p.startsWith('"') && p.endsWith('"')) {
    try {
      return JSON.parse(p);
    } catch {
      return p.slice(1, -1);
    }
  }
  return p;
}

function stripPrefix(p) {
  p = unquote(p.replace(/\t.*$/, ""));
  if (p === "/dev/null") return null;
  return p.replace(/^[ab]\//, "");
}

export function parseUnifiedDiff(text) {
  const files = [];
  let f = null;
  let h = null;
  let o = 0;
  let n = 0;
  const lines = text.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      f = {
        path: null,
        oldPath: null,
        status: "modified",
        binary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      files.push(f);
      h = null;
      // Fallback path guess: "a/P b/P" → P (works for paths containing spaces when unchanged)
      const rest = line.slice("diff --git ".length);
      if (rest.length % 2 === 1) {
        const half = (rest.length - 1) / 2;
        const a = rest.slice(0, half);
        const b = rest.slice(half + 1);
        if (a.slice(2) === b.slice(2)) f.path = f.oldPath = b.slice(2);
      }
      if (!f.path) {
        const m = /^"?a\/(.+?)"? "?b\/(.+?)"?$/.exec(rest);
        if (m) {
          f.oldPath = m[1];
          f.path = m[2];
        }
      }
      continue;
    }
    if (!f) continue;
    if (h) {
      const c = line[0];
      if (c === " " || c === "+" || c === "-" || line === "") {
        if (c === "+") {
          h.lines.push({ t: "+", n: n++, s: line.slice(1) });
          f.additions++;
        } else if (c === "-") {
          h.lines.push({ t: "-", o: o++, s: line.slice(1) });
          f.deletions++;
        } else {
          h.lines.push({ t: " ", o: o++, n: n++, s: line.slice(1) });
        }
        continue;
      }
      if (c === "\\") {
        const last = h.lines[h.lines.length - 1];
        if (last) last.noeol = true;
        continue;
      }
      h = null; // fall through to header parsing
    }
    let m;
    if ((m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line))) {
      h = {
        oldStart: Number(m[1]),
        oldLines: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newLines: m[4] === undefined ? 1 : Number(m[4]),
        header: m[5] || "",
        lines: [],
      };
      o = h.oldStart;
      n = h.newStart;
      f.hunks.push(h);
    } else if (line.startsWith("new file mode")) f.status = "added";
    else if (line.startsWith("deleted file mode")) f.status = "deleted";
    else if (line.startsWith("rename from ")) {
      f.oldPath = unquote(line.slice(12));
      f.status = "renamed";
    } else if (line.startsWith("rename to ")) f.path = unquote(line.slice(10));
    else if (line.startsWith("copy from ")) {
      f.oldPath = unquote(line.slice(10));
      f.status = "copied";
    } else if (line.startsWith("copy to ")) f.path = unquote(line.slice(8));
    else if (line.startsWith("similarity index ")) f.similarity = parseInt(line.slice(17), 10);
    else if (line.startsWith("Binary files ") || line === "GIT binary patch") f.binary = true;
    else if (line.startsWith("--- ")) {
      const p = stripPrefix(line.slice(4));
      if (p) f.oldPath = p;
    } else if (line.startsWith("+++ ")) {
      const p = stripPrefix(line.slice(4));
      if (p) f.path = p;
      else if (f.oldPath) f.path = f.oldPath; // deleted file: keep the old path
    }
  }
  for (const file of files) {
    if (!file.path) file.path = file.oldPath;
    if (file.status === "added") file.oldPath = null;
    if (file.status === "modified" && file.oldPath && file.oldPath !== file.path) file.status = "renamed";
    if (file.status !== "renamed" && file.status !== "copied") delete file.similarity;
  }
  return files;
}

// ───────────────────────────────────────────────────────────── classification

// Each pattern carries the reason shown to the reviewer as the file's proof.
const GENERATED_PATTERNS = [
  [/(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|Gemfile\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|composer\.lock|go\.sum|mix\.lock|pubspec\.lock|Podfile\.lock|flake\.lock|packages\.lock\.json)$/, "dependency lockfile"],
  [/\.min\.(js|css)$/, "minified bundle"],
  [/\.map$/, "source map"],
  [/\.snap$|(^|\/)__snapshots__\//, "test snapshot"],
  [/(^|\/)(dist|\.next|coverage)\//, "build output directory"],
  [/\.pb\.(go|cc|h)$|_pb2\.py$|\.g\.dart$/, "generated by a code generator (file name)"],
  [/\.generated\.|_generated\./, "file name marks it as generated"],
];

function generatedReason(p) {
  for (const [re, why] of GENERATED_PATTERNS) if (re.test(p)) return why;
  return null;
}

// ───────────────────────────────────────────────────────────── mechanical changes
//
// A file is "mechanical" only when the diff itself proves there's no new code in it:
// renamed with identical contents, or every changed line is an existing line moved or
// re-indented. The proof is stored with the file and shown to the reviewer.

// Indentation is meaningful in these, so only trailing whitespace may differ.
const INDENT_SENSITIVE = /\.(py|pyi|ya?ml|mk|pug|jade|haml|slim|sass|styl|coffee|nim|fs|fsx)$|(^|\/)(makefile|gnumakefile)$/i;
const lineKey = (file, s) => (INDENT_SENSITIVE.test(file) ? s.replace(/\s+$/, "") : s.trim());
// Does a line identify itself? `continue;`, `} else {`, and `return null;` appear everywhere, so
// matching them proves nothing; a line needs some non-keyword content to count as a move.
const TRIVIAL_WORDS = new Set(["return", "break", "continue", "else", "elif", "end", "fi", "done", "do", "then", "pass", "null", "nil", "none", "true", "false", "undefined", "default", "try", "finally", "begin", "esac", "endif", "this", "self", "super", "new", "await", "yield", "export", "const", "let", "var", "def", "fn", "func", "function", "public", "private", "static"]);
const hasIdentity = (s) =>
  s
    .split(/[^A-Za-z0-9_$]+/)
    .filter((w) => w && !TRIVIAL_WORDS.has(w.toLowerCase()))
    .join("").length >= 3;

// Pairs removed and added lines with the same content: first within a hunk (re-indents,
// in-place reorders), then anywhere in the change (moves). Paired lines get
// `mv: [kind, partnerPath, partnerLine]`. Must run before redaction.
function analyzeMechanical(files) {
  const entries = [];
  // Generated files (lockfiles, snapshots, build output) are never evidence that code moved.
  for (const f of files.filter((x) => !x.generated))
    f.hunks.forEach((h, hi) => {
      for (const l of h.lines) {
        if (l.t === " ") continue;
        const key = lineKey(f.path, l.s);
        if (key) entries.push({ f, hi, l, key });
      }
    });
  const lineNo = (e) => (e.l.t === "-" ? e.l.o : e.l.n);
  const pair = (a, b) => {
    const kind = a.f === b.f && a.hi === b.hi && a.l.s !== b.l.s ? "indent" : "moved";
    a.partner = b;
    b.partner = a;
    a.l.mv = [kind, b.f.path, lineNo(b)];
    b.l.mv = [kind, a.f.path, lineNo(a)];
  };
  // Pair unpaired entries that share a pool key, in order. `allowed(a)` may return the set of
  // files a removed line may pair with (null: any). Cursors keep this linear in the entries.
  const pairBy = (keyOf, allowed = () => null) => {
    const pools = new Map();
    for (const e of entries) {
      if (e.partner) continue;
      const k = keyOf(e);
      if (k == null) continue;
      if (!pools.has(k)) pools.set(k, { del: [], add: [], byFile: new Map(), i: 0 });
      const pool = pools.get(k);
      if (e.l.t === "-") pool.del.push(e);
      else {
        pool.add.push(e);
        if (!pool.byFile.has(e.f.path)) pool.byFile.set(e.f.path, { list: [], i: 0 });
        pool.byFile.get(e.f.path).list.push(e);
      }
    }
    const take = (c) => {
      while (c.i < c.list.length && c.list[c.i].partner) c.i++;
      return c.i < c.list.length ? c.list[c.i++] : null;
    };
    for (const pool of pools.values()) {
      const any = { list: pool.add, i: 0 };
      for (const a of pool.del) {
        const only = allowed(a);
        let b = null;
        if (!only) b = take(any);
        else for (const p of only) if ((b = pool.byFile.has(p) ? take(pool.byFile.get(p)) : null)) break;
        if (b) pair(a, b);
      }
    }
  };
  // 1. Within a hunk: re-indents and in-place reorders.
  pairBy((e) => `${e.f.path}\0${e.hi}\0${e.key}`);
  // 2. Anywhere in the change, for lines with real content: moves.
  pairBy((e) => (hasIdentity(e.key) ? e.key : null));
  // 3. Punctuation-only lines (`}`, `);`) carry no identity, so they only pair within a file
  //    or with a file that real moved lines already tie this one to — never arbitrarily.
  const linked = new Map();
  for (const e of entries) {
    if (!e.partner || e.partner.f === e.f || !hasIdentity(e.key)) continue;
    if (!linked.has(e.f.path)) linked.set(e.f.path, new Set());
    linked.get(e.f.path).add(e.partner.f.path);
  }
  pairBy(
    (e) => e.key,
    (a) => [a.f.path, ...(linked.get(a.f.path) || [])],
  );
  const byFile = new Map();
  for (const e of entries) byFile.set(e.f, [...(byFile.get(e.f) || []), e]);
  const tick = (s) => `\`${s}\``;
  for (const f of files) {
    if (f.binary || f.generated) continue;
    if (!f.hunks.length) {
      if (f.status === "renamed" || f.status === "copied")
        f.mechanical = { kind: "rename", proof: `${f.status === "copied" ? "Copied" : "Renamed"} from ${tick(f.oldPath)} with identical contents.` };
      else if (f.status === "modified") f.mechanical = { kind: "mode", proof: "No content change (file mode only)." };
      continue;
    }
    const mine = byFile.get(f) || [];
    if (!mine.length) {
      f.mechanical = { kind: "whitespace", proof: "Only blank lines changed." };
      continue;
    }
    // Every non-blank changed line must have a partner, and a file whose only changes are
    // punctuation lines (braces, brackets) proves nothing.
    if (!mine.every((e) => e.partner) || !mine.some((e) => hasIdentity(e.key))) continue;
    const moved = mine.filter((e) => e.l.mv[0] === "moved");
    const indented = mine.filter((e) => e.l.mv[0] === "indent").length / 2;
    const others = [...new Set(moved.map((e) => e.l.mv[1]).filter((p) => p !== f.path))];
    const reordered = moved.some((e) => e.l.mv[1] === f.path);
    if (!moved.length) {
      f.mechanical = { kind: "whitespace", proof: `Only whitespace changed: ${indented} line${indented === 1 ? "" : "s"} re-indented or trimmed. Identical otherwise.` };
      continue;
    }
    const where = others.length ? `between this file and ${others.slice(0, 3).map(tick).join(", ")}${others.length > 3 ? ` and ${others.length - 3} more` : ""}` : "within this file";
    let proof = `No new code: every changed line is an existing line moved ${where}${indented ? ` (${indented} also re-indented)` : ""}.`;
    if (reordered) proof += " Lines were reordered within the file, and order can change behavior.";
    if (others.length) proof += " Moved code can behave differently where it lands (imports, scope).";
    f.mechanical = { kind: "moved", proof, from: others };
  }
}

// ───────────────────────────────────────────────────────────── tests and concerns

const TEST_PATH = /(^|\/)(__tests__|tests?|test-d|tests?-[a-z]+|[a-z]+-tests?|spec|specs|e2e)\/|\.(test|spec)\.[A-Za-z0-9]+$|_(test|spec)\.[A-Za-z0-9]+$|(^|\/)test_[^/]+$|[a-z0-9]Tests?\.[A-Za-z]+$/;
const isTestPath = (p) => TEST_PATH.test(p);

// The name of the thing a test file tests: foo.test.ts, foo_test.go, test_foo.py,
// FooTest.java, FooTests.cs, foo_spec.rb → foo.
function testStem(p) {
  let b = path.basename(p).replace(/\.[^.]+$/, "");
  b = b.replace(/[._-](test|spec)s?$/i, "").replace(/^test[_-]/i, "");
  if (/[a-z0-9]Tests?$/.test(b)) b = b.replace(/Tests?$/, "");
  return b.toLowerCase();
}
const stem = (p) => path.basename(p).replace(/\.[^.]+$/, "").toLowerCase();

// For each test file in the change, the changed source file it most likely tests.
function pairTests(paths) {
  const sources = paths.filter((p) => !isTestPath(p));
  const out = new Map();
  for (const t of paths.filter(isTestPath)) {
    const want = testStem(t);
    const cands = sources.filter((s) => stem(s) === want);
    if (!cands.length) continue;
    // Prefer the same language, then the nearest directory.
    const dist = (s) => {
      const a = path.dirname(s).split("/");
      const b = path.dirname(t).split("/");
      let i = 0;
      while (i < a.length && i < b.length && a[i] === b[i]) i++;
      return a.length + b.length - 2 * i;
    };
    const ext = path.extname(t);
    cands.sort((x, y) => (path.extname(x) === ext ? 0 : 1) - (path.extname(y) === ext ? 0 : 1) || dist(x) - dist(y));
    out.set(t, cands[0]);
  }
  return out;
}

// A starting set of concerns for the skeleton: each source file followed by its tests,
// grouped by directory. The agent renames, merges, and reorders them.
function suggestConcerns(files) {
  const live = files.filter((f) => !f.generated && !f.mechanical).map((f) => f.path);
  const tests = pairTests(live);
  const testsOf = new Map();
  for (const [t, src] of tests) testsOf.set(src, [...(testsOf.get(src) || []), t]);
  const byDir = new Map();
  for (const p of live) {
    if (tests.has(p)) continue; // listed right after its source
    const dir = path.dirname(p);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(p, ...(testsOf.get(p) || []).sort());
  }
  return [...byDir.entries()].map(([dir, paths]) => ({ title: dir === "." ? "Top-level files" : dir, why: "", files: paths }));
}

// ───────────────────────────────────────────────────────────── security cues
//
// A cue is a prompt, not a verdict: "check whether…", phrased as a question and pointing at one
// line. Braz et al. (ICSE 2022) found that telling reviewers to look for security problems raised
// detection about 8×, and that a checklist added nothing, so the page shows one specific question
// on a hunk and nothing like a list. It stays rare: patterns are narrow, at most one cue per
// hunk, two per file, and SEC_MAX per change. Detection is deterministic and reads only the
// diff, so nothing in a PR description can steer or silence it.
const SEC_MAX = 5;
const SEC_PER_FILE = 2;
const SEC_SKIP = /\.(md|mdx|markdown|txt|rst|adoc|json|csv|tsv|lock|lockb|sum|svg|snap)$|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|npm-shrinkwrap\.json|cargo\.lock|gemfile\.lock|poetry\.lock|go\.sum)$/i;
const COMMENT_LINE = /^\s*(\/\/|#|\*|\/\*|<!--|--\s|;|import\b|from\s+\S+\s+import\b|export\s*(\{|\*)|using\b|use\s|require\b|#include)/;
const SEC_RULES = [
  { cat: "injection", rank: 2, re: /(?<![.\w])exec\s*\(|\bchild_process\.exec\s*\(|\bexecSync\s*\(|\beval\s*\(|\bnew Function\s*\(|\bos\.(?:system|popen)\s*\(|dangerouslySetInnerHTML|\.innerHTML\s*=(?!=)|\bdocument\.write\s*\(|\bshell\s*=\s*True/, cue: (id) => `Can anything from outside the program reach \`${id}\`?` },
  { cat: "sql", rank: 3, re: /\b(?:select\b[^;]*\bfrom|insert\s+into|update\s+\S+\s+set|delete\s+from)\b/i, also: /\$\{|["'`]\s*\+\s*\w|\w\s*\+\s*["'`]|\.format\(|\bf["']|#\{/, id: () => "", cue: () => "Are the values in this query bound as parameters, or built into the string?" },
  { cat: "deserialization", rank: 4, re: /\b(?:pickle\.loads?|cPickle\.loads?|marshal\.loads?|yaml\.unsafe_load|yaml\.load(?!.*Safe)|unserialize|Marshal\.load|ObjectInputStream|BinaryFormatter|XMLDecoder)\b/, cue: (id) => `Is \`${id}\` ever given data that an outside party controls?` },
  { cat: "tls", rank: 5, re: /rejectUnauthorized\s*:\s*false|InsecureSkipVerify|\bverify\s*=\s*False|NODE_TLS_REJECT_UNAUTHORIZED/, id: () => "", cue: () => "Why is certificate verification off here, and can this reach production?" },
  { cat: "weak-hash", rank: 5, re: /createHash\(\s*["'](?:md5|sha1)["']|hashlib\.(?:md5|sha1)\b/, id: () => "", cue: () => "Is a weak hash (MD5 or SHA-1) acceptable for what this one protects?" },
  { cat: "crypto", rank: 5, re: /\b(?:createHmac|createCipheriv|createDecipheriv|createSign|createVerify|timingSafeEqual|bcrypt|scrypt|argon2|pbkdf2)\b|\bsubtle\.(?:sign|verify|encrypt|decrypt|deriveKey|deriveBits)\b/i, cue: (id) => `Are the algorithm, key source and comparison in \`${id}\` sound?` },
  { cat: "randomness", rank: 5, re: /\bMath\.random\(\)|\brandom\.random\(\)/, also: /token|secret|nonce|session|password|salt|otp|api[_-]?key/i, cue: (id) => `Is \`${id}\` acceptable for a value that works as a token or secret?` },
  { cat: "access", rank: 6, re: /\b(?:isAdmin|is_admin|isOwner|is_owner|isSuperuser|is_superuser|hasRole|has_role|hasPermission|has_permission|checkPermission|check_permission|requireRole|requirePermission|permission_required|login_required|canActivate)\b/, cue: (id) => `Is \`${id}\` applied on every path that reaches this code, and does it deny by default?` },
  // canX(...) is too common a name (canRetry, canUseDOM) to count without a sign it's about people.
  { cat: "access", rank: 6, re: /\bcan[A-Z]\w*\b/, also: /\b(?:user|role|perm\w*|owner|admin|member|session|auth\w*|acl|policy|forbidden|denied|403|401|ability|principal|actor)\b/i, cue: (id) => `Is \`${id}\` applied on every path that reaches this code, and does it deny by default?` },
  { cat: "cookie", rank: 7, re: /\b(?:httpOnly|secure|sameSite)\s*[:=]\s*(?:false|["']none["'])/i, cue: () => "Why is this cookie flag relaxed?" },
  { cat: "auth", rank: 7, re: /\b(?:authenticat\w*|authoris\w*|authoriz\w*|oauth2?|csrf|xsrf|saml|jwt|bearer|isAuthenticated|is_authenticated|requireAuth|require_auth)\b/i, cue: (id) => `Does the handling of \`${id}\` here cover every request that needs it?` },
];
// A removed line that mentions one of these is a check that may have gone: worth a look unless
// the same word still appears on an added line in the hunk.
const SEC_GUARD = /\b(?:authoriz\w*|authoris\w*|authenticat\w*|isAdmin|hasPermission|has_permission|checkPermission|requireAuth|requireRole|csrf|sanitiz\w*|escapeHtml|escape_html|validat\w*|verifySignature)\b/i;

function secMatch(rule, s) {
  const m = rule.re.exec(s);
  if (!m || (rule.also && !rule.also.test(s))) return null;
  return (rule.id ? rule.id() : m[0].replace(/\s*[(=]$/, "")).trim();
}

function markSecurityCues(files) {
  const found = [];
  files.forEach((f, fi) => {
    if (f.generated || f.mechanical || f.binary || isTestPath(f.path) || SEC_SKIP.test(f.path)) return;
    f.hunks.forEach((h, hi) => {
      let best = null;
      const claim = (rank, cand) => {
        if (!best || rank < best.rank) best = { rank, ...cand };
      };
      const addedText = h.lines.filter((l) => l.t === "+").map((l) => l.s.toLowerCase()).join("\n");
      for (const l of h.lines) {
        if (l.t === " " || l.mv || COMMENT_LINE.test(l.s) || l.s.length > 400) continue; // moved lines aren't new
        if (l.t === "-") {
          const m = SEC_GUARD.exec(l.s);
          if (m && !addedText.includes(m[0].toLowerCase()))
            claim(1, { cat: "removed-check", side: "old", line: l.o, text: `This hunk removes a check that mentions \`${m[0]}\`. Does an equivalent check still run on this path?` });
          continue;
        }
        for (const rule of SEC_RULES) {
          if (best && best.rank <= rule.rank) break;
          const id = secMatch(rule, l.s);
          if (id !== null) {
            claim(rule.rank, { cat: rule.cat, side: "new", line: l.n, text: rule.cue(id) });
            break;
          }
        }
      }
      if (best) found.push({ fi, hi, best });
    });
  });
  // Keep the strongest few across the whole change; say nothing about the rest.
  const perFile = new Map();
  let kept = 0;
  for (const { fi, hi, best } of found.sort((a, b) => a.best.rank - b.best.rank || a.fi - b.fi || a.hi - b.hi)) {
    if (kept >= SEC_MAX) break;
    const used = perFile.get(fi) || 0;
    if (used >= SEC_PER_FILE) continue;
    perFile.set(fi, used + 1);
    kept++;
    const { rank, ...cue } = best;
    files[fi].hunks[hi].sec = cue;
  }
}

// ───────────────────────────────────────────────────────────── risk signals
//
// Facts a reviewer can check, computed from git and file paths only. They never read the PR
// title or description, or the messages of the commits under review, so what the author wrote
// can't steer them. Each carries a provenance tag: "verified" (git history or file paths, with
// the command that reproduces it) or "author text" (earlier commit messages, classified by
// wording). No score is computed and `risk.level` is never touched: research on defect
// prediction finds the reasons help reviewers more than a number does, and the models drift.
const HISTORY_DAYS = 730;
const FIX_DAYS = 365;
const HISTORY_TIMEOUT_MS = 20_000;
const MAX_HISTORY_PATHS = 400;
const NOT_A_PERSON = /\[bot\]|^(?:dependabot|renovate|github-actions|greenkeeper|snyk)\b/i;
const FIX_COMMIT = /^(?:fix|bugfix|hotfix)(?:\([^)]*\))?!?:|^revert\b|\b(?:fix(?:e[sd]|ing)?|bug ?fix(?:e[sd])?|hotfix|regressions?|crash(?:es|ed)?)\b/i;
const NOT_A_FIX = /\b(?:typos?|lint(?:ing)?|format(?:ting)?|prettier|whitespace|spelling|comments?|docs?|readme|changelog|ci|flaky|snapshots?|tests?)\b/i;
const NON_CODE_LANG = new Set(["json", "yaml", "markdown", "css", "scss", "less", "xml", "ini", "diff", "dockerfile", "nginx"]);
const SENSITIVE_WORDS = {
  "authentication and access": ["auth", "authn", "authz", "authentication", "authorization", "oauth", "login", "logout", "signin", "signup", "session", "sessions", "permission", "permissions", "acl", "rbac", "sso", "saml", "jwt"],
  "secrets and crypto": ["crypto", "secret", "secrets", "credentials", "password", "passwords", "token", "tokens", "certs", "tls", "ssl", "encryption", "security"],
  "money": ["billing", "payment", "payments", "invoice", "invoices", "checkout", "subscription", "subscriptions"],
  "data migrations": ["migration", "migrations", "migrate"],
  "build and deploy": ["workflows", "dockerfile", "terraform", "helm", "k8s", "kubernetes", "deploy", "deployment", "iam"],
};

// Like git(), but bounded in time and quiet on failure: a signal we can't compute is left out.
function gitQuiet(args, { cwd, timeout = HISTORY_TIMEOUT_MS, okCodes = [0] } = {}) {
  const r = spawnSync("git", ["-c", "core.quotePath=false", ...args], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout });
  return r.error || !okCodes.includes(r.status) ? null : r.stdout;
}

// Names come from git and end up in rendered Markdown: drop anything that could format or link.
const plainName = (n) => String(n).replace(/[`*_~\[\]()<>|\\]/g, "").trim();
const isoDay = (d) => d.toISOString().slice(0, 10);
const shortList = (items, n = 3) => items.slice(0, n);

// Who wrote this change, by mailmap-normalized email. Emails stay in memory; only names are kept.
function changeAuthors(root, { logRange, worktree }) {
  const keys = new Set();
  const names = new Set();
  const add = (name, email) => {
    if (!email) return;
    keys.add(email.toLowerCase());
    if (name) names.add(plainName(name));
  };
  if (logRange) {
    const out = gitQuiet(["log", "--no-merges", "--no-show-signature", "--format=%aN%x1f%aE", logRange], { cwd: root });
    for (const line of (out || "").split("\n")) {
      const [n, e] = line.split("\x1f");
      if (e) add(n, e);
    }
  }
  if (worktree) {
    const e = (gitQuiet(["config", "user.email"], { cwd: root, timeout: 5000 }) || "").trim();
    const n = (gitQuiet(["config", "user.name"], { cwd: root, timeout: 5000 }) || "").trim();
    // `git log` output is already mailmap-mapped (%aN/%aE); a config identity is not.
    const mapped = e && gitQuiet(["check-mailmap", `${n || "x"} <${e}>`], { cwd: root, timeout: 5000 });
    const m = mapped && /^(.*?)\s*<([^>]*)>\s*$/.exec(mapped.trim());
    if (m) add(m[1], m[2]);
    else add(n, e);
  }
  return { keys, names: [...names] };
}

function historySignals(root, files, { baseSha, logRange, worktree, redact }) {
  const out = { items: [], notes: [] };
  const live = files.filter((f) => !f.generated && !f.mechanical && !f.binary);
  const existing = live.filter((f) => f.status !== "added");
  const code = live.filter((f) => f.language && !NON_CODE_LANG.has(f.language) && !isTestPath(f.path));

  // ── from file paths alone
  const dirs = new Set(live.map((f) => path.dirname(f.path)));
  const tops = new Set(live.map((f) => (f.path.includes("/") ? f.path.split("/")[0] : ".")));
  if (live.length > 1 && (tops.size >= 3 || dirs.size >= 6))
    out.items.push({ id: "spread", tag: "verified", via: "file paths", text: `Touches ${dirs.size} directories across ${tops.size} top-level areas: ${shortList([...tops].sort(), 6).map((t) => (t === "." ? "the repo root" : `\`${t}\``)).join(", ")}${tops.size > 6 ? ", …" : ""}.` });

  const hits = new Map();
  for (const f of live) {
    if (f.language === "markdown" || /\.(txt|rst|adoc)$/i.test(f.path)) continue; // docs about auth aren't auth code
    const segs = f.path.toLowerCase().split("/");
    for (const [label, words] of Object.entries(SENSITIVE_WORDS)) {
      const hit = segs.some((seg, i) => {
        const tokens = (i === segs.length - 1 ? seg : seg.replace(/^\./, "")).split(/[._-]/).filter(Boolean);
        return tokens.some((t) => words.includes(t));
      });
      if (hit) hits.set(label, [...(hits.get(label) || []), f.path]);
    }
  }
  if (hits.size)
    out.items.push({
      id: "paths",
      tag: "verified",
      via: "file paths",
      text: `Path names suggest ${[...hits].map(([label, ps]) => `${label} (${ps.length})`).join(", ")}.`,
      files: shortList([...new Set([...hits.values()].flat())], 4),
    });

  const repoHasTests = () => (baseSha ? (gitQuiet(["ls-tree", "-r", "--name-only", baseSha], { cwd: root }) || "").split("\n").some(isTestPath) : false);
  if (code.length && !files.some((f) => isTestPath(f.path)) && repoHasTests())
    out.items.push({ id: "tests", tag: "verified", via: "file paths", text: `No test file changed alongside ${code.length} source file${code.length === 1 ? "" : "s"}.` });

  const testEdits = [];
  for (const f of existing) {
    if (!isTestPath(f.oldPath) && !isTestPath(f.path)) continue;
    let deleted = 0;
    let substantive = 0;
    for (const hunk of f.hunks) {
      for (const line of hunk.lines) {
        if (line.t !== "-") continue;
        const content = line.s.trim();
        if (content === REDACTED) continue;
        deleted++;
        if (/^[\[\]{}()<>,;:.'"`\s]*$/.test(content) || content.startsWith("import ") ||
            /^export\s+(?:type\s+)?(?:\{[^}]*\}|\*(?:\s+as\s+\S+)?)\s*from\b/.test(content)) continue;
        substantive++;
      }
    }
    if (substantive) testEdits.push({ path: f.path, deleted, substantive });
  }
  if (testEdits.length) {
    testEdits.sort((a, b) => b.substantive - a.substantive);
    out.items.push({
      id: "test-edits",
      tag: "verified",
      via: "the diff",
      text: `Changed lines in ${testEdits.length} existing test file${testEdits.length === 1 ? "" : "s"}: assertions, expected values or fixtures may have moved.`,
      files: shortList(testEdits.map((f) => f.path), 4),
      counts: testEdits,
    });
  }

  // ── from history
  if (!existing.length || !baseSha) return out; // nothing earlier to read (or the base is the empty tree)
  const noHistory = (why) => out.notes.push(`History signals left out: ${why}.`);
  if (gitQuiet(["rev-parse", "--is-shallow-repository"], { cwd: root, timeout: 5000 })?.trim() === "true") return (noHistory("this is a shallow clone, so history is incomplete"), out);
  const baseDateStr = (gitQuiet(["log", "-1", "--format=%cI", baseSha], { cwd: root, timeout: 5000 }) || "").trim();
  if (!baseDateStr) return (noHistory("the base commit's date couldn't be read"), out);
  const baseDate = new Date(baseDateStr);
  // Never claim a window longer than the repository's own history.
  const rootDay = (gitQuiet(["log", "--max-parents=0", "--format=%cI", baseSha], { cwd: root, timeout: 5000 }) || "").split("\n").filter(Boolean).map((d) => d.slice(0, 10)).sort()[0] || "";
  const windowStart = isoDay(new Date(baseDate.getTime() - HISTORY_DAYS * 86400_000));
  const since = rootDay > windowStart ? rootDay : windowStart;
  const fixStart = isoDay(new Date(baseDate.getTime() - FIX_DAYS * 86400_000));
  const fixSince = rootDay > fixStart ? rootDay : fixStart;
  const baseDay = isoDay(baseDate);
  const authors = changeAuthors(root, { logRange, worktree });

  const histPath = (f) => f.oldPath || f.path;
  const paths = [...new Set(existing.sort((a, b) => b.additions + b.deletions - (a.additions + a.deletions)).map(histPath))].slice(0, MAX_HISTORY_PATHS);
  const raw = gitQuiet(
    ["--literal-pathspecs", "log", baseSha, "--no-merges", "--no-renames", "--no-show-signature", `--since=${isoDay(new Date(new Date(since).getTime() - 86400_000))}`, "--format=%x1e%aN%x1f%aE%x1f%cI%x1f%s", "--name-only", "--", ...paths],
    { cwd: root },
  );
  if (raw === null) return (noHistory("reading history timed out or failed"), out);
  const hist = new Map(); // path -> [{key, name, day, subject}]
  for (const rec of raw.split("\x1e").slice(1)) {
    const [head, ...rest] = rec.split("\n");
    const [name, email, date, subject] = head.split("\x1f");
    const c = { key: (email || "").toLowerCase(), name, day: (date || "").slice(0, 10), at: date || "", subject: subject || "" };
    if (c.day < since) continue; // the git bound is a day early, to dodge time-zone edges
    for (const p of rest) if (p) (hist.get(p) || hist.set(p, []).get(p)).push(c);
  }
  const by = (f) => hist.get(histPath(f)) || [];
  const listFiles = (fs) => shortList(fs.map((f) => f.path), 3);

  if (authors.keys.size) {
    // Only files someone else touched in the window: a file nobody touched says nothing about the author.
    const active = existing.filter((f) => by(f).length);
    const strangers = active.filter((f) => !by(f).some((c) => authors.keys.has(c.key)));
    if (strangers.length)
      out.items.push({
        id: "familiarity",
        tag: "verified",
        via: "git history by path; renames before this change aren't followed",
        text: `${authors.names.length === 1 ? authors.names[0] : "The author"} made no commit to ${strangers.length} of the ${active.length} changed files that others committed to between ${since} and the base commit (${baseDay}).`,
        files: listFiles(strangers),
        cmd: `git log --no-merges --since=${since} --format=%aN ${baseSha.slice(0, 10)} -- <file>`,
      });

    const owned = existing
      .map((f) => {
        const cs = by(f);
        const tally = new Map();
        for (const c of cs) tally.set(c.key, { n: (tally.get(c.key)?.n || 0) + 1, name: c.name });
        const [top] = [...tally].sort((a, b) => b[1].n - a[1].n);
        return { f, total: cs.length, top: top && { key: top[0], ...top[1] } };
      })
      .filter((o) => o.total >= 5 && o.top && o.top.n / o.total >= 0.6 && !authors.keys.has(o.top.key) && !NOT_A_PERSON.test(o.top.name || ""))
      .sort((a, b) => b.top.n / b.total - a.top.n / a.total || b.total - a.total);
    if (owned.length)
      out.items.push({
        id: "ownership",
        tag: "verified",
        via: "git history by path; renames before this change aren't followed",
        text:
          owned.length === 1
            ? `${plainName(owned[0].top.name)} wrote ${Math.round((owned[0].top.n / owned[0].total) * 100)}% of ${owned[0].total} earlier commits to \`${path.basename(owned[0].f.path)}\`, not the author (since ${since}).`
            : `${owned.length} changed files have a main author other than this change's: ${shortList(owned).map((o) => `${plainName(o.top.name)} wrote ${Math.round((o.top.n / o.total) * 100)}% of ${o.total} commits to \`${path.basename(o.f.path)}\``).join("; ")} (since ${since}).`,
        files: shortList(owned.map((o) => o.f.path)),
        cmd: `git shortlog -sn --no-merges --since=${since} ${baseSha.slice(0, 10)} -- <file>`,
      });
  } else out.notes.push("Author familiarity left out: the author's identity couldn't be determined.");

  const fixed = existing
    .map((f) => ({ f, fixes: by(f).filter((c) => c.day >= fixSince && FIX_COMMIT.test(c.subject) && !NOT_A_FIX.test(c.subject)) }))
    .filter((x) => new Set(x.fixes.map((c) => c.day)).size >= 2) // repeated over time, not one burst of work
    .sort((a, b) => b.fixes.length - a.fixes.length);
  if (fixed.length) {
    const top = fixed[0];
    const latest = top.fixes.slice().sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))[0];
    out.items.push({
      id: "fixes",
      tag: "author text",
      via: "earlier commit messages (a subject that says fix, hotfix, revert, regression, or crash, and isn't about typos, lint, formatting, comments, docs, CI, or tests)",
      // Every file with its count, so the claim can be checked file by file.
      text: `${fixed.length === 1 ? "One file has" : `${fixed.length} files have`} had repeated fix-style commits since ${fixSince}: ${fixed
        .slice(0, 8)
        .map((x) => `\`${path.basename(x.f.path)}\` ${x.fixes.length}`)
        .join(", ")}${fixed.length > 8 ? `, and ${fixed.length - 8} more` : ""}. The latest, in \`${path.basename(top.f.path)}\`, was on ${latest.day}.`,
      // Shown on the page only: review.txt is read by the agent, and old commit wording isn't something to feed it.
      quote: redact(latest.subject, null, "a commit message in the history").slice(0, 80),
      files: shortList(fixed.map((x) => x.f.path), 8),
      cmd: `git log --no-merges --since=${fixSince} --format=%s ${baseSha.slice(0, 10)} -- <file>, counting the fix-style subjects`,
    });
  }
  return out;
}

// ───────────────────────────────────────────────────────────── blast radius
//
// Where the names this change defines, removes, or edits appear elsewhere at head. It's a text
// search (`git grep -w`), so every claim is "mentioned", never "called": a same-named symbol
// matches too, and dynamic calls don't. To stay worth reading it covers only languages whose
// definitions can be spotted reliably, skips short and generic names, and says so when a name
// is defined more than once or appears too widely to mean anything.
const BLAST_LANGS = new Set(["javascript", "typescript", "python", "go", "ruby"]);
const BLAST_MAX_NAMES = 40;
const BLAST_MAX_AT = 8;
const BLAST_COMMON_FILES = 60;
const GENERIC_NAMES = new Set([
  ...TRIVIAL_WORDS, "get", "set", "update", "render", "parse", "handle", "handler", "init", "main", "run", "start", "stop",
  "call", "apply", "load", "save", "close", "open", "read", "write", "next", "test", "setup", "teardown", "constructor",
  "tostring", "valueof", "index", "create", "delete", "remove", "process", "execute", "build", "make", "format", "validate",
  "reset", "clear", "value", "data", "name", "type", "list", "item", "items", "config", "options", "props", "state",
  "result", "error", "callback", "module", "exports", "require", "fetch", "send", "emit", "dispatch", "match", "check",
  "convert", "transform", "serialize", "deserialize", "toJSON", "tojson", "equals", "hash", "copy", "clone", "size", "length",
  "keys", "values", "entries", "push", "pop", "add", "has", "find", "filter", "map", "reduce", "sort", "merge", "wrap", "collect", "report", "log",
]);
const DEF_PATTERNS = {
  javascript: [
    [/^(\s*)(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_]\w*)/, "function"],
    [/^(\s*)(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_]\w*)/, "type"],
    [/^(\s*)(?:export\s+)?(?:declare\s+)?(?:interface|type|enum)\s+([A-Za-z_]\w*)/, "type"],
    [/^()(?:export\s+)?(?:const|let|var)\s+([A-Za-z_]\w*)\s*(?::[^=]*)?=\s*(?:async\s+)?(?:function\b|\((?:[^()]|\([^()]*\))*\)\s*(?::[^=]*)?=>|[A-Za-z_]\w*\s*=>)/, "function"],
    [/^(\s+)(?:(?:public|private|protected|static|async|readonly|override|abstract|get|set)\s+)*([A-Za-z_]\w*)\s*(?:<[^>]*>)?\s*\((?:[^()]|\([^()]*\))*\)\s*(?::\s*[^={;]+)?\{\s*$/, "function"],
  ],
  python: [
    [/^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)/, "function"],
    [/^(\s*)class\s+([A-Za-z_]\w*)/, "type"],
  ],
  go: [
    [/^()func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, "function"],
    [/^()type\s+([A-Za-z_]\w*)/, "type"],
  ],
  ruby: [
    [/^(\s*)def\s+(?:self\.)?([A-Za-z_]\w*)(?![?!=\w])/, "function"],
    [/^(\s*)(?:class|module)\s+([A-Z]\w*)/, "type"],
  ],
};
DEF_PATTERNS.typescript = DEF_PATTERNS.javascript;
const NOT_A_METHOD = new Set(["if", "for", "while", "switch", "catch", "return", "function", "with", "else", "do", "try"]);
const CONTAINER = /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:class|interface|module|impl)\b/;
const COMMENT_ONLY = /^\s*(\/\/|#|\*|\/\*|<!--|--\s|""")/;
// Per language: `#` starts a comment in Python and Ruby but is a private member in JS/TS.
const LINE_COMMENT = { javascript: /^\s*(\/\/|\/\*|\*)/, typescript: /^\s*(\/\/|\/\*|\*)/, go: /^\s*(\/\/|\/\*|\*)/, python: /^\s*#/, ruby: /^\s*#/ };
const isCommentLine = (lang, s) => (LINE_COMMENT[lang] || COMMENT_ONLY).test(s);
const IMPORT_LINE = /^\s*(?:import\b|from\s+\S+\s+import\b|export\s*(?:\{[^}]*\}|\*)\s*from\b|(?:const|let|var)\s*\{[^}]*\}\s*=\s*require\(|require(?:_relative)?\b)/;

// 1-based numbers of lines inside block comments or docstrings (JSDoc without leading
// asterisks, Python docstrings, Ruby =begin blocks). Rough, but strings rarely fool it.
function blockCommentLines(lang, lines) {
  const out = new Set();
  let open = null;
  lines.forEach((s, i) => {
    const t = s.trim();
    if (open) {
      out.add(i + 1);
      if (open.test(t)) open = null;
      return;
    }
    if (lang === "python") {
      const q = /^[rubfRUBF]*("""|''')/.exec(t);
      if (q) {
        out.add(i + 1);
        if (t.split(q[1]).length - 1 < 2) open = q[1] === '"""' ? /"""/ : /'''/;
      }
    } else if (lang === "ruby") {
      if (/^=begin\b/.test(t)) {
        out.add(i + 1);
        open = /^=end\b/;
      }
    } else if (t.startsWith("/*")) {
      out.add(i + 1);
      if (!t.slice(2).includes("*/")) open = /\*\//;
    }
  });
  return out;
}
const NO_SNIPPET = /\.(pem|key|p12|pfx|crt|cer|der|keystore|jks)$/i;
const DOC_FILE = /\.(md|mdx|markdown|txt|rst|adoc)$|(^|\/)(changelog|changes|history|news)(\.|$)/i;

const BLAST_CHANGE = { removed: "removed", signature: "signature-changed", body: "body-changed", added: "new" };
// Worth its own row: mentioned beyond the diff, defined twice, or removed but still named somewhere.
const blastRow = (s) => s.outside.files > 0 || s.alsoDefined.length > 0 || (s.change === "removed" && (s.inChange.lines || s.testFiles || s.comments || s.docs));

// A definition line up to its body: past the balanced parameter list, before the first `{` or a
// trailing colon. Keeps destructured parameters; drops one-line bodies.
function signatureOf(line) {
  const t = line.trim();
  let i = t.indexOf("(");
  if (i >= 0)
    for (let depth = 0; i < t.length; i++) {
      if (t[i] === "(") depth++;
      else if (t[i] === ")" && --depth === 0) break;
    }
  const brace = t.indexOf("{", Math.max(0, i));
  return (brace > 0 ? t.slice(0, brace) : t).replace(/:\s*(#.*)?$/, "").trim();
}

function defAt(lang, s) {
  if (!s || s.length > 300) return null;
  for (const [re, kind] of DEF_PATTERNS[lang] || []) {
    const m = re.exec(s);
    if (m && !NOT_A_METHOD.has(m[2])) return { name: m[2], kind, indent: m[1].replace(/\t/g, "    ").length };
  }
  return null;
}
const indentOf = (s) => (/^\s*/.exec(s)[0] || "").replace(/\t/g, "    ").length;

// The nearest line above `idx` (0-based) with less indentation that isn't blank, a comment, or a decorator.
function parentLine(lines, idx, indent) {
  for (let i = idx - 1, n = 0; i >= 0 && n < 3000; i--, n++) {
    const s = lines[i];
    if (!s.trim() || COMMENT_ONLY.test(s) || /^\s*@/.test(s)) continue;
    if (indentOf(s) < indent) return s;
  }
  return null;
}
// A definition worth tracking: top-level, or directly inside a class or module (not a nested helper).
const isOuterDef = (lines, idx, def) => def.indent === 0 || (lines && CONTAINER.test(parentLine(lines, idx, def.indent) || ""));

// The outer definition enclosing a line at `indent`, looking upward from just above index `idx`.
function enclosingDef(lang, lines, idx, indent) {
  for (let i = idx - 1, n = 0; i >= 0 && n < 3000 && indent > 0; i--, n++) {
    const s = lines[i];
    if (!s.trim() || COMMENT_ONLY.test(s)) continue;
    const ind = indentOf(s);
    if (ind >= indent) continue;
    indent = ind;
    const d = defAt(lang, s);
    if (d && isOuterDef(lines, i, d)) return { ...d, line: i + 1 };
  }
  return null;
}

function changedSymbols(files, readOld, readNew) {
  const syms = new Map(); // name -> symbol
  const add = (name, info, rank) => {
    if (name.length < 4 || GENERIC_NAMES.has(name.toLowerCase())) return;
    const cur = syms.get(name);
    if (!cur || rank < cur.rank) syms.set(name, { name, rank, ...info });
  };
  const added = new Map();
  const removed = new Map();
  for (const f of files) {
    const lang = f.language;
    if (!BLAST_LANGS.has(lang) || f.generated || f.mechanical || f.binary || isTestPath(f.path)) continue;
    let newLines, oldLines, docNew, docOld;
    const nl = () => (newLines ??= (f.status === "deleted" ? null : readNew(f.path))?.split("\n") || null);
    const ol = () => (oldLines ??= (f.status === "added" ? null : readOld(f.oldPath || f.path))?.split("\n") || null);
    for (const h of f.hunks) {
      for (const l of h.lines) {
        if (l.t === " " || l.mv) continue;
        const d = defAt(lang, l.s);
        if (!d) continue;
        const lines = l.t === "+" ? nl() : ol();
        const ln = l.t === "+" ? l.n : l.o;
        // A definition inside a doc comment (an @example, a docstring) is sample code, not this file's.
        const doc = l.t === "+" ? (docNew ??= blockCommentLines(lang, lines || [])) : (docOld ??= blockCommentLines(lang, lines || []));
        if (doc.has(ln)) continue;
        if (d.indent > 0 && !(lines && isOuterDef(lines, ln - 1, d))) continue;
        const map = l.t === "+" ? added : removed;
        // Compare signatures, not one-line bodies: stop at the body's opening brace (the first one
        // after the parameter list, so destructured parameters stay in) or a trailing colon.
        const sig = signatureOf(l.s);
        if (!map.has(d.name)) map.set(d.name, { file: f.path, line: ln, kind: d.kind, text: sig, top: d.indent === 0 });
      }
    }
  }
  for (const [name, r] of removed) {
    const a = added.get(name);
    if (!a) add(name, { kind: r.kind, change: "removed", file: r.file, line: r.line, side: "old", top: r.top }, 0);
    else if (a.text !== r.text) add(name, { kind: a.kind, change: "signature", file: a.file, line: a.line, side: "new", top: a.top }, 1);
    else add(name, { kind: a.kind, change: "body", file: a.file, line: a.line, side: "new", top: a.top }, 2);
  }
  for (const [name, a] of added) if (!removed.has(name)) add(name, { kind: a.kind, change: "added", file: a.file, line: a.line, side: "new", top: a.top }, 3);
  // Bodies that changed inside an outer definition.
  for (const f of files) {
    const lang = f.language;
    // An added file's definitions are all new already; a deleted one's are all removed.
    if (!BLAST_LANGS.has(lang) || f.generated || f.mechanical || f.binary || isTestPath(f.path) || f.status === "deleted" || f.status === "added") continue;
    let lines = null;
    let docNew = null;
    let docOld = null;
    let budget = 400; // changed lines looked up per file: enough to find the edited definitions
    for (const h of f.hunks) {
      let anchor = null;
      for (const l of h.lines) {
        if (l.n !== undefined) anchor = l.n;
        if (l.t === " " || l.mv || !l.s.trim() || isCommentLine(lang, l.s) || budget-- <= 0) continue;
        // Edits inside a doc comment don't change behavior.
        if (l.t === "+" && (docNew ??= blockCommentLines(lang, readNew(f.path)?.split("\n") || [])).has(l.n)) continue;
        if (l.t === "-" && (docOld ??= blockCommentLines(lang, readOld(f.oldPath || f.path)?.split("\n") || [])).has(l.o)) continue;
        // A removed line sat just after the last new-side line seen.
        const idx = l.t === "+" ? l.n - 1 : anchor ?? h.newStart - 1;
        lines ??= readNew(f.path)?.split("\n") || [];
        const d = enclosingDef(lang, lines, idx, indentOf(l.s));
        if (d && !added.has(d.name) && !removed.has(d.name)) add(d.name, { kind: d.kind, change: "body", file: f.path, line: d.line, side: "new", top: d.indent === 0 }, 2);
      }
    }
  }
  return [...syms.values()].sort((a, b) => a.rank - b.rank).slice(0, BLAST_MAX_NAMES);
}

const COCHANGE_NOISE = /(^|\/)(__snapshots__|goldens?)\/|\.(snap|golden|lock|min\.js|min\.css|map)$|(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|go\.sum)$/;
const COCHANGE_RELEASE = /^(changelog|changes|history|releases?|news)$/i;

function isCochangeNoise(p) {
  const basename = p.slice(p.lastIndexOf("/") + 1);
  return COCHANGE_NOISE.test(p) || COCHANGE_RELEASE.test(basename.replace(/\.(md|markdown|txt|rst|adoc)$/, ""));
}

function isReviewOutput(p, outRel) {
  return p.startsWith(".human-review/") || (outRel && (p === outRel || p.startsWith(outRel + "/")));
}

function coChanges(root, files, commit, outRel) {
  const result = { commits: 200, minCommits: 3, minShare: 0.3, partners: [], notes: [] };
  const changed = [...new Set(files.flatMap((f) => f.status === "renamed" && f.oldPath ? [f.path, f.oldPath] : [f.path]))].sort();
  if (!changed.length) return result;
  const tree = gitQuiet(["ls-tree", "-r", "--name-only", "-z", commit], { cwd: root });
  if (tree === null) return null;
  const changedSet = new Set(changed);
  const existing = new Set(tree.split("\0").filter((p) => p && !changedSet.has(p) && !isReviewOutput(p, outRel)
    && !isCochangeNoise(p)));
  const partners = new Map();
  const limit = 100;
  if (changed.length > limit) result.notes.push(`Often changed together skipped ${changed.length - limit} changed paths after the first ${limit}.`);
  for (const file of changed.slice(0, limit)) {
    const log = gitQuiet(["--literal-pathspecs", "log", "-n", String(result.commits), "--format=%x00%H", "--name-only", "-z",
      "--no-renames", "--full-diff", "--no-show-signature", commit, "--", file], { cwd: root });
    if (log === null) return null;
    const counts = new Map();
    let retained = 0;
    // A leading NUL marks each commit. Paths are NUL-delimited, even when they contain newlines.
    for (const chunk of log.slice(1).split("\0\0")) {
      if (!chunk) continue;
      const [, ...paths] = chunk.split("\0");
      if (paths.length) paths[0] = paths[0].replace(/^\n/, "");
      const touched = new Set(paths.filter(Boolean));
      if (touched.size > 50) continue;
      retained++;
      for (const p of touched) {
        if (existing.has(p)) counts.set(p, (counts.get(p) || 0) + 1);
      }
    }
    // Stable sort keeps the order in which equally frequent paths first appeared.
    for (const [p, together] of [...counts].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
      if (together < result.minCommits || together / retained < result.minShare) continue;
      if (isTestPath(p) || p.endsWith(".md")) continue;
      if (!partners.has(p)) partners.set(p, { path: p, with: [] });
      partners.get(p).with.push({ file, together, of: retained });
    }
  }
  const maxShare = (partner) => Math.max(...partner.with.map(({ together, of }) => together / of));
  result.partners = [...partners.values()].sort((a, b) => maxShare(b) - maxShare(a) || (a.path > b.path) - (a.path < b.path));
  return result;
}

function blastRadius(root, files, { headSha, worktree, untracked, outRel, readOld, readNew, redact }) {
  const out = { symbols: [], tests: { mentioning: [], unmentioned: [] }, notes: [] };
  const syms = changedSymbols(files, readOld, readNew);
  if (!syms.length) return out;
  const args = ["grep", "-I", "-n", "-z", "-w", "-F", ...syms.flatMap((s) => ["-e", s.name])];
  if (worktree) {
    if (untracked.length) args.push("--untracked");
  } else args.push(headSha);
  const raw = gitQuiet([...args, "--"], { cwd: root, okCodes: [0, 1] }); // 1: no matches
  if (raw === null) {
    out.notes.push("Blast radius left out: searching the repository failed or timed out.");
    return out;
  }
  // New-side lines the page shows in each changed file's diff. A mention anywhere else (another
  // file, or an unchanged stretch of a changed file) is one the reviewer won't see on the page.
  const shown = new Map(files.map((f) => [f.path, new Set(f.hunks.flatMap((h) => h.lines.map((l) => l.n).filter((n) => n !== undefined)))]));
  const prefix = worktree ? "" : `${headSha}:`;
  // `#name` in JS/TS is a private member, never the changed symbol.
  const word = new Map(syms.map((s) => [s.name, new RegExp(`(?<![\\w$#])${s.name}(?![\\w$])`)]));
  // In JS/TS a top-level function or type is used by its bare name; `x.name` is some object's property.
  const bare = new Map(syms.map((s) => [s.name, new RegExp(`(?<![\\w$#.])${s.name}(?![\\w$])`)]));
  const blockCache = new Map();
  const inBlock = (p, lang, line) => {
    if (!LINE_COMMENT[lang] || blockCache.size > 400) return false;
    if (!blockCache.has(p)) blockCache.set(p, blockCommentLines(lang, (readNew(p) || "").split("\n")));
    return blockCache.get(p).has(line);
  };
  const acc = new Map(syms.map((s) => [s.name, { out: [], outLines: 0, outFiles: new Set(), inFiles: new Set(), inLines: 0, inAt: [], tests: new Set(), alsoDefined: [], comments: 0, docs: 0 }]));
  const repoTests = new Set();
  for (const rec of raw.split("\n")) {
    if (!rec) continue;
    const [rp, ln, text = ""] = rec.split("\0");
    const p = rp.startsWith(prefix) ? rp.slice(prefix.length) : rp;
    const line = Number(ln);
    if (!p || isReviewOutput(p, outRel)) continue;
    if (generatedReason(p) || text.length > 400) continue;
    const lang = languageFor(p);
    const jsLike = lang === "javascript" || lang === "typescript";
    for (const s of syms) {
      if (!(jsLike && s.top ? bare : word).get(s.name).test(text)) continue;
      const a = acc.get(s.name);
      if (DOC_FILE.test(p)) { a.docs++; continue; }
      if (isCommentLine(lang, text) || inBlock(p, lang, line)) { a.comments++; continue; }
      const d = BLAST_LANGS.has(lang) ? defAt(lang, text) : null;
      if (d && d.name === s.name) {
        if (jsLike && s.top && d.indent > 0) continue; // a class member of the same name, not this symbol
        if (!(p === s.file && line === s.line && s.side === "new")) a.alsoDefined.push(`${p}:${line}`);
        continue;
      }
      if (isTestPath(p)) { a.tests.add(p); repoTests.add(p); continue; }
      if (shown.get(p)?.has(line)) {
        a.inFiles.add(p);
        if (++a.inLines <= 4) a.inAt.push({ path: p, line });
        continue;
      }
      a.outFiles.add(p);
      a.outLines++;
      if (a.out.length < BLAST_MAX_AT * 4) {
        const hide = isEnvFile(p) || CONFIG_FILE.test(p) || NO_SNIPPET.test(p) || mayHoldKey(text);
        a.out.push({ path: p, line, text: hide ? null : redact(text.trim(), p, `${p}:${line} (blast radius)`).slice(0, 160), imp: IMPORT_LINE.test(text) });
      }
    }
  }
  for (const s of syms) {
    const a = acc.get(s.name);
    const common = a.outFiles.size > BLAST_COMMON_FILES;
    // An import says little when the same file mentions the name again: list the use instead.
    const used = new Set(a.out.filter((x) => !x.imp).map((x) => x.path));
    const at = a.out.filter((x) => !(x.imp && used.has(x.path))).slice(0, BLAST_MAX_AT).map(({ imp, ...x }) => x);
    out.symbols.push({
      name: s.name,
      kind: s.kind,
      change: s.change,
      file: s.file,
      line: s.line,
      side: s.side,
      outside: { files: a.outFiles.size, lines: a.outLines, at: common ? [] : at },
      inChange: { files: a.inFiles.size, lines: a.inLines, at: a.inAt },
      tests: [...a.tests].sort().slice(0, 5),
      testFiles: a.tests.size,
      alsoDefined: a.alsoDefined.slice(0, 3),
      common,
      comments: a.comments,
      docs: a.docs,
    });
  }
  const order = { removed: 0, signature: 1, body: 2, added: 3 };
  out.symbols.sort((x, y) => order[x.change] - order[y.change] || y.outside.files - x.outside.files || x.name.localeCompare(y.name));
  out.tests.mentioning = [...repoTests].sort().slice(0, 8);
  out.tests.total = repoTests.size;
  // Only worth saying when the repo's tests mention some of the change: otherwise there are no tests to speak of.
  if (repoTests.size)
    out.tests.unmentioned = out.symbols.filter((s) => s.kind === "function" && s.change !== "removed" && !s.testFiles).map((s) => s.name).slice(0, 8);
  out.cmd = `git grep -n -w -F -e <name> ${worktree ? "" : headSha.slice(0, 10)}`.trim();
  return out;
}

function linguistGenerated(root, paths) {
  if (!paths.length) return new Set();
  const r = spawnSync("git", ["check-attr", "-z", "linguist-generated", "linguist-vendored", "--stdin"], {
    cwd: root,
    input: paths.join("\0"),
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  const out = new Set();
  if (r.error || r.status !== 0) {
    process.stderr.write(`  warn   could not read .gitattributes (linguist-generated): ${r.error ? r.error.message : r.stderr.trim()}\n`);
    return out;
  }
  // -z output: path NUL attribute NUL value NUL …
  const parts = r.stdout.split("\0");
  for (let i = 0; i + 2 < parts.length; i += 3) {
    if (parts[i + 2] === "set" || parts[i + 2] === "true") out.add(parts[i]);
  }
  return out;
}

const LANG_BY_EXT = {
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "typescript",
  py: "python", rb: "ruby", go: "go", rs: "rust", java: "java", kt: "kotlin", kts: "kotlin",
  swift: "swift", m: "objectivec", mm: "objectivec", c: "c", h: "c", cc: "cpp", cpp: "cpp",
  hpp: "cpp", cxx: "cpp", cs: "csharp", php: "php", scala: "scala", dart: "dart", ex: "elixir",
  exs: "elixir", erl: "erlang", hs: "haskell", clj: "clojure", ml: "ocaml", lua: "lua",
  pl: "perl", r: "r", jl: "julia", groovy: "groovy", gradle: "groovy", nix: "nix",
  sh: "bash", bash: "bash", zsh: "bash", fish: "bash", ps1: "powershell",
  sql: "sql", graphql: "graphql", gql: "graphql", proto: "protobuf",
  json: "json", jsonc: "json", json5: "json", yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini",
  xml: "xml", html: "xml", htm: "xml", svg: "xml", vue: "xml", svelte: "xml", astro: "xml",
  css: "css", scss: "scss", less: "less", md: "markdown", mdx: "markdown",
  dockerfile: "dockerfile", mk: "makefile", conf: "nginx", diff: "diff", patch: "diff",
};

function languageFor(p) {
  const base = path.basename(p).toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  if (base === "makefile" || base === "gnumakefile") return "makefile";
  if (base.startsWith(".env")) return "bash";
  const ext = base.includes(".") ? base.split(".").pop() : "";
  return LANG_BY_EXT[ext] || null;
}

// ───────────────────────────────────────────────────────────── secret redaction

// Each with the name the redaction report gives it.
const SECRET_PATTERNS = [
  [/AKIA[0-9A-Z]{16}/g, "AWS key"],
  [/\bnpm_[A-Za-z0-9]{30,}/g, "npm token"],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, "GitLab token"],
  // A whole key written on one line (JSON/env strings with escaped newlines).
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:\\[rn]|[A-Za-z0-9+/=:\s-])+?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g, "private key"],
  [/\b(?:sk|pk|rk)_(?:live|test)_[0-9A-Za-z]{16,}/g, "Stripe key"],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g, "API key"],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/g, "GitHub token"],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}/g, "GitHub token"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "Slack token"],
  [/\bAIza[0-9A-Za-z_-]{35}/g, "Google API key"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "JWT"],
  [/https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]+/g, "Slack webhook"],
];
// A key name that ends in a secret-ish word: password, DB_PASSWORD, apiKey, aws_secret_access_key,
// _authToken… but not tokenizer, authorField, or passwordPolicy.
const SECRET_KEY = String.raw`(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|credentials?|auth[_-]?token)(?:[_-]?(?:value|key|id))?(?![A-Za-z0-9])`;
// Quoted values in any file: password: "…", "apiKey": "…".
const ASSIGNED_SECRET = new RegExp(String.raw`(${SECRET_KEY}["']?\s*[:=]\s*["'])([^"'\s]{8,})(["'])`, "gi");
// Unquoted values in config-style files (YAML, INI, .properties, .npmrc, credentials).
const CONFIG_SECRET = new RegExp(String.raw`^(\s*[\w.\/:@-]*?${SECRET_KEY}\s*[:=]\s*)(?![\s"'$<{%!&*\[|>])([^\r\n]*?)(\s+[#;][^\r\n]*)?(\r?)$`, "i");
const CONFIG_FILE = /(\.(ya?ml|ini|cfg|conf|properties|toml|tfvars|hcl|npmrc|pypirc|netrc)$|(^|\/)(\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials|config)$)/i;
const NOT_A_SECRET = /^(true|false|null|none|nil|yes|no|on|off|~|\d+)$/i;
const REDACTED = "‹redacted›";

// Private keys span lines, so they're found from a file's full text, never from a hunk alone.
const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const BASE64_LINE = /^\s*[A-Za-z0-9+/]{16,}={0,2}\s*$/;
const ARMOR_LINE = /^\s*((Proc-Type|DEK-Info|Version|Comment|Hash|Charset): .*|=[A-Za-z0-9+/]{4}|)\s*$/i;

// 1-based numbers of the lines holding key material: the base64 body after a BEGIN marker.
// A line that merely mentions the marker (code, docs) is followed by non-base64 and yields nothing.
function keyLines(lines) {
  const out = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (!KEY_BEGIN.test(lines[i]) || KEY_END.test(lines[i])) continue;
    let j = i + 1;
    while (j < lines.length && !KEY_END.test(lines[j]) && (BASE64_LINE.test(lines[j]) || ARMOR_LINE.test(lines[j]))) out.add(++j);
    i = j - 1;
  }
  return out;
}

// Could this hunk touch a private key? (Cheap check before reading whole files.)
const mayHoldKey = (s) => KEY_BEGIN.test(s) || KEY_END.test(s) || (s.length >= 40 && BASE64_LINE.test(s));

function isEnvFile(p) {
  const b = path.basename(p).toLowerCase();
  return b.startsWith(".env") && !/(example|sample|template|dist|defaults)/.test(b);
}

// The secret-ish key name in `password: "`, `DB_PASSWORD=`, `"apiKey": "` (the last word-ish run before the separator).
const keyName = (s) => (/([\w.-]+)["']?\s*[:=]\s*["']?$/.exec(s.trimEnd()) || [, "secret"])[1];

// Line redactor. Stateless: the same line always redacts the same way, wherever it appears.
// `where` names the spot (a `path:line`, "PR description") and each match adds what it looked like
// ("token value", "private key"), so the report says where to look and what was blanked.
const REDACT_MAX_PLACES = 50;
function makeRedactor() {
  let count = 0;
  const places = new Set();
  const note = (where, kind) => {
    count++;
    // "a.yml:2 (old)" + "password value" → "a.yml:2 (old, password value)"
    if (where) places.add(!kind ? where : where.endsWith(")") ? `${where.slice(0, -1)}, ${kind})` : `${where} (${kind})`);
  };
  const fn = (s, file, where = file) => {
    if (typeof s !== "string" || !s) return s;
    let out = s;
    if (file && isEnvFile(file)) {
      out = out.replace(/^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*)([^\r\n]+?)(\r?)$/, (m, k, v, cr) => {
        note(where, ".env value");
        return k + REDACTED + cr;
      });
    } else if (file && CONFIG_FILE.test(file)) {
      out = out.replace(CONFIG_SECRET, (m, k, v, comment = "", cr) => {
        if (v.length < 6 || NOT_A_SECRET.test(v) || v === REDACTED) return m;
        note(where, `${keyName(k)} value`);
        return k + REDACTED + comment + cr;
      });
    }
    for (const [re, kind] of SECRET_PATTERNS) {
      out = out.replace(re, () => {
        note(where, kind);
        return REDACTED;
      });
    }
    out = out.replace(ASSIGNED_SECRET, (m, pre, val, post) => {
      if (val === REDACTED || /^(\$\{|process\.env|os\.environ|env\(|<|\{\{)/.test(val)) return m;
      note(where, `${keyName(pre)} value`);
      return pre + REDACTED + post;
    });
    return out;
  };
  fn.count = () => count;
  fn.places = () => [...places];
  fn.placeCount = () => places.size;
  fn.bump = note;
  return fn;
}

// Redact a file's lines given its full text (for key blocks) plus the line redactor.
function redactText(text, file, redact) {
  const lines = text.split("\n");
  const keys = keyLines(lines);
  return lines.map((l, i) => (keys.has(i + 1) ? (redact.bump(`${file}:${i + 1}`, "private key"), REDACTED) : redact(l, file, `${file}:${i + 1}`))).join("\n");
}

// Read a file as of a commit, or from the working tree. Symlinks yield their target path
// (what git stores), never the target's contents, and nothing outside the repo is read.
function readFileAt(root, { sha, worktree }, p, maxBytes = MAX_EMBED_FILE_BYTES) {
  if (!p || path.isAbsolute(p) || p.split(/[\\/]/).includes("..")) return null;
  if (worktree) {
    const abs = path.join(root, p);
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) return fs.readlinkSync(abs);
      if (!st.isFile() || st.size > maxBytes) return null;
      const real = fs.realpathSync(abs);
      if (!real.startsWith(fs.realpathSync(root) + path.sep)) return null;
      return fs.readFileSync(abs, "utf8");
    } catch {
      return null;
    }
  }
  const size = git(["cat-file", "-s", `${sha}:${p}`], { cwd: root, allowFail: true });
  if (!size || Number(size) > maxBytes) return null;
  return git(["show", `${sha}:${p}`], { cwd: root, allowFail: true });
}

// Redact a parsed file's hunks in place. Key blocks are located in the full old and new text,
// so a hunk that starts mid-key (or a key line used as git's hunk header) is still covered.
function redactHunks(f, redact, readOld, readNew) {
  const all = f.hunks.flatMap((h) => [h.header, ...h.lines.map((l) => l.s)]);
  let oldKeys = new Set();
  let newKeys = new Set();
  let blind = false; // couldn't read a side we needed: redact anything that looks like key material
  if (all.some(mayHoldKey)) {
    const oldText = f.status === "added" ? null : readOld(f.oldPath || f.path);
    const newText = f.status === "deleted" ? null : readNew(f.path);
    if (oldText) oldKeys = keyLines(oldText.split("\n"));
    if (newText) newKeys = keyLines(newText.split("\n"));
    blind = (f.status !== "added" && oldText == null) || (f.status !== "deleted" && newText == null);
  }
  const anyKeys = blind || oldKeys.size + newKeys.size > 0;
  const looksLikeKey = (s) => s.length >= 40 && BASE64_LINE.test(s);
  for (const h of f.hunks) {
    const at = `${f.path}:${h.newStart} (hunk header)`;
    h.header = anyKeys && looksLikeKey(h.header) ? (redact.bump(at, "private key"), REDACTED) : redact(h.header, f.path, at);
    for (const l of h.lines) {
      const where = l.t === "-" ? `${f.oldPath || f.path}:${l.o} (old)` : `${f.path}:${l.n}`;
      const isKey = (l.t !== "+" && oldKeys.has(l.o)) || (l.t !== "-" && newKeys.has(l.n)) || (blind && looksLikeKey(l.s));
      l.s = isKey ? (redact.bump(where, "private key"), REDACTED) : redact(l.s, f.path, where);
    }
  }
}

// ───────────────────────────────────────────────────────────── collect

function repoRoot(cwd) {
  const r = git(["rev-parse", "--show-toplevel"], { cwd, allowFail: true });
  if (!r) die("not inside a git repository");
  return r.trim();
}

function revParse(root, ref) {
  const r = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: root, allowFail: true });
  return r ? r.trim() : null;
}

// The empty tree: the "before" of a repository's first commit.
function emptyTree(root) {
  return git(["hash-object", "-t", "tree", "--stdin"], { cwd: root, input: "" }).trim();
}

// A folder name per ref that never collides: lossy slugs get a short hash of the real name.
function refSlug(ref) {
  const s = slugify(ref);
  return s === ref ? s : `${s.slice(0, 50)}-${sha256(ref).slice(0, 6)}`;
}

function defaultBaseRef(root) {
  const sym = git(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], { cwd: root, allowFail: true });
  if (sym) return sym.trim().replace("refs/remotes/", "");
  for (const c of ["origin/main", "origin/master", "main", "master", "origin/develop", "develop"]) {
    if (revParse(root, c)) return c;
  }
  return null;
}

function excludeFromGit(root, rel) {
  const common = git(["rev-parse", "--git-common-dir"], { cwd: root, allowFail: true });
  if (!common) return;
  const dir = path.resolve(root, common.trim(), "info");
  const file = path.join(dir, "exclude");
  try {
    fs.mkdirSync(dir, { recursive: true });
    const cur = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const entry = `/${rel.replace(/^\/+/, "")}/`;
    if (!cur.split("\n").includes(entry)) {
      fs.appendFileSync(file, `${cur && !cur.endsWith("\n") ? "\n" : ""}# human-review output\n${entry}\n`);
    }
  } catch {
    /* best effort */
  }
}

// Pin prefixes and disable textconv so output is independent of the user's git config
// (diff.noprefix, diff.mnemonicPrefix, textconv drivers).
const DIFF_FLAGS = ["-M", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];

function computePatch(root, { baseSha, headSha, worktree, context, outRel }) {
  const diffArgs = ["diff", ...DIFF_FLAGS, `-U${context}`, baseSha];
  if (!worktree) diffArgs.push(headSha);
  let patch = git(diffArgs, { cwd: root });
  let untracked = [];
  if (worktree) {
    untracked = git(["ls-files", "-z", "--others", "--exclude-standard"], { cwd: root })
      .split("\0")
      .filter((p) => p && !p.endsWith("/") && !p.startsWith(".human-review/") && !(outRel && p.startsWith(outRel + "/")));
    for (const p of untracked) {
      const d = git(["diff", ...DIFF_FLAGS, "--no-index", `-U${context}`, "--", "/dev/null", p], { cwd: root, okCodes: [0, 1], allowFail: true });
      if (d) patch += (patch.endsWith("\n") || !patch ? "" : "\n") + d;
    }
  }
  return { patch, untracked };
}

// "owner/repo" from a hosted remote (https://host/owner/repo.git, git@host:owner/repo). A local
// path or file:// remote (a clone of a clone) names some other folder, so it yields nothing.
function hostedRepoName(remote) {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?[^/]+\/|(?:[^@/:\s]+@)?[^@:/\\\s]{2,}:(?![/\\]))(?:.*\/)?([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(remote);
  return m && !/^file:/i.test(remote) ? m[1] : null;
}

// What to call the repo: "owner/repo" from a hosted origin; for a clone of a local repo, that
// repo's folder ("ky", not the "ky-after" checkout); else the main checkout's folder, so a linked
// worktree's folder name doesn't stand in for the project.
function repoLabel(root, remote) {
  const hosted = hostedRepoName(remote);
  if (hosted) return hosted;
  const local = path.basename(remote.replace(/^file:\/\//i, "").replace(/[\\/]+$/, "")).replace(/\.git$/, "");
  if (local) return local;
  const common = (git(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, allowFail: true }) || "").trim();
  return common && path.basename(common) === ".git" ? path.basename(path.dirname(common)) : path.basename(root);
}

// "3 secret-looking value(s) redacted at a.ts:4, b.yml:9" — with the spots, so the agent can
// check that no real code line was blanked.
function redactionReport(n, places = [], totalPlaces = places.length, from = "") {
  const shown = places.slice(0, 8);
  const more = totalPlaces > shown.length ? `, and ${totalPlaces - shown.length} more place(s)` : "";
  return `  ${n} secret-looking value(s) redacted${from}${shown.length ? ` at ${shown.join(", ")}${more}` : ""}`;
}

function collect(opts) {
  const root = repoRoot(process.cwd());
  const context = Number(opts.context ?? 3);
  let baseRef, baseSha, headRef, headSha;
  let worktree = false;
  let pr = null;
  let slug = opts.slug;

  if (opts.pr) {
    const num = String(opts.pr).replace(/^#/, "");
    const view = sh("gh", ["pr", "view", num, "--json", "number,title,body,url,baseRefName,headRefName,author"], { cwd: root });
    if (!view) die(`could not read PR ${num} with the GitHub CLI (is \`gh\` installed and authenticated?)`);
    const info = JSON.parse(view);
    pr = { number: info.number, title: info.title, url: info.url, author: info.author?.login, body: (info.body || "").slice(0, 4000) };
    git(["fetch", "--quiet", "origin", `pull/${info.number}/head`, info.baseRefName], { cwd: root });
    headSha = git(["rev-parse", "FETCH_HEAD"], { cwd: root }).trim();
    const fetched = git(["rev-parse", `origin/${info.baseRefName}`], { cwd: root, allowFail: true });
    const baseTip = fetched ? fetched.trim() : revParse(root, info.baseRefName);
    if (!baseTip) die(`base branch ${info.baseRefName} not found`);
    headRef = info.headRefName;
    baseRef = `origin/${info.baseRefName}`;
    baseSha = git(["merge-base", baseTip, headSha], { cwd: root }).trim();
    slug ||= `pr-${info.number}`;
  } else {
    const explicitHead = typeof opts.head === "string";
    headRef = explicitHead ? opts.head : (git(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root, allowFail: true }) || "HEAD").trim();
    headSha = revParse(root, explicitHead ? opts.head : "HEAD");
    if (!headSha) die(`cannot resolve head ${headRef}`);

    baseRef = typeof opts.base === "string" ? opts.base : defaultBaseRef(root);
    if (baseRef) {
      const tip = revParse(root, baseRef);
      if (!tip) die(`cannot resolve base ${baseRef}${/[~^]\d*$/.test(baseRef) && !revParse(root, `${headSha}~1`) ? " — HEAD is the repository's first commit; run collect without --base to review it" : ""}`);
      baseSha = typeof opts.base === "string" && opts["no-merge-base"] ? tip : git(["merge-base", tip, headSha], { cwd: root }).trim();
    } else {
      baseRef = "HEAD";
      baseSha = headSha;
    }

    const dirty = git(["status", "--porcelain", "--untracked-files=normal"], { cwd: root }).trim().length > 0;
    if (!explicitHead && opts.uncommitted !== "false" && !opts["no-uncommitted"] && dirty) worktree = true;
    if (opts.uncommitted === true) worktree = true;
    if (baseSha === headSha && !worktree && opts.base === undefined) {
      // On the default branch with nothing ahead: fall back to the last commit.
      // The first commit has no parent: compare it with the empty tree.
      const parent = revParse(root, `${headSha}~1`);
      baseSha = parent || emptyTree(root);
      baseRef = parent ? `${headRef}~1` : "(empty tree)";
    }
    const shaLike = headRef === "HEAD" || (/^[0-9a-f]{7,40}$/i.test(headRef) && headSha.startsWith(headRef.toLowerCase()));
    slug ||= refSlug(shaLike ? headSha.slice(0, 12) : headRef) + (worktree && baseSha === headSha ? "-uncommitted" : "");
  }

  const outRel = opts.out ? path.relative(root, path.resolve(opts.out)) : ".human-review";
  const patchSpec = { baseSha, headSha, worktree, context, outRel };
  const { patch, untracked } = computePatch(root, patchSpec);
  const fingerprint = sha256(patch);

  const files = parseUnifiedDiff(patch);
  const generated = linguistGenerated(root, [...new Set(files.flatMap((f) => [f.path, f.oldPath].filter(Boolean)))]);
  const reasonFor = (p) => generatedReason(p) || (generated.has(p) ? "marked linguist-generated in .gitattributes" : null);
  for (const f of files) {
    // A rename counts as generated only if it was generated before, too: moving real source into
    // build output (or out of it) is a change worth reading.
    const why = reasonFor(f.path) && (!f.oldPath || f.oldPath === f.path || reasonFor(f.oldPath)) ? reasonFor(f.path) : null;
    if (why) {
      f.generated = true;
      f.generatedBy = why;
    }
  }
  analyzeMechanical(files); // on the raw text, before redaction can make lines look alike
  markSecurityCues(files);
  const fileAt = new Map(files.map((f) => [f.path, f]));
  for (const [t, src] of pairTests(files.map((f) => f.path))) fileAt.get(t).testFor = src;
  const redact = makeRedactor();
  const baseIsTree = !revParse(root, baseSha);
  for (const f of files) {
    f.language = languageFor(f.path);
    redactHunks(
      f,
      redact,
      (p) => (baseIsTree ? null : readFileAt(root, { sha: baseSha }, p, Infinity)),
      (p) => readFileAt(root, { sha: headSha, worktree }, p, Infinity),
    );
  }
  if (pr) {
    pr.title = redact(pr.title, null, "PR title");
    pr.body = redact(pr.body, null, "PR description");
  }

  const range = worktree ? `${baseSha}..(working tree)` : `${baseSha}..${headSha}`;
  const logRange = baseSha === headSha ? null : baseIsTree ? headSha : `${baseSha}..${headSha}`;
  // --no-show-signature: log.showSignature would print verification lines into this output.
  const commits = logRange
    ? git(["log", "--no-show-signature", "--format=%h%x1f%an%x1f%aI%x1f%s", logRange], { cwd: root })
        .split("\n")
        .map((l) => l.split("\x1f"))
        .filter((parts) => parts.length === 4)
        .map(([sha, author, date, subject]) => ({ sha, author, date, subject: redact(subject, null, `commit ${sha}`) }))
    : [];

  const blast = blastRadius(root, files, {
    headSha,
    worktree,
    untracked,
    outRel,
    readOld: (p) => (baseIsTree ? null : readFileAt(root, { sha: baseSha }, p)),
    readNew: (p) => readFileAt(root, { sha: headSha, worktree }, p),
    redact,
  });
  const cochange = coChanges(root, files, worktree ? "HEAD" : headSha, outRel);
  if (cochange) blast.cochange = cochange;
  else blast.notes.push("Blast radius left out often changed together: searching git history failed or timed out.");
  const signals = historySignals(root, files, { baseSha: baseIsTree ? null : baseSha, logRange, worktree, redact });

  const remote = (git(["remote", "get-url", "origin"], { cwd: root, allowFail: true }) || "").trim();
  const repoName = repoLabel(root, remote);

  const outDir = path.resolve(opts.out || path.join(root, ".human-review", slug));
  // Never overwrite another change's review (and silently inherit its recap.json).
  const prior = path.join(outDir, "diff.json");
  if (fs.existsSync(prior)) {
    let was = null;
    try {
      was = JSON.parse(fs.readFileSync(prior, "utf8"));
    } catch {
      /* unreadable — treat as ours */
    }
    if (was && (was.head?.ref !== headRef || (was.pr?.number ?? null) !== (pr?.number ?? null)))
      die(`${outDir} holds a review of ${was.pr ? `PR #${was.pr.number}` : was.head?.ref}, not ${pr ? `PR #${pr.number}` : headRef}. ${opts.out ? "Pass a different --out <dir>." : "Pass --slug <name> or --out <dir> to keep them apart."}`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  if (!opts.out) excludeFromGit(root, ".human-review");

  const diff = {
    tool: { name: "human-review", version: VERSION },
    collectedAt: new Date().toISOString(),
    root,
    repo: repoName,
    remote: hostedRepoName(remote) ? remote.replace(/\/\/[^@/]+@/, "//") : "", // a local path says nothing a reader needs
    base: { ref: baseRef, sha: baseSha },
    head: { ref: headRef, sha: headSha, worktree },
    pr,
    range,
    context,
    patchSpec,
    untracked,
    fingerprint,
    redactions: redact.count(),
    redactedAt: redact.places().slice(0, REDACT_MAX_PLACES),
    redactedPlaces: redact.placeCount(),
    signals,
    blast,
    commits,
    files,
  };
  fs.writeFileSync(path.join(outDir, "diff.json"), JSON.stringify(diff));
  fs.writeFileSync(path.join(outDir, "review.txt"), renderReviewText(diff));

  const recapPath = path.join(outDir, "recap.json");
  let wroteSkeleton = false;
  if (!fs.existsSync(recapPath)) {
    fs.writeFileSync(recapPath, JSON.stringify(skeleton(diff), null, 2) + "\n");
    wroteSkeleton = true;
  }

  // Report
  const adds = files.reduce((a, f) => a + f.additions, 0);
  const dels = files.reduce((a, f) => a + f.deletions, 0);
  const out = [];
  out.push(`human-review: collected ${files.length} file${files.length === 1 ? "" : "s"} (+${adds} −${dels}) from ${repoName}`);
  out.push(`  base  ${baseRef} @ ${baseSha.slice(0, 10)}`);
  out.push(`  head  ${headRef} @ ${headSha.slice(0, 10)}${worktree ? " + uncommitted changes" : ""}${pr ? `  (PR #${pr.number})` : ""}`);
  out.push(`  ${commits.length} commit${commits.length === 1 ? "" : "s"}${untracked.length ? `, ${untracked.length} untracked file(s) included` : ""}`);
  if (diff.redactions) out.push(redactionReport(diff.redactions, diff.redactedAt, diff.redactedPlaces));
  out.push("");
  const w = Math.min(70, Math.max(...files.map((f) => f.path.length), 10));
  for (const f of files) {
    const flag = f.generated ? " generated" : f.mechanical ? " mechanical" : f.binary ? " binary" : "";
    out.push(`  ${f.status.padEnd(8)} ${f.path.padEnd(w)}  +${String(f.additions).padEnd(5)} −${String(f.deletions).padEnd(5)}${flag}`);
  }
  out.push("");
  out.push(`  dir       ${outDir}`);
  out.push(`  read      ${path.join(outDir, "review.txt")}   (line-numbered diff — annotate with these numbers)`);
  out.push(`  write     ${recapPath}${wroteSkeleton ? "   (skeleton created)" : "   (exists — left untouched)"}`);
  out.push(`  then run  ${RUNTIME} ${path.join(SKILL_DIR, "scripts", "human-review.mjs")} build "${outDir}"   (add --open if the user is at this machine)`);
  if (files.length === 0) out.push("\n  No changes found. Pass --base <ref>, --head <ref>, or --pr <number>.");
  process.stdout.write(out.join("\n") + "\n");
}

function renderReviewText(diff) {
  const out = [];
  out.push(`# human-review diff view — ${diff.repo}`);
  out.push(`# base ${diff.base.ref} @ ${diff.base.sha.slice(0, 10)}   head ${diff.head.ref} @ ${diff.head.sha.slice(0, 10)}${diff.head.worktree ? " + uncommitted" : ""}`);
  out.push("# Columns: OLD line │ NEW line │ marker + code.  Annotate with the NEW number;");
  out.push('# for a removed line use the OLD number with "side": "old".');
  if (diff.commits.length) {
    out.push("#");
    out.push("# Commits:");
    for (const c of diff.commits) out.push(`#   ${c.sha} ${c.subject}  (${c.author})`);
  }
  const sig = diff.signals || { items: [], notes: [] };
  if (sig.items.length || sig.notes.length) {
    out.push("#");
    out.push("# Signals computed from git and file paths (never from the PR text). The page shows them too;");
    out.push("# use them to calibrate risk.level and the reading order, don't restate them:");
    for (const i of sig.items) {
      out.push(`#   [${i.tag}] ${i.text.replace(/`/g, "")}${i.files ? `  (${i.files.join(", ")})` : ""}`);
      if (i.cmd) out.push(`#       reproduce: ${i.cmd}`);
    }
    for (const n of sig.notes) out.push(`#   (${n})`);
  }
  const br = diff.blast || { symbols: [] };
  if (br.symbols.length) {
    out.push("#");
    out.push("# Blast radius: where changed names appear at head, outside the diff's lines (git grep -w;");
    out.push("# mentions, not proven calls). Open the ones that matter; show a caller with a `code` block only when the");
    out.push("# reviewer needs to see it. Don't restate this list:");
    const quiet = br.symbols.filter((s) => !blastRow(s));
    if (quiet.length) out.push(`#   mentioned only in the diff: ${quiet.map((s) => `${s.name} (${BLAST_CHANGE[s.change]})`).join(", ")}`);
    if ((br.tests?.unmentioned || []).length) out.push(`#   changed functions no test file names: ${br.tests.unmentioned.join(", ")}`);
    for (const s of br.symbols.filter(blastRow)) {
      const where = s.outside.files
        ? `${s.outside.lines} line(s) in ${s.outside.files} file(s) outside the diff${s.common ? " (common name)" : `: ${s.outside.at.map((x) => `${x.path}:${x.line}`).join(", ")}${s.outside.lines > s.outside.at.length ? ", …" : ""}`}`
        : "no code mentions outside the diff";
      const extra = [s.comments ? `${s.comments} comment line(s)` : "", s.docs ? `${s.docs} doc line(s)` : ""].filter(Boolean).join(", ");
      out.push(`#   ${BLAST_CHANGE[s.change]} ${s.kind} ${s.name} (${s.file}:${s.line}${s.side === "old" ? " old" : ""}): ${where}; named in ${s.testFiles} test file(s)${extra ? `; also ${extra}` : ""}${s.alsoDefined.length ? `; also defined at ${s.alsoDefined.join(", ")}` : ""}`);
    }
  }
  if (br.cochange?.partners.length) {
    out.push("#", "# Often changed together (git history, not a dependency):");
    for (const partner of br.cochange.partners) {
      out.push(`#   ${partner.path}: with ${partner.with.map(({ file, together, of }) => `${file} in ${together} of ${of} commits`).join(", ")}`);
    }
  }
  for (const note of [...(br.notes || []), ...(br.cochange?.notes || [])]) out.push(`#   (${note})`);
  out.push("");
  for (const f of diff.files) {
    const label = f.status === "renamed" ? `${f.oldPath} → ${f.path}` : f.path;
    out.push(`${"═".repeat(100)}`);
    out.push(`FILE ${label}   [${f.status} +${f.additions} −${f.deletions}]${f.language ? `  ${f.language}` : ""}`);
    if (f.binary) {
      out.push("  (binary file)");
      continue;
    }
    const changed = f.additions + f.deletions;
    if (f.generated) {
      out.push(`  (generated: ${f.generatedBy} — hunks omitted here; they are still in diff.json)`);
      continue;
    }
    if (f.mechanical) {
      out.push(`  (mechanical: ${f.mechanical.proof.replace(/\`/g, "")} — hunks omitted here)`);
      continue;
    }
    if (changed > 4000) {
      out.push(`  (very large: ${changed} changed lines — only the first 400 diff lines are shown here)`);
    }
    let shown = 0;
    f.hunks.forEach((h, i) => {
      if (changed > 4000 && shown > 400) return;
      const span = (start, count) => (count === 0 ? "none" : `${start}–${start + count - 1}`);
      const oldRange = `old lines ${span(h.oldStart, h.oldLines)}`;
      const newRange = `new lines ${span(h.newStart, h.newLines)}`;
      const ranges = f.status === "added" ? newRange : f.status === "deleted" ? oldRange : `${newRange} · ${oldRange}`;
      out.push(`@@ hunk ${i + 1} · ${ranges}${h.header ? ` · ${h.header}` : ""}`);
      for (const l of h.lines) {
        const o = l.o !== undefined ? String(l.o).padStart(5) : "     ";
        const n = l.n !== undefined ? String(l.n).padStart(5) : "     ";
        out.push(`${o} ${n} │${l.t}${l.s}${l.mv && l.mv[1] !== f.path ? `   ⟵ moved ${l.t === "+" ? "from" : "to"} ${l.mv[1]}:${l.mv[2]}` : ""}`);
        if (h.sec && (h.sec.side === "old" ? l.t === "-" && l.o === h.sec.line : l.t === "+" && l.n === h.sec.line))
          out.push(`      ⚑ check this for security (${h.sec.side === "old" ? "old " : ""}line ${h.sec.line}): ${h.sec.text.replace(/`/g, "")}`);
        shown++;
      }
    });
  }
  return out.join("\n") + "\n";
}

function skeleton(diff) {
  const files = {};
  for (const f of diff.files) {
    if (f.generated || f.mechanical) continue; // tiered automatically, with proof
    files[f.path] = { review: "skim", note: "" };
  }
  return {
    title: diff.pr?.title || "",
    brief: "",
    background: "",
    terms: [],
    risk: { level: "", why: "" },
    ask: [],
    summary: [],
    focus: [],
    sections: [],
    keyChanges: [],
    questions: [],
    checks: { verified: [], manual: [] },
    tests: { covers: [], doesNotCover: [] },
    notExamined: [],
    concerns: suggestConcerns(diff.files),
    files,
  };
}

// ───────────────────────────────────────────────────────────── validation

const BLOCK_TYPES = new Set([
  "markdown", "callout", "diff", "code", "compare", "tabs", "wireframe", "screenshot",
  "mermaid", "diagram", "dataModel", "api", "states",
]);
const CHANGE = new Set(["added", "removed", "modified", "renamed", "unchanged"]);
const ANNOTATION_KINDS = new Set(["note", "risk", "question", "decision", "praise"]);
const CALLOUT_KINDS = new Set(["note", "risk", "breaking", "decision", "question", "security", "perf"]);
const SURFACES = new Set(["browser", "desktop", "mobile", "popover", "panel", "bare"]);
const TEXT_KEYS = new Set(["md", "html", "css", "source", "brief", "background", "intro", "why", "summary", "note", "caption", "text"]);
// Ids the page itself uses; recap ids must not shadow them.
const RESERVED_IDS = new Set(["top", "main", "app", "overview", "background", "terms", "ask", "signals", "key-changes", "blast-radius", "checks", "wrap-up", "files", "hr-data", "hr-title", "hr-top-title"]);
const isReservedId = (id) => RESERVED_IDS.has(id) || /^(file-|t\d+-|v-|mmd\d)/.test(id);
const VALID_ID = /^[A-Za-z][\w-]*$/;
// Tags the renderer strips together with everything inside them.
const STRIPPED_TAGS = /<(script|style|link|meta|base|html|body|head|form|iframe|object|embed|frame|frameset|foreignobject|animate|set|animatetransform|animatemotion)\b/i;

// Long text fields may be written as an array of lines — join them.
// The top-level `summary` is a bullet list and API `example`s are JSON values, so neither is joined.
function normalizeText(node, depth = 0) {
  if (Array.isArray(node)) return node.map((x) => normalizeText(x, depth + 1));
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === "example") continue;
      if ((depth > 0 || k === "brief" || k === "background") && TEXT_KEYS.has(k) && Array.isArray(v) && v.every((x) => typeof x === "string")) node[k] = v.join("\n");
      else node[k] = normalizeText(v, depth + 1);
    }
  }
  return node;
}

// Every explicit block id in the recap, so generated ids never take one.
function explicitIds(node, out = new Set()) {
  if (Array.isArray(node)) node.forEach((x) => explicitIds(x, out));
  else if (node && typeof node === "object") {
    if (typeof node.type === "string" && typeof node.id === "string") out.add(node.id);
    for (const v of Object.values(node)) if (v && typeof v === "object") explicitIds(v, out);
  }
  return out;
}

const isStringList = (v) => Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim());

function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

function nearPaths(p, paths) {
  const want = String(p || "");
  const base = path.basename(want);
  return paths
    .map((k) => ({ k, score: Math.min(editDistance(want, k), editDistance(base, path.basename(k)) + (k.endsWith(want) ? 0 : 1)) }))
    .filter((x) => x.score <= Math.max(3, Math.floor(base.length / 3)))
    .sort((a, b) => a.score - b.score)
    .slice(0, 3)
    .map((x) => x.k);
}

function validate(recap, diff, recapDir) {
  const errors = [];
  const warnings = [];
  const err = (p, m) => errors.push(`${p}: ${m}`);
  const warn = (p, m) => warnings.push(`${p}: ${m}`);
  const byPath = new Map(diff.files.map((f) => [f.path, f]));
  const ids = new Set();
  const declared = explicitIds(recap);
  const referencedFiles = new Set();
  const codeFiles = new Set();
  const screenshots = new Set();
  const typesUsed = new Set();
  const codeBlocks = [];
  const lineRefs = [];

  // Generated ids come from the block's content, so inserting or reordering other blocks
  // doesn't move a reviewer's saved comments onto a different block.
  const autoId = (b) => {
    const base = `b-${sha256(JSON.stringify(b, (k, v) => (k === "id" ? undefined : v))).slice(0, 7)}`;
    let id = base;
    for (let n = 2; ids.has(id) || declared.has(id); n++) id = `${base}-${n}`;
    return id;
  };

  const visible = (f, blk) => {
    // Lines shown by a diff block, honoring its `lines` / `hunks` selection.
    const hunks = selectHunks(f, blk);
    const n = new Set();
    const o = new Set();
    for (const h of hunks) for (const l of h.lines) {
      if (l.n !== undefined) n.add(l.n);
      if (l.o !== undefined) o.add(l.o);
    }
    return { n, o, hunks };
  };

  const ranges = (set) => {
    const a = [...set].sort((x, y) => x - y);
    const out = [];
    for (const v of a) {
      const last = out[out.length - 1];
      if (last && v === last[1] + 1) last[1] = v;
      else out.push([v, v]);
    }
    return out.map(([s, e]) => (s === e ? `${s}` : `${s}-${e}`)).join(", ");
  };

  const checkAnnotations = (p, list, check) => {
    if (list === undefined) return;
    if (!Array.isArray(list)) return err(p, "annotations must be an array");
    list.forEach((a, i) => {
      const ap = `${p}[${i}]`;
      if (typeof a.text !== "string" || !a.text.trim()) err(ap, "annotation needs `text`");
      if (a.kind && !ANNOTATION_KINDS.has(a.kind)) err(ap, `unknown kind "${a.kind}" (use ${[...ANNOTATION_KINDS].join(", ")})`);
      if (!Number.isInteger(a.line)) return err(ap, "annotation needs an integer `line`");
      if (a.to !== undefined && (!Number.isInteger(a.to) || a.to < a.line)) err(ap, "`to` must be an integer ≥ line");
      check(a, ap);
    });
  };

  const block = (b, p) => {
    if (!b || typeof b !== "object") return err(p, "block must be an object");
    if (!BLOCK_TYPES.has(b.type)) return err(p, `unknown block type "${b.type}" (valid: ${[...BLOCK_TYPES].join(", ")})`);
    typesUsed.add(b.type);
    if (b.id !== undefined) {
      if (typeof b.id !== "string" || !VALID_ID.test(b.id)) err(p, `id "${b.id}" must start with a letter and use only letters, digits, - and _`);
      else if (isReservedId(b.id)) err(p, `id "${b.id}" is used by the page itself — pick another`);
      if (ids.has(b.id)) err(p, `duplicate id "${b.id}"`);
      ids.add(b.id);
    } else {
      b.id = autoId(b);
      ids.add(b.id);
    }
    switch (b.type) {
      case "markdown":
        if (typeof b.md !== "string") err(p, "markdown block needs `md`");
        break;
      case "callout":
        if (b.kind && !CALLOUT_KINDS.has(b.kind)) err(p, `unknown callout kind "${b.kind}" (use ${[...CALLOUT_KINDS].join(", ")})`);
        if (typeof b.md !== "string" && typeof b.title !== "string") err(p, "callout needs `title` or `md`");
        break;
      case "diff": {
        const f = byPath.get(b.file);
        if (!f) {
          const near = nearPaths(b.file, [...byPath.keys()]);
          return err(p, `file "${b.file}" is not in this diff${near.length ? ` (did you mean ${near.join(", ")}?)` : ""}`);
        }
        referencedFiles.add(f.path);
        if (b.mode && !["split", "unified"].includes(b.mode)) err(p, 'mode must be "split" or "unified"');
        if (!b.summary) warn(p, `diff of ${b.file} has no \`summary\` — say what the hunk does and why`);
        if (b.hunks !== undefined) {
          if (!Array.isArray(b.hunks) || b.hunks.some((i) => !Number.isInteger(i) || i < 1 || i > f.hunks.length))
            return err(`${p}.hunks`, `must be hunk numbers between 1 and ${f.hunks.length} (as numbered in review.txt)`);
          b.hunks = [...new Set(b.hunks)].sort((x, y) => x - y);
        }
        const vis = visible(f, b);
        if (b.lines && vis.hunks.length === 0)
          return err(`${p}.lines`, `no hunk of ${b.file} overlaps lines ${b.lines.join("-")} (hunks cover new lines ${f.hunks.map((h) => `${h.newStart}-${h.newStart + h.newLines - 1}`).join(", ")})`);
        if ((b.annotations || []).length > 6) warn(`${p}.annotations`, `${b.annotations.length} notes on ${b.file} — more than ~5 dilutes the ones that matter`);
        checkAnnotations(`${p}.annotations`, b.annotations, (a, ap) => {
          const set = a.side === "old" ? vis.o : vis.n;
          const sideName = a.side === "old" ? "old" : "new";
          if (!set.has(a.line)) {
            const other = a.side === "old" ? vis.n : vis.o;
            const hint = other.has(a.line) ? ` (that number exists on the ${a.side === "old" ? "new" : "old"} side — set "side" accordingly)` : "";
            err(ap, `line ${a.line} is not a visible ${sideName}-side line in ${b.file}; visible: ${ranges(set) || "none"}${hint}`);
          } else if (Number.isInteger(a.to) && a.to !== a.line && !set.has(a.to)) {
            err(ap, `"to": ${a.to} is not a visible ${sideName}-side line in ${b.file}; visible: ${ranges(set)}`);
          }
        });
        break;
      }
      case "code": {
        if (typeof b.file !== "string") return err(p, "code block needs `file`");
        if (path.isAbsolute(b.file) || b.file.split(/[\\/]/).includes("..")) return err(p, "`file` must be a path inside the repo, relative to its root");
        if (b.lines && (!Array.isArray(b.lines) || b.lines.length !== 2)) err(p, "`lines` must be [start, end]");
        codeFiles.add(b.file);
        codeBlocks.push({ b, p });
        b.language ||= languageFor(b.file);
        break;
      }
      case "compare": {
        const sides = b.before !== undefined || b.after !== undefined ? ["before", "after"] : null;
        if (!sides && !Array.isArray(b.columns)) return err(p, "compare needs `before` and `after` (or `columns`)");
        if (sides) {
          for (const s of sides) {
            if (b[s] === undefined) continue;
            const list = Array.isArray(b[s]) ? b[s] : [b[s]];
            list.forEach((c, i) => block(c, `${p}.${s}${Array.isArray(b[s]) ? `[${i}]` : ""}`));
          }
        } else {
          b.columns.forEach((c, i) => {
            if (!Array.isArray(c.blocks)) return err(`${p}.columns[${i}]`, "column needs `blocks`");
            c.blocks.forEach((x, j) => block(x, `${p}.columns[${i}].blocks[${j}]`));
          });
        }
        break;
      }
      case "tabs":
        if (!Array.isArray(b.tabs) || !b.tabs.length) return err(p, "tabs needs a non-empty `tabs` array");
        b.tabs.forEach((t, i) => {
          if (!t.label) err(`${p}.tabs[${i}]`, "tab needs `label`");
          const list = t.blocks || (t.block ? [t.block] : []);
          if (!list.length) err(`${p}.tabs[${i}]`, "tab needs `blocks`");
          list.forEach((x, j) => block(x, `${p}.tabs[${i}].blocks[${j}]`));
        });
        break;
      case "wireframe":
        if (typeof b.html !== "string") err(p, "wireframe needs `html`");
        if (b.surface && !SURFACES.has(b.surface)) err(p, `unknown surface "${b.surface}" (use ${[...SURFACES].join(", ")})`);
        if (typeof b.html === "string") {
          const tag = STRIPPED_TAGS.exec(b.html);
          if (tag) err(p, `wireframe html can't use <${tag[1].toLowerCase()}>: the page removes it and everything inside it (use a <div>)`);
          if (/(?:color|background|border)[^;"']*#[0-9a-f]{3,8}\b/i.test(b.html)) warn(p, "wireframe uses hex colors — use var(--wf-*) tokens so it works in light and dark");
          if (/font-family/i.test(b.html)) warn(p, "wireframe sets font-family — the renderer owns fonts");
        }
        break;
      case "screenshot": {
        if (typeof b.src !== "string") return err(p, "screenshot needs `src` (path relative to recap.json)");
        const abs = path.resolve(recapDir, b.src);
        if (!fs.existsSync(abs)) err(p, `screenshot not found: ${abs}`);
        else {
          const size = fs.statSync(abs).size;
          if (size > MAX_SCREENSHOT_BYTES) err(p, `screenshot is ${(size / 1e6).toFixed(1)} MB — keep under ${MAX_SCREENSHOT_BYTES / 1e6} MB (crop or use JPEG)`);
          screenshots.add(b.src);
        }
        break;
      }
      case "mermaid":
        if (typeof b.source !== "string") err(p, "mermaid needs `source`");
        break;
      case "diagram":
        if (typeof b.html !== "string") err(p, "diagram needs `html`");
        else if (STRIPPED_TAGS.test(b.html)) err(p, `diagram html can't use <${STRIPPED_TAGS.exec(b.html)[1].toLowerCase()}>: the page removes it and everything inside it (put CSS in \`css\`)`);
        break;
      case "dataModel":
        if (!Array.isArray(b.entities) || !b.entities.length) return err(p, "dataModel needs `entities`");
        b.entities.forEach((e, i) => {
          const ep = `${p}.entities[${i}]`;
          if (!e.name) err(ep, "entity needs `name`");
          if (e.change && !CHANGE.has(e.change)) err(ep, `unknown change "${e.change}"`);
          (e.fields || []).forEach((fl, j) => {
            if (!fl.name) err(`${ep}.fields[${j}]`, "field needs `name`");
            if (fl.change && !CHANGE.has(fl.change)) err(`${ep}.fields[${j}]`, `unknown change "${fl.change}"`);
          });
        });
        break;
      case "api":
        if (!Array.isArray(b.endpoints) || !b.endpoints.length) return err(p, "api needs `endpoints`");
        b.endpoints.forEach((e, i) => {
          const ep = `${p}.endpoints[${i}]`;
          if (!e.method || !e.path) err(ep, "endpoint needs `method` and `path`");
          if (e.change && !CHANGE.has(e.change)) err(ep, `unknown change "${e.change}"`);
          const ex = [e.request?.example, ...(e.responses || []).map((r) => r.example)].filter((x) => x !== undefined);
          for (const x of ex) {
            if (typeof x === "string") {
              try {
                JSON.parse(x);
              } catch {
                warn(ep, "an example is a string that is not valid JSON — it will render as plain text");
              }
            }
          }
        });
        break;
      case "states":
        if (!Array.isArray(b.columns) || !Array.isArray(b.rows)) return err(p, "states needs `columns` and `rows`");
        b.rows.forEach((r, i) => {
          if (!r || typeof r.label !== "string") err(`${p}.rows[${i}]`, "row needs `label`");
          else if ((r.cells || []).length !== b.columns.length) warn(`${p}.rows[${i}]`, `${(r.cells || []).length} cells for ${b.columns.length} columns`);
        });
        break;
    }
  };

  // Top level
  const known = new Set(["title", "brief", "background", "terms", "risk", "ask", "summary", "focus", "sections", "keyChanges", "questions", "checks", "tests", "notExamined", "concerns", "files", "$schema"]);
  for (const k of Object.keys(recap)) if (!known.has(k)) warn(k, "unknown top-level key (ignored)");
  if (!recap.title || !String(recap.title).trim()) err("title", "required");
  else if (recap.title.length > 70) warn("title", `${recap.title.length} chars — keep it to 70 or fewer`);
  if (!recap.brief) warn("brief", "add 1–3 sentences: what changed and why");
  if (recap.background !== undefined && typeof recap.background !== "string") err("background", "must be a string (or an array of lines)");
  else if (!(recap.background || "").trim() && diff.files.length > 2) warn("background", "empty — add 2–4 plain sentences on what this part of the system does today, for a reviewer who hasn't worked in it");
  if (recap.terms !== undefined) {
    if (!Array.isArray(recap.terms)) err("terms", 'must be an array of { "term": "…", "means": "…" }');
    else {
      const seen = new Set();
      recap.terms.forEach((t, i) => {
        if (!t || typeof t.term !== "string" || !t.term.trim() || typeof t.means !== "string" || !t.means.trim()) return err(`terms[${i}]`, 'needs a non-empty `term` and `means`');
        // The page matches a term in plain text or as one whole code span, never across the two.
        if (t.term.includes("`") && !/^`[^`]+`$/.test(t.term.trim())) warn(`terms[${i}].term`, `"${t.term}" mixes a code name and words — the page can't match that; write just the code name in backticks, or plain words`);
        const k = t.term.trim().toLowerCase();
        if (seen.has(k)) warn(`terms[${i}]`, `"${t.term}" is defined twice`);
        seen.add(k);
      });
      if (recap.terms.length > 8) warn("terms", `${recap.terms.length} terms — keep the 3–8 a newcomer would trip on; explain the rest in place`);
    }
  }
  if (!recap.risk || !recap.risk.level) warn("risk", 'set risk.level to "low", "medium", or "high" and say why');
  else {
    if (!["low", "medium", "high"].includes(recap.risk.level)) err("risk.level", 'must be "low", "medium", or "high"');
    if (!recap.risk.why) warn("risk.why", "say why in one line");
  }
  if (recap.summary !== undefined && !(Array.isArray(recap.summary) && recap.summary.every((x) => typeof x === "string"))) err("summary", "must be an array of strings");
  if (Array.isArray(recap.summary) && recap.summary.length === 0) warn("summary", "empty — add 2–5 bullets");
  if (Array.isArray(recap.focus) && recap.focus.length === 0 && diff.files.length > 2) warn("focus", "empty — add 3–6 stops, riskiest first");
  if (recap.questions !== undefined && !isStringList(recap.questions)) err("questions", "must be an array of non-empty strings");
  if (recap.ask !== undefined && !isStringList(recap.ask)) err("ask", "must be an array of non-empty strings");
  else if (Array.isArray(recap.ask) && recap.ask.length > 3) warn("ask", `${recap.ask.length} lines — keep it to the 1–3 things you most need from the reviewer`);
  else if (!(recap.ask || []).length && diff.files.length > 2) warn("ask", "empty — say what kind of feedback you want (a decision, a second opinion on one area, a check you could not run)");
  if (recap.notExamined !== undefined && !isStringList(recap.notExamined)) err("notExamined", "must be an array of non-empty strings");
  if (recap.tests !== undefined) {
    const t = recap.tests;
    if (!t || typeof t !== "object" || Array.isArray(t)) err("tests", "must be an object with `covers` and/or `doesNotCover` arrays");
    else {
      for (const k of Object.keys(t)) if (k !== "covers" && k !== "doesNotCover") warn(`tests.${k}`, "unknown key (ignored)");
      for (const k of ["covers", "doesNotCover"]) if (t[k] !== undefined && !isStringList(t[k])) err(`tests.${k}`, "must be an array of non-empty strings");
      if (!(t.covers || []).length && !(t.doesNotCover || []).length && diff.files.length > 2) warn("tests", "empty — say what the tests cover and what they don't, or that there are none");
    }
  } else if (diff.files.length > 2) warn("tests", "missing — say what the tests cover and what they don't (or that there are none)");
  if (recap.checks !== undefined) {
    const c = recap.checks;
    if (!c || typeof c !== "object" || Array.isArray(c)) err("checks", "must be an object with `verified` and/or `manual` arrays");
    else {
      if (c.verified !== undefined && !(Array.isArray(c.verified) && c.verified.every((v) => (typeof v === "string" && v.trim()) || (v && typeof v.text === "string" && v.text.trim()))))
        err("checks.verified", 'must be an array of strings or { "text": "…", "cmd": "…" } objects');
      if (c.manual !== undefined && !isStringList(c.manual)) err("checks.manual", "must be an array of non-empty strings");
    }
  }
  const sectionIds = new Set();
  (recap.sections || []).forEach((s, i) => {
    const sp = `sections[${i}]`;
    if (!s.title) err(sp, "section needs `title`");
    if (!Array.isArray(s.blocks)) return err(sp, "section needs `blocks`");
    if (s.id !== undefined) {
      if (typeof s.id !== "string" || !VALID_ID.test(s.id)) err(`${sp}.id`, `"${s.id}" must start with a letter and use only letters, digits, - and _`);
      else if (isReservedId(s.id) || sectionIds.has(s.id) || declared.has(s.id)) err(`${sp}.id`, `"${s.id}" is already used on the page`);
    } else {
      // Slug of the title, made unique against built-in sections, other sections, and block ids.
      const base = String(s.title || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || `section-${i + 1}`;
      const start = /^[a-z]/.test(base) ? base : `s-${base}`;
      s.id = start;
      for (let n = 2; isReservedId(s.id) || sectionIds.has(s.id) || declared.has(s.id); n++) s.id = `${start}-${n}`;
    }
    sectionIds.add(s.id);
    s.blocks.forEach((b, j) => block(b, `${sp}.blocks[${j}]`));
  });
  if (!Array.isArray(recap.keyChanges)) {
    if (recap.keyChanges !== undefined) err("keyChanges", "must be an array of diff/code blocks");
  } else {
    if (recap.keyChanges.length === 0 && diff.files.length > 2) warn("keyChanges", "empty — add 3–8 annotated diffs of the load-bearing files");
    if (recap.keyChanges.length > 10) warn("keyChanges", `${recap.keyChanges.length} tabs — more than ~8 stops being a summary`);
    recap.keyChanges.forEach((b, i) => {
      if (!b.type) b.type = "diff";
      if (b.type !== "diff" && b.type !== "code") err(`keyChanges[${i}]`, 'key changes must be "diff" or "code" blocks');
      block(b, `keyChanges[${i}]`);
      if (b.type === "diff" && !(b.annotations || []).length) warn(`keyChanges[${i}]`, `no annotations on ${b.file} — add a few on the load-bearing lines`);
    });
  }
  if (recap.files && typeof recap.files === "object") {
    for (const [p, v] of Object.entries(recap.files)) {
      if (!byPath.has(p)) {
        warn(`files["${p}"]`, `not in this diff (ignored)${nearPaths(p, [...byPath.keys()]).length ? ` — did you mean ${nearPaths(p, [...byPath.keys()]).join(", ")}?` : ""}`);
        continue;
      }
      if (!v || !v.review) continue;
      if (v.review === "skip") {
        warn(`files["${p}"].review`, '"skip" is gone — generated and mechanical files are detected automatically, with proof; using the automatic tier (or "skim")');
        delete v.review;
      } else if (v.review === "mechanical" || v.review === "generated") err(`files["${p}"].review`, `"${v.review}" is computed from the diff, not set by hand — use "careful" or "skim"`);
      else if (!["careful", "skim"].includes(v.review)) err(`files["${p}"].review`, 'must be "careful" or "skim"');
    }
  }

  // Concerns: named groups of related files, in reading order. Older recaps grouped files by
  // `files[path].group`; those become concerns so they still render.
  if (recap.concerns === undefined && recap.files && Object.values(recap.files).some((v) => v && v.group)) {
    const legacy = new Map();
    for (const [p, v] of Object.entries(recap.files)) if (v && v.group && byPath.has(p)) legacy.set(v.group, [...(legacy.get(v.group) || []), p]);
    recap.concerns = [...legacy].filter(([g]) => g !== "Generated").map(([title, paths]) => ({ title, files: paths }));
    warn("files[…].group", "is replaced by `concerns` (named groups of related files, tests next to their code) — converted for now");
  }
  const autoTier = (f) => f.generated || f.mechanical;
  if (recap.concerns !== undefined) {
    if (!Array.isArray(recap.concerns)) err("concerns", "must be an array of { title, why, files }");
    else {
      const owner = new Map();
      const concernIds = new Set();
      recap.concerns.forEach((c, i) => {
        const cp = `concerns[${i}]`;
        if (!c || typeof c !== "object") return err(cp, "must be an object");
        if (typeof c.title !== "string" || !c.title.trim()) err(cp, "needs a `title` naming what these files do together");
        else if (c.files && c.files.length > 1 && !(typeof c.why === "string" && c.why.trim())) warn(`${cp}.why`, `"${c.title}" has no one-line \`why\``);
        if (!Array.isArray(c.files) || !c.files.length) return err(cp, "needs a non-empty `files` list, in reading order");
        c.files.forEach((p, j) => {
          if (!byPath.has(p)) {
            const near = nearPaths(p, [...byPath.keys()]);
            return err(`${cp}.files[${j}]`, `"${p}" is not in this diff${near.length ? ` (did you mean ${near.join(", ")}?)` : ""}`);
          }
          if (owner.has(p)) err(`${cp}.files[${j}]`, `"${p}" is already in concerns[${owner.get(p)}] — each file belongs to one concern`);
          else owner.set(p, i);
        });
        const base = `c-${String(c.title || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || i + 1}`;
        c.id = base;
        for (let n = 2; concernIds.has(c.id) || ids.has(c.id) || sectionIds.has(c.id) || isReservedId(c.id); n++) c.id = `${base}-${n}`;
        concernIds.add(c.id);
        sectionIds.add(c.id); // concerns are page sections too, reachable from focus refs
      });
      const loose = diff.files.filter((f) => !owner.has(f.path) && !autoTier(f)).map((f) => f.path);
      if (loose.length) warn("concerns", `${loose.length} file(s) aren't in any concern and will be listed under "Other changes": ${loose.slice(0, 5).join(", ")}${loose.length > 5 ? ", …" : ""}`);
      for (const [t, src] of pairTests(diff.files.map((f) => f.path))) {
        if (owner.has(t) && owner.has(src) && owner.get(t) !== owner.get(src))
          warn("concerns", `${t} tests ${src} but sits in a different concern — keep tests next to the code they test`);
      }
    }
  }
  for (const id of sectionIds) if (ids.has(id)) err("sections", `section id "${id}" is also a block id`);

  // Built-in sections exist only when they have content.
  const builtIn = new Set(["files"]);
  if ((recap.summary || []).length || (recap.focus || []).length || (recap.tests && ((recap.tests.covers || []).length || (recap.tests.doesNotCover || []).length))) builtIn.add("overview");
  if ((recap.ask || []).length) builtIn.add("ask");
  if ((typeof recap.background === "string" && recap.background.trim()) || (Array.isArray(recap.terms) && recap.terms.length)) builtIn.add("background");
  if (Array.isArray(recap.terms) && recap.terms.length) builtIn.add("terms");
  if ((recap.keyChanges || []).length) builtIn.add("key-changes");
  if (diff.blast?.symbols?.length || diff.blast?.notes?.length || diff.blast?.cochange?.partners.length || diff.blast?.cochange?.notes.length) builtIn.add("blast-radius");
  if ((recap.questions || []).length || (recap.checks?.verified || []).length || (recap.checks?.manual || []).length) builtIn.add("checks");
  if (recap.focus !== undefined) {
    if (!Array.isArray(recap.focus)) err("focus", "must be an array");
    else
      recap.focus.forEach((f, i) => {
        if (!f || !f.title) err(`focus[${i}]`, "needs `title`");
        if (f && f.ref) checkRef(f.ref, `focus[${i}].ref`);
      });
  }

  function checkRef(ref, p) {
    if (typeof ref !== "string") return err(p, "ref must be a string");
    if (ref.startsWith("#")) {
      const id = ref.slice(1);
      if (RESERVED_IDS.has(id) && !builtIn.has(id)) err(p, `"${ref}" isn't on this page (that section only appears when it has content)`);
      else if (!ids.has(id) && !sectionIds.has(id) && !builtIn.has(id)) err(p, `no block or section with id "${id}"`);
      return;
    }
    const m = /^(.+?)(?::(\d+)(?:-(\d+))?)?$/.exec(ref);
    if (!m || !byPath.has(m[1])) {
      const near = m ? nearPaths(m[1], [...byPath.keys()]) : [];
      return err(p, `"${ref}" — expected "#block-id" or "path/in/diff.ts:42" with a path from this diff${near.length ? ` (did you mean ${near.join(", ")}?)` : ""}`);
    }
    if (m[2]) lineRefs.push({ p, file: m[1], line: Number(m[3] || m[2]) });
  }

  // Checks that need file contents; build calls this once they are loaded.
  const finish = (contents) => {
    const lineCount = (t) => (t.endsWith("\n") ? t.split("\n").length - 1 : t.split("\n").length);
    for (const r of lineRefs) {
      const f = byPath.get(r.file);
      const t = contents[r.file];
      if (f && f.status !== "deleted" && t != null && r.line > lineCount(t)) err(r.p, `line ${r.line} is past the end of ${r.file} (${lineCount(t)} lines)`);
    }
    for (const { b, p } of codeBlocks) {
      const t = contents[b.file];
      if (t == null) {
        err(p, `cannot read ${b.file} at head`);
        continue;
      }
      const len = lineCount(t);
      const [s, e] = b.lines || [1, len];
      if (s < 1 || e > len || s > e) err(`${p}.lines`, `range ${s}-${e} is outside ${b.file} (${len} lines)`);
      checkAnnotations(`${p}.annotations`, b.annotations, (a, ap) => {
        if (a.side === "old") err(ap, 'code blocks show the file at head — remove `"side": "old"`');
        else if (a.line < s || a.line > e) err(ap, `line ${a.line} is outside the shown range ${s}-${e}`);
        else if (Number.isInteger(a.to) && a.to > e) err(ap, `"to": ${a.to} is outside the shown range ${s}-${e}`);
      });
    }
  };

  if (!errors.length) warnings.push(...readability(recap));
  return { errors, warnings, referencedFiles, codeFiles, screenshots, typesUsed, finish };
}

// ───────────────────────────────────────────────────────────── readability
//
// A reviewer often reads the page cold, between other tasks. These checks catch the density an
// author can't see in their own writing: long sentences, runs of code names, and abbreviations
// nobody defined. They only warn, and the list is capped so it can't drown the other warnings.

const READ_MAX_WORDS = 28;
const READ_MAX_CODE = 3;
const READ_MAX_SHOWN = 8;
// Keys whose string values (or lists of strings) are prose a reviewer reads.
const PROSE_KEYS = new Set(["title", "brief", "background", "why", "intro", "md", "summary", "note", "caption", "text", "ask", "questions", "notExamined", "covers", "doesNotCover", "manual", "verified", "means"]);
// Abbreviations an engineer new to this repo still knows. Anything else gets spelled out or defined.
const KNOWN_ABBR = new Set(
  ("API URL URI HTTP HTTPS JSON SQL UI UX ID CLI CI CD PR DB CSS HTML JS TS JSX TSX OK GET POST PUT PATCH DELETE HEAD OPTIONS " +
    "NULL TODO README UTC UTF ASCII CPU GPU RAM OS IP DNS TCP UDP SSH TLS SSL PDF PNG JPEG SVG CSV XML YAML TOML UUID SHA MD5 HMAC AES RSA " +
    "AWS GCP AI LLM EOF IO MB KB GB TB ESM CJS NPM SDK IDE CDN SSO SAML MFA JWT CSRF XSS CORS CSP ORM RPC REST CRUD SPA SSR DOM " +
    "TTL LRU FIFO PII SLA SLO QA E2E ENV EST PST GMT ISO RFC HTML5 WASM GC CRLF LF BOM MIME SMTP GIT " +
    // English words written in capitals for emphasis.
    "NOT NO DO DON ALL ANY AND OR IF ONLY NEVER MUST NONE YES BOTH EVERY BEFORE AFTER").split(" "),
);

function proseFields(node, p = "", key = "", out = []) {
  if (typeof node === "string") {
    if (PROSE_KEYS.has(key)) out.push({ p, text: node });
  } else if (Array.isArray(node)) node.forEach((x, i) => proseFields(x, `${p}[${i}]`, key, out));
  else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === "html" || k === "css" || k === "source" || k === "example") continue;
      proseFields(v, key === "files" ? `${p}["${k}"]` : p ? `${p}.${k}` : k, k, out);
    }
  }
  return out;
}

// A term matches as a whole word, case-insensitively, with an optional -s, -es, -d, or -ed, and with spaces or
// hyphens between its words ("share link" also matches "share-links"). app.js uses the same rule.
const termPattern = (term) =>
  `(?<![\\w-])${term.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "[\\s-]+")}(?:s|es|d|ed)?(?![\\w-])`;

function sentencesOf(text) {
  const codes = [];
  const t = text
    .replace(/```[\s\S]*?```/g, " ")
    .split("\n")
    .filter((l) => !/^\s*\|/.test(l))
    .join("\n")
    .replace(/`([^`]+)`/g, (_, c) => `⟦${codes.push(c) - 1}⟧`)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/[*_]{1,3}(?=\S)|(?<=\S)[*_]{1,3}/g, "")
    .replace(/\b(e\.g|i\.e|vs|etc|approx|cf)\./gi, "$1");
  const out = [];
  for (const line of t.split(/\n+/)) {
    for (const s of line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, "").split(/(?<=[.!?])\s+(?=[^a-z\s])/)) {
      const words = s.split(/\s+/).filter((w) => /[\p{L}\p{N}⟦]/u.test(w));
      if (!words.length) continue;
      const restore = (x) => x.replace(/⟦(\d+)⟧/g, (_, i) => `\`${codes[i]}\``);
      out.push({ words: words.length, code: (s.match(/⟦\d+⟧/g) || []).length, plain: s.replace(/⟦\d+⟧/g, " "), head: restore(words.slice(0, 7).join(" ")) });
    }
  }
  return out;
}

function readability(recap) {
  const fields = proseFields(recap);
  const terms = Array.isArray(recap.terms) ? recap.terms.filter((t) => t && typeof t.term === "string" && t.term.trim()) : [];
  const termKeys = new Set(terms.map((t) => t.term.replace(/`/g, "").trim().toUpperCase()));
  const all = fields.map((f) => f.text).join("\n");
  const out = [];
  const abbrSeen = new Map();
  for (const f of fields) {
    const ss = sentencesOf(f.text);
    for (const s of ss) {
      if (s.words > READ_MAX_WORDS) out.push(`${f.p}: ${s.words}-word sentence ("${s.head}…") — split it; one idea per sentence reads faster`);
      else if (s.code > READ_MAX_CODE) out.push(`${f.p}: ${s.code} code names in one sentence ("${s.head}…") — say what they are in words and keep the one or two the reader will look for`);
      for (const m of s.plain.matchAll(/(?<![\w./-])([A-Z][A-Z0-9]{1,5})s?(?![\w/-])/g)) {
        const a = m[1];
        if ((a.match(/[A-Z]/g) || []).length < 2 || KNOWN_ABBR.has(a) || termKeys.has(a) || abbrSeen.has(a)) continue;
        abbrSeen.set(a, f.p);
      }
    }
    if (f.p === "brief" && ss.length > 3) out.push(`brief: ${ss.length} sentences — keep it to 1–3; context belongs in \`background\``);
    if (f.p === "background" && ss.length > 5) out.push(`background: ${ss.length} sentences — keep it to 2–4; a newcomer needs the outline, not the tour`);
  }
  for (const [a, p] of abbrSeen) {
    // Defined in place: "time to live (TTL)", "TTL (time to live)", or "the PAO table (per-account overrides)".
    if (new RegExp(`\\(${a}s?\\)|\\b${a}s?\\b[^.()\\n]{0,24}\\(`).test(all)) continue;
    out.push(`${p}: "${a}" isn't defined — spell it out the first time ("time to live (TTL)") or add it to \`terms\``);
  }
  const prose = fields.filter((f) => !f.p.startsWith("terms")).map((f) => f.text).join("\n");
  terms.forEach((t, i) => {
    if (!new RegExp(termPattern(t.term.replace(/`/g, "")), "i").test(prose)) out.push(`terms[${i}]: "${t.term}" isn't used in the page's prose — drop it, or use it where it helps`);
  });
  if (out.length > READ_MAX_SHOWN) return [...out.slice(0, READ_MAX_SHOWN), `readability: ${out.length - READ_MAX_SHOWN} more like these — fix the ones above, then build again to see the rest`];
  return out;
}

function selectHunks(f, blk) {
  let hunks = f.hunks;
  if (Array.isArray(blk.hunks)) hunks = blk.hunks.map((i) => f.hunks[i - 1]).filter(Boolean);
  if (Array.isArray(blk.lines) && blk.lines.length === 2) {
    const [s, e] = blk.lines;
    hunks = hunks.filter((h) => h.newStart <= e && h.newStart + Math.max(h.newLines, 1) - 1 >= s);
  }
  return hunks;
}

// ───────────────────────────────────────────────────────────── build

const looksBinary = (s) => s.includes("\u0000");

function build(opts) {
  const dir = path.resolve(opts._[1] || ".");
  const diff = readJSON(path.join(dir, "diff.json"), "diff.json (run `collect` first)");
  const recap = normalizeText(readJSON(path.join(dir, "recap.json"), "recap.json"));

  const { errors, warnings, referencedFiles, codeFiles, screenshots, typesUsed, finish } = validate(recap, diff, dir);

  // Has the code moved since collect? (Same patch recipe as collect, untracked files included.)
  let stale = false;
  const repoHere = fs.existsSync(diff.root);
  if (!repoHere) warnings.push(`repo: ${diff.root} no longer exists — file contents for context expansion are not embedded`);
  else {
    try {
      if (diff.patchSpec) stale = sha256(computePatch(diff.root, diff.patchSpec).patch) !== diff.fingerprint;
      if (!diff.head.worktree && !diff.pr && diff.head.ref !== "HEAD") {
        const headNow = revParse(diff.root, diff.head.ref);
        if (headNow && headNow !== diff.head.sha) warnings.push(`head: ${diff.head.ref} has moved since collect (${diff.head.sha.slice(0, 8)} → ${headNow.slice(0, 8)}) — rerun collect to include new commits`);
      }
    } catch (e) {
      warnings.push(`repo: could not compare with git (${e.message.split("\n")[0]}) — skipped the staleness check`);
    }
  }
  if (stale) warnings.push("diff: the working tree changed since collect — rerun collect so the review matches the code");

  // Embed file contents for context expansion and `code` blocks.
  const redact = makeRedactor();
  const contents = {};
  let total = 0;
  const head = { sha: diff.head.sha, worktree: diff.head.worktree };
  const wanted = [...referencedFiles, ...codeFiles];
  for (const f of diff.files) if (!f.generated && !f.binary && f.status !== "deleted") wanted.push(f.path);
  for (const p of repoHere ? [...new Set(wanted)] : []) {
    if (total > MAX_EMBED_TOTAL_BYTES && !codeFiles.has(p)) continue;
    const text = readFileAt(diff.root, head, p);
    if (text == null || looksBinary(text)) continue;
    contents[p] = redactText(text, p, redact);
    total += text.length;
  }
  finish(contents);

  for (const w of warnings) process.stderr.write(`  warn   ${w}\n`);
  for (const e of errors) process.stderr.write(`  error  ${e}\n`);
  if (errors.length) die(`${errors.length} error(s) in recap.json — fix them and build again`, 2);
  if (opts.check) {
    process.stdout.write(`human-review: recap.json is valid${warnings.length ? ` (${warnings.length} warning(s))` : ""}\n`);
    return;
  }

  // Screenshots → data URIs
  const assets = {};
  for (const src of screenshots) {
    const abs = path.resolve(dir, src);
    const ext = path.extname(abs).slice(1).toLowerCase();
    const mime = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml" }[ext] || "application/octet-stream";
    assets[src] = `data:${mime};base64,${fs.readFileSync(abs).toString("base64")}`;
  }

  const needs = { mermaid: typesUsed.has("mermaid"), rough: typesUsed.has("wireframe") };

  const data = {
    recap,
    diff: { ...diff, root: undefined, patchSpec: undefined },
    contents,
    assets,
    meta: { builtAt: new Date().toISOString(), version: VERSION, stale, types: [...typesUsed], contentRedactions: redact.count(), contentRedactedAt: redact.places().slice(0, REDACT_MAX_PLACES) },
  };

  const read = (p) => fs.readFileSync(path.join(ASSETS, p), "utf8");
  // Keep the HTML parser from ending or re-entering an inline script early. The replacements
  // must mean the same thing inside JS strings AND regexes — including `u`-flag regexes, where
  // an escape like `\!` is a syntax error — so `!` becomes the hex escape `\x21`.
  const scriptSafe = (s) => s.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\x21--");
  const font = fs.readFileSync(path.join(ASSETS, "vendor", "architects-daughter.woff2")).toString("base64");

  const vendor = [read("vendor/highlight.min.js"), read("vendor/marked.min.js")];
  if (needs.rough) vendor.push(read("vendor/rough.min.js"));
  if (needs.mermaid) vendor.push(read("vendor/mermaid.min.js"));

  const title = String(recap.title || "Review").replace(/`/g, "").replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const fileList = diff.files.map((f) => {
    const review = recap.files?.[f.path]?.review;
    return `<li><code>${esc(f.path)}</code>${review ? ` (${esc(review)})` : ""} +${esc(f.additions)}/−${esc(f.deletions)}</li>`;
  }).join("\n");
  const summary = `<div id="hr-static">
<h1>${esc(recap.title || "Review")}</h1>
${recap.brief ? `<p>${esc(recap.brief)}</p>` : ""}
${recap.risk?.level ? `<p>Risk: ${esc(recap.risk.level)}</p>` : ""}
<h2>Changed files</h2>
<ul>${fileList}</ul>
<p>This is a plain summary. The interactive review needs JavaScript; if it doesn&#39;t appear, open review.html on its own in a browser.</p>
</div>`;
  // Single pass: substituted content (which may itself mention a placeholder,
  // e.g. when reviewing this skill) is never scanned again.
  const fills = {
    "%TITLE%": () => title,
    "%STATIC%": () => summary,
    "/*%FONT_FACE%*/": () => (needs.rough ? `@font-face{font-family:"HR Sketch";src:url(data:font/woff2;base64,${font}) format("woff2");font-display:block}` : ""),
    "/*%CSS%*/": () => read("app.css"),
    "%DATA%": () => JSON.stringify(data).replace(/</g, "\\u003c"),
    "/*%VENDOR%*/": () => vendor.map(scriptSafe).join("\n;\n"),
    "/*%APP%*/": () => scriptSafe(read("app.js")),
  };
  const html = read("template.html").replace(/%TITLE%|%STATIC%|%DATA%|\/\*%(?:FONT_FACE|CSS|VENDOR|APP)%\*\//g, (m) => fills[m]());

  const outFile = path.resolve(opts.out || path.join(dir, "review.html"));
  fs.writeFileSync(outFile, html);
  const kb = (Buffer.byteLength(html) / 1024).toFixed(0);
  process.stdout.write(`human-review: wrote ${outFile} (${kb} KB${warnings.length ? `, ${warnings.length} warning(s)` : ""})\n`);
  if (redact.count()) process.stdout.write(redactionReport(redact.count(), redact.places(), redact.placeCount(), " from embedded file contents") + "\n");
  if (opts.open) openFile(outFile);
}

// Why no one would see a browser opened here, or null: CI, an SSH session, or Linux with no display.
function headlessReason(env = process.env) {
  if (env.CI && !/^(false|0)$/i.test(env.CI)) return "running in CI";
  if (env.SSH_CONNECTION || env.SSH_TTY) return "running over SSH";
  if (process.platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) return "no display";
  return null;
}

function openFile(file) {
  const why = headlessReason();
  if (why) {
    process.stdout.write(`  not opening a browser (${why}); the page is at ${file}\n`);
    return;
  }
  const cmd = process.platform === "darwin" ? ["open", [file]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", file]] : ["xdg-open", [file]];
  const r = spawnSync(cmd[0], cmd[1], { stdio: "ignore", detached: true });
  if (r.error || r.status !== 0) process.stdout.write(`  open it manually: ${file}\n`);
}

// ───────────────────────────────────────────────────────────── main

const HELP = `human-review ${VERSION}

Usage:
  human-review.mjs collect [--base <ref>] [--head <ref>] [--pr <number>]
                           [--no-uncommitted] [--context <n>] [--slug <name>] [--out <dir>]
  human-review.mjs build <dir> [--open] [--check] [--out <file.html>]
  human-review.mjs open <dir|file.html>

collect  Reads the change from git. Defaults: base = merge-base with the default
         branch; head = HEAD plus uncommitted and untracked changes.
         Writes <dir>/diff.json, <dir>/review.txt, and <dir>/recap.json (skeleton,
         only if missing). <dir> defaults to <repo>/.human-review/<branch>/.
build    Validates <dir>/recap.json against the diff and writes <dir>/review.html,
         a single self-contained file. --check validates without writing.
open     Opens a built review in the default browser.
`;

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cmd = opts._[0];
  if (!cmd || opts.help || cmd === "help") process.stdout.write(HELP);
  else if (cmd === "collect") collect(opts);
  else if (cmd === "build") build(opts);
  else if (cmd === "check") build({ ...opts, check: true });
  else if (cmd === "open") {
    const t = path.resolve(opts._[1] || ".");
    if (!fs.existsSync(t)) die(`not found: ${t}`);
    openFile(fs.statSync(t).isDirectory() ? path.join(t, "review.html") : t);
  } else die(`unknown command "${cmd}"\n\n${HELP}`);
}

try {
  main();
} catch (e) {
  if (!(e instanceof CliError)) throw e;
  process.stderr.write(`human-review: ${e.message}\n`);
  process.exit(e.code);
}
