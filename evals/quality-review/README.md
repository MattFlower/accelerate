# Quality-review eval — rounds 1 and 2

Case preparation for the planned quality-review skill (backlog item A1).
Round 1 makes no model calls, uses Node 25 built-ins only, and requires no
network access. The source clone is read-only; missing pins are errors, never
an invitation to fetch.

`export-cases.mjs` reads the dataset at a git commit, selects exactly real
`escapes-dev` cases and clean `dev` cases, sorts by id, and copies defect
fields verbatim. Heldout splits are excluded; any forced selection of a
`heldout` or `escapes-heldout` case throws before writing an export.
The committed export contains 51 real cases, 80 defects (all required), and
16 clean cases.

From the repository root, re-export with:

```sh
node evals/quality-review/export-cases.mjs \
  --limitless /path/to/limitless --commit e42003a \
  --out evals/quality-review/cases.json
```

`buildCaseRepo({sourceRepo, base, head, dest, stripPaths: ['evals/']})`
requires a nonexistent destination and returns `{base, head}` snapshot SHAs.
It builds trees through a temporary index, removes the specified literal paths
from both trees, creates fixed-identity commits, and pushes only those commits
into a fresh standalone repo. It checks out a detached head, deletes refs,
expires reflogs, prunes objects, and cleans up staging even on failure.
The source's refs, objects, and working tree are never modified.

Check 5, `assertNoFuture(dest, [base, head])`, verifies exactly two reachable
commits, no alternates, no unreachable commits, and no extra commit objects in
the object database. A reviewer with full history could otherwise read the
later fix with `git log --all`, invalidating the eval.

Check 6, `isolatedEnv({scratchRoot, dest, passAuth: []})`, creates distinct empty
HOME, XDG_CONFIG_HOME, CODEX_HOME, CLAUDE_CONFIG_DIR, and TMPDIR directories.
It returns `{env, dirs, manifest}`. Only PATH, LANG, TERM, and explicitly named
auth variables pass through. The scratch HOME is checked for runner config
files. Pass `dest` to inventory case instructions; without it the manifest is
empty. `instructionManifest(dest)` records relative paths and SHA-256 hashes
for AGENTS.md, CLAUDE.md, and .claude/.codex/.agents directories and their contents,
skipping .git. Directory hashes represent empty bytes; symlink hashes represent
the link target text, without traversing links. Keep this manifest with future
run records: loading the runner's own CLAUDE.md or memory would make a reviewer
apply the wrong rules. Later reviewer processes must use the returned env.

Run tests:

```sh
node --test 'evals/quality-review/test/*.test.mjs'
QR_EVAL_LIMITLESS=/path/to/limitless node --test 'evals/quality-review/test/*.test.mjs'
```

Unit fixtures use the system temp directory (respecting TMPDIR). The integration
test is skipped unless QR_EVAL_LIMITLESS is set, and verifies the first exported
case with the same per-case function as the verification CLI.

Verify all exported cases sequentially, without model calls or network access:

```sh
node evals/quality-review/verify-cases.mjs --limitless /path/to/limitless
```

Optional flags: `--cases <file>` (default `evals/quality-review/cases.json`),
`--scratch <dir>` (default system temp directory), and `--out <file>` for JSON
per-case results. Each temporary case repo is deleted after verification.

## Not yet built

- A/A drift
- Paired PR-clustered bootstrap
- Stage-level scoring

## Round 2: invocation harness (fake runs only)

Round 2 adds instruction-change flags, a one-sample reviewer runner, schema
validation, transcript/provenance records, and a sequential trial CLI. Development
and verification make **no model calls and no network calls**. Tests only execute
Node fake CLI binaries. No reviewer prompt or skill is supplied yet.

`changedInstructionFiles(caseRepo)` compares `HEAD^` and `HEAD` in the prepared
two-commit repo with rename detection disabled. It returns `{status, path}` entries
for added, modified, and deleted AGENTS.md/CLAUDE.md at any depth and files under
.claude/, .codex/, or .agents/ at any depth. Instruction manifests now include
.agents/ too. These are flags only: checkout instructions remain at head.
`verify-cases.mjs --out <file>` now writes `{summary, cases}`; each case includes
`instructionFilesChanged`, and `summary.instructionFilesChanged` counts affected
cases. This changes the round-1 report's top-level array to an object.

`runReviewer(opts)` in `run-reviewer.mjs` checks history before any launch, sends
the prompt file's exact bytes on stdin, and runs in the case cwd with the isolated
environment. `expectedShas` are the **snapshot** SHAs from `buildCaseRepo`, recorded
as `base` and `head`; the optional `repo` option supplies the dataset repo identity
(the direct-call fallback is the absolute case repo path). The trial CLI passes
that identity. Each sample writes `<caseId>.<runtime>.s<sample>.jsonl`, `.stderr`,
and `.json`. Valid empty findings mean `ok`; failures retain `findings: null` and
an error string. The default timeout is 20 minutes; timeout kills the process group
and records `cancelled`. A failed preflight throws before launching or writing a
trial. Scratch config directories are fresh per sample; the CLI deletes its
case/scratch tree after the case, and direct callers own scratch cleanup.

The JSON schema ports the **finding object** from limitless `e42003a`
`src/pipeline/schemas.ts:116–153`, including all four v2 evidence fields. The
wrapper intentionally contains only `findings`, without limitless's verdict,
summary, or summary-length refinement. Confidence is clamped to [0,1] after type
validation, matching `schemas.ts:133–136`; integer lines have no invented minimum.
Unknown fields are rejected, as required by our strict output schema.

Direct callers pass the following options to `runReviewer(opts)`.

- Case and trial inputs are `caseId`, `caseRepo`, `expectedShas` (`{ base, head }`),
  `runtime`, `model`, `effort`, and `sample`.
- File and directory inputs are `promptFile` (the prompt file path), `outDir`,
  and `scratchRoot`.
- Optional `repo` sets the dataset repo identity. Optional `promptMetadata`
  accepts `promptBuilder`, `verifierClause`, `promptSourcePin`, `omitRequest`,
  and `droppedField`.
- `passAuth` defaults to `false`. It also accepts an array of auth environment
  variable names or `true` for `CLAUDE_CODE_OAUTH_TOKEN`. `bin` defaults to
  `runtime`, and `timeoutMs` defaults to `1_200_000`.
- `budget` is a mutable `{ max, used }` object created by `callBudget(max)`,
  with `used` initialized to `0`. Each launch consumes one call. The default
  budget allows zero calls.

### Invocation reference and deliberate differences

All line references below are in the read-only limitless clone at `e42003a`.
`buildArgv` returns arguments excluding the executable; `bin` overrides it for
fake tests. `<schema-json>` is the exact contents of `findings.schema.json` encoded
as JSON; neither command includes prompt contents in argv.

```text
codex exec --json --skip-git-repo-check -C <caseRepo> -m <model>
  -c 'approval_policy="never"' -c 'model_reasoning_effort="<effort>"'
  --ignore-user-config --strict-config -s read-only
  -c orchestrator.mcp.enabled=false
  --disable apps --disable plugins --disable multi_agent --disable code_mode
  -c 'web_search="disabled"' --output-schema <absolute-schema-path> -

claude -p --output-format stream-json --verbose --model <model>
  --setting-sources '' --permission-mode dontAsk
  --tools Read,Grep,Glob,Bash
  --allowedTools Read Grep Glob 'Bash(git diff:*)' 'Bash(git log:*)'
    'Bash(git show:*)' 'Bash(git status:*)'
  --disallowedTools 'Bash(git diff --output:*)' 'Bash(git diff --output=*)'
    'Bash(git log --output:*)' 'Bash(git log --output=*)'
    'Bash(git show --output:*)' 'Bash(git show --output=*)'
  --effort <effort> --json-schema <schema-json>
```

| Arguments | Limitless reference | Difference |
| --- | --- | --- |
| Codex `exec --json --skip-git-repo-check -C <cwd> -m <model> -c approval_policy=...` | `src/harness/codex.ts:804–815` | None |
| Codex `-c model_reasoning_effort=...` | `codex.ts:817` | Always passed; eval requires effort |
| Codex `--ignore-user-config` | `codex.ts:819–820` | None |
| Codex `--strict-config` | `codex.ts:849` | None |
| Codex `-s read-only` | `codex.ts:867` | Uses the legacy read-only mode; tool-enabled limitless uses named filesystem profiles at 845–853 |
| Codex `-c orchestrator.mcp.enabled=false`, four `--disable` flags | `codex.ts:854–863` | None |
| Codex `-c web_search=...` | `codex.ts:865` | None |
| Codex `--output-schema` | `codex.ts:869–872` | Static schema file instead of per-log schema file |
| Codex trailing `-` (stdin) | `codex.ts:874–875` | No resume support |
| Claude `-p --output-format stream-json --verbose --model` | `src/harness/claude.ts:191–198` | None |
| Claude `--setting-sources '' --permission-mode dontAsk` | `claude.ts:201–206` | Always the readonly settings branch |
| Claude `--tools`, `--allowedTools`, `--disallowedTools` | `claude.ts:211–262,287–294` | Read/Grep/Glob plus Bash restricted to read-only git diff/log/show/status via permission rules; denies their file-writing `--output` forms. No OS sandbox ported |
| Claude `--effort` | `claude.ts:320–325` | Always passed; eval requires effort |
| Claude `--json-schema` | `claude.ts:328` | Uses findings-only schema |

Other deliberate omissions: no browser MCP, edit/no-tools modes, fast tier,
resume/session-id, ephemeral/private-session flags, auth/key helper injection,
additional directories, system-prompt append, telemetry or live sandbox probes.
Codex uses completed `agent_message` events for its final answer instead of a
last-message file (the referenced builder also uses the stream). Claude uses
`result.structured_output`, falling back to `result.result` JSON text; no result
event means an error. Scratch env auth is opt-in through direct `passAuth`; the
CLI currently passes no auth variables. Claude's `dontAsk` refuses commands outside
the allowed permission rules. Codex rules are
loaded from the case (no `--ignore-rules`, unlike `codex.ts:850`) so we can
inventory and later study instruction effects.

**Confinement limitation:** this round does not port limitless's outer OS sandbox,
reader profiles, denied-path controls or live confinement probes. The Codex legacy
read-only flag and Claude permission rules express read-only intent. Permission-rule
matching is prefix-based, leaving residual risk from additional arguments or shell
syntax; these rules are not OS confinement. The case repo is a disposable two-commit
copy and HOME is a scratch directory. Fake tests
cannot establish security confinement or real CLI compatibility. In particular,
CLI extensions or project config behavior must be audited before actual spend.
No real CLI has been invoked to verify these flags or event formats.

Tool counts deduplicate by tool name and call id. For Codex we count
`item.started`/`item.completed` items of type `command_execution` as `shell`,
`file_change` as `apply_patch`, `mcp_tool_call` as `server.tool`, and `web_search`
as `web_search`. Counting either phase preserves completed-only calls without
double counting paired events; limitless's parser at `codex.ts:135–177` counts
MCP/web search starts and file-change completions specifically. Claude counts
`assistant.message.content` blocks of type `tool_use` by their `name` (including
StructuredOutput if present), following `claude.ts:106–119`; user tool results
are not calls. Bash calls also increment a key for their first two whitespace-separated
command words (for example, `Bash:git diff`), alongside the plain `Bash` count,
so manipulation checks show which git commands ran. Raw `stream_event` deltas are not counted. Model reporting reads
Claude's `system/init.model` (`claude.ts:96–100`); Codex top-level `model`, if
present, is recorded but is not demonstrated by the reference parser, so normally
it is null. Real CLI event types and model fields remain unverified. Runtime
failure events are errors even on exit 0. Status semantics follow the distinction
in `src/evals/runner.ts:254,705–724`; this runner has no skipped state.

### Trial CLI

```sh
node evals/quality-review/run-trials.mjs \
  --cases evals/quality-review/cases.json --limitless /path/to/limitless \
  --runtime codex --model <model> --effort high --prompt /path/to/prompt \
  --k 2 --out /path/to/output --case review-078 --dry-run
```

Repeat `--case` to select several cases; otherwise all exported dev cases are
planned. Dry-run prepares local snapshots and prints one JSON plan per sample:
case id, sample, argv, an elided stdin label, and **environment keys only**.
Without `--dry-run`, the CLI requires `--confirm-spend` before doing any work.
That flag authorizes real calls; it was **never used in round-2 verification**.
Samples run sequentially and records append to `<out>/trials.jsonl`. Existing
per-sample artifacts are overwritten for the same case/runtime/sample, so use a
fresh output directory for each experiment. No implicit fetch or install occurs.

Round-2 local verification: all 67 exported cases passed. The report was written
to `/Users/mflower/.hermes/profiles/research-integrator/workspace/exp-qr-eval/verify-all-round2.json`.
Exactly one case is affected: `review-224`, with `M AGENTS.md`. No case repo or
source clone was changed by verification.

## Round 3: judging

`judge.mjs` ports the two-judge semantic matcher from limitless `e42003a`
`src/evals/judge.ts:22–169,200–275`. Prompt bytes and prompt-version hashing,
G1/F1 ids, strict validation, stable confidence-ordered de-duplication, required
gold selection, and caught/contested/underRated/agreement rules follow that source.
The report-only `judgeSplit` groups contested golds by which judge in `perJudge` alone mapped them to a blocking finding (`onlyA` or `onlyB`).
A caught gold requires both judges to map it to a blocker or major finding
(`src/pipeline/review.ts:188–189`). Agreement means both mapped or both null,
even when they map to different findings. Missing judgments exclude that trial's
golds from the denominator and increment `unjudged`; inspect this count.
Wilson intervals are the verbatim JS port of `src/evals/stats.ts:24–34`.

```sh
node evals/quality-review/judge-trials.mjs \
  --trials /path/to/trials --judge codex:MODEL:high --judge claude:MODEL:high \
  --cache /path/to/judgment-cache --out /path/to/report.json --dry-run
```

Exactly two judge flags are required. Omitted effort is recorded as `default`.
The `default` effort stays in target/cache records but emits no effort flag for either runtime.
Repeatable `--pass-auth NAME` on both CLIs validates auth names and uses their values consistently for redacted judging, cache lookup, metrics, and sampling.
Dry-run prints uncached unique request count, maximum attempts (two per request),
argv and environment keys only, then writes the metrics report from existing
cache entries. Actual uncached launches require `--confirm-spend`. Cache-only
scoring needs no spend flag. Failed or malformed responses retry once; successful
judgments never retry. Cache corruption is an error, never permission to re-call.
Each attempt uses an empty scratch cwd, isolated config directories, stdin prompt,
no-tools/private-session flags, and a ten-minute timeout. No model calls were
made during development; tests use fake binaries only.

The report includes clean must-fix rate and error count, mean total and blocking
findings per successful trial, primary recall with all cases, and secondary
`withoutReview224` recall (pre-registered because review-224 edits AGENTS.md).
The clean must-fix rate denominator includes only successful (`status: ok`)
clean trials. The report counts failed clean trials separately as `errors`,
and they never count as passes. This matches `falseBlock` in limitless
`src/evals/stats.ts` at `e42003a`, which uses successful, graded trials
to compute the clean rate. Compare aggregate metrics across separately selected
trial directories.

The report-only `defectSilent` metric measures the share of successful defect
trials with no blocking finding, including trials with only minor findings,
without using judge output. An always-silent reviewer scores zero recall,
but this rate helps distinguish silence from misses that flag the wrong issue
or severity (RSI-Audit, arXiv 2612.22670, found that auditors answered “none”
on 25–95% of runs even though most cases had a defect).

Gold source. `goldSources` splits judged recall by each gold's `foundBy`.
Validation Bench (Greptile, 2026-12-23) measured pool bias: a reviewer's recall
on gold its own family supplied vs other gold was 88.2% vs 71.3% (Claude Code,
Opus 5.5 xhigh) and 72.7% vs 69.3% (Codex). All 80 required escapes-dev gold
in cases.json were found by the limitless orchestrator's review rounds, whose
reviewer is gpt-6.1-sol at high effort run from a PR-specific brief (limitless
docs/research fix-the-ruler report, 2026-10-29), so `singleSource` is true.
Comparisons between reviewer families on this gold may carry a home advantage
for Sol-family arms that this split cannot measure until gold from another
source exists. Report-only: it changes no number used to rank arms.

`goldCategories` shows case counts, required gold counts and judged recall by
gold `category` (missing or empty becomes `unknown`). Both new views are
report-only and change no ranking number. Only `category` slices exist for
these views. There are no out-of-diff or spec-mismatch labels.

`gateBand` is report-only and changes no ranking number. A gate beats both
blocking every PR and blocking none only for `lower < k < upper`, where
`k = (miss cost / false-block cost) × p / (1 − p)` and `p` is the share of PRs
with a must-fix defect in use. On escapes-dev, clean cases are much smaller
than defect cases, so blocking large PRs can make the gate look better than it is.

`paired-report.mjs` takes the same flags as `matched-volume-report.mjs`.
It pairs required gold by case, trial order within case and gold ID. Only pairs
judged on both sides enter the recall change in percentage points and exact
two-sided McNemar test. `unpairedA` and `unpairedB` count judged gold lacking a
judged counterpart. Run A/A first to measure noise per slice. At least six one-way
discordant pairs are needed for p < 0.05, so `minDetectableNetGold` is null
for slices with fewer than six pairs.

```sh
node evals/quality-review/validation-sample.mjs \
  --trials /path/to/trials --judge codex:MODEL:high --judge claude:MODEL:high \
  --cache /path/to/judgment-cache --out /path/to/hand-check --n 50 --seed 1
```

This writes `.json` and `.csv` with a blank human column for Matt's hand check
(target >=90% agreement). Sampling is deterministic, without replacement: half
both-mapped, quarter contested, remainder both-null. For distinct mapped findings,
each pair is eligible. Both-null selects the closest finding by same file then
line distance; no findings leaves the finding columns empty. JSON records seed,
quotas and available counts; undersupplied strata produce fewer rows, without
silently filling from another stratum. Sampling never changes scoring.

Deliberate divergences from limitless:

- Target identity is `{runtime, model, effort}` instead of `parseTarget` and the
  router's provider/model identity. This also changes cache keys.
- `redact(text, secrets)` replaces all occurrences of strings at least eight
  characters long. Secrets are values of explicitly passed auth env vars,
  rather than limitless's credential registry. Direct `runJudge` callers may
  opt into `passAuth`; this CLI passes none, matching round 2.
- A file cache stores strict normalized matches, redacted reasons, judge target,
  and cost when reported, instead of the SQLite store. No provider cost estimate
  is invented; Claude's reported `total_cost_usd` is retained.
- Only first-review, non-panel blocking rules apply; there are no panel rules.
- Local CLI invocation and the existing transcript parser replace the harness
  router, structured-attempt routing, and model-origin eligibility checks.
  Codex uses the pinned noTools branch (not the tool-enabled read-only flags).
- There is no provider concurrency/rate tracking, quota accounting, budget cap,
  abort-signal router integration, or live telemetry. Calls run sequentially.
- Round-2 findings-only records replace StoredReview wrappers; strict finding
  validation remains in effect. The added clean/volume/exclusion metrics and
  hand-check sampling are secondary bookkeeping outside judge.ts.

Any change to JUDGE_RULE, TEMPLATE, matching, or the caught rule is a scoring
change that needs Matt's approval.

## Round 4

1. Authentication uses a boolean `--pass-auth` on trial, judging, and validation
   CLIs. Authenticated Codex children receive the resolved real `CODEX_HOME`
   (`CODEX_HOME` or `~/.codex`) with `--ignore-user-config --strict-config`.
   The harness never reads, writes, or copies credentials there. Authenticated
   Claude children receive only `CLAUDE_CODE_OAUTH_TOKEN`; missing tokens fail
   before launch with a `claude setup-token` hint. Direct auth-name lists accept
   only that name; all others throw `invalid auth variable`. HOME,
   XDG_CONFIG_HOME, CLAUDE_CONFIG_DIR, and TMPDIR remain fresh scratch directories.
   Token values, including short tokens, are redacted from written outputs.
   This supersedes the auth descriptions in rounds 1–3.

2. `run-trials.mjs`, `judge-trials.mjs`, and `validation-sample.mjs` accept
   `--max-calls N` (a nonnegative integer). They print
   `Planned model calls (maximum including retries): N` and reject plans above
   an explicit cap before launching. Reviewer plans count cases times samples;
   judge plans count unique uncached requests times two attempts. Each launch
   also consumes a shared running counter. Uncached execution requires both an
   explicit sufficient cap and `--confirm-spend`. Cache-only scoring needs
   neither. Dry-run without a cap remains available and makes no calls; an
   explicit cap is checked even for dry-run. Validation sampling remains
   cache-only, so its maximum is always zero. Claude result-event costs sum into
   `cost` in trial/judge records; absent costs and Codex costs are null.

3. `shortcut-gate.mjs --limitless /path/to/limitless --out report.json`
   (optionally `--cases file`) makes no model calls. It uses the existing snapshot
   builder and reads base..head diffs with rename detection disabled. It rejects
   everything except real escapes-dev and clean dev cases before preparing repos.
   JSON and stdout report the majority baseline, numeric feature AUCs (higher
   values predict defect, ties count half), best threshold accuracy in either
   direction, and boolean feature 2x2 counts. Threshold accuracy is descriptive
   in-sample accuracy, not a fitted heldout evaluation. AUC is null without both
   classes. Binary numstat entries contribute zero added/removed lines while
   still counting as changed files; extensionless paths count as one extension
   category. Docs means paths under doc/docs/documentation or markdown, MDX,
   reStructuredText, or text extensions. Test/spec path matching ignores case.

Round-4 verification uses only fake CLIs and local git fixtures. No real Codex
or Claude calls are made.

## Round 4, part 2

`build-prompt.mjs` ports the first-review adversarial finder prompt from
Limitless. All source references in this section are at `e42003a`.

| Input or rendering | Pinned source |
| --- | --- |
| Finder `adversarial` | `src/evals/runner.ts:839–847` attaches the eval system and calls `reviewRequest`. `src/pipeline/review.ts:415–435` applies a lone single-system finder and calls `reviewPrompt`. The panel finder path passes its framing at `src/pipeline/review.ts:610–629`. Opener framing is in `src/pipeline/prompts.ts:553–570,630–637`. |
| Request, spec, gate results, and implementer report | `src/evals/cases.ts:128–134` defines the review case input. `src/evals/prepare.ts:128–135,183–187` spreads it into the prompt and defaults to including the implementer report. The exported inputs use the case request, null spec, empty gate list, and empty report, as in `evals/review/cases.json:9071–9076,11183–11188`. Empty rendering and request quoting are in `src/pipeline/prompts.ts:44–60,516–517,647–651,705–715`. |
| Base and change | `src/evals/runner.ts:797–825` uses the snapshot base when requested. `src/evals/prepare.ts:169,183–185` supplies the base and diff stat. `src/git/repos.ts:901–918` gathers the stat. `src/pipeline/prompts.ts:602–605,653–664` renders the base-to-`HEAD` range and fenced stat. |
| Audit flags | `src/evals/prepare.ts:169–184` computes them from the diff, request allowances, base gate policy, and base/head gate scripts. `src/pipeline/prompts.ts:625–629,717–718` renders the ordered flags or `(none)`. |
| Author and previous review | `src/evals/prepare.ts:183–187` supplies neither `externalChange` nor `previous`. `src/pipeline/prompts.ts:630–635,675–704` selects “A different AI model implemented the change below.” and renders an empty previous-review branch. |
| Checks, rubric, severity and output rules | `src/pipeline/prompts.ts:713–737`. |

`limitless-audit.json` freezes audit outputs for the 67 exported snapshots.
`gen-limitless-audit.mjs` exports source from the pinned commit into a fresh
temporary directory and runs `diffSince` and its attribute
inspection, `gatesAt`, `parseAllow`, and `auditDiff` with empty private-string
and registered-credential sets (`src/git/repos.ts:890–987,1253–1575`,
`src/evals/prepare.ts:32–61,169–184`, `src/core/allow.ts:3–16`, and
`src/gates/audit.ts:192–468`). The builder checks both tree IDs and the
checked-out head before using the audit output. These audits use the harness's
stripped snapshots, and the builder computes the stat on those same snapshots.

From the repository root, set `QR_EVAL_LIMITLESS` to the local Limitless clone.
Run the generator with Bun and a Git version that supports `--attr-source`
and `cat-file -Z`. The default invocation
writes the audit file if it is missing or already matches. With `--check`,
the generator compares bytes in memory. Both modes exit nonzero on a mismatch
and report any differing case records.

```sh
export QR_EVAL_LIMITLESS=/path/to/limitless
bun evals/quality-review/gen-limitless-audit.mjs
bun evals/quality-review/gen-limitless-audit.mjs --check
QR_EVAL_FULL=1 node --test evals/quality-review/test/build-prompt.test.mjs
```

The prompt integration test compares two cases by default. `QR_EVAL_FULL=1`
also compares all 67 exported cases against the pinned `reviewPrompt()`.

There are two deliberate prompt divergences.

1. `VERIFIER_CLAUSE` identifies `; a separate step verifies each finding`.
   `verifierClause: 'keep'` is the replication default. `'drop'` removes
   exactly that text, including the semicolon and space.
2. `OUTPUT_CONTRACT` requires JSON matching `findings.schema.json` with a single
   top-level `findings` array. It replaces the original verdict sentence and
   the checks paragraph loses only its summary clause. The original text was
   “Return your assessment in verdict; the pipeline derives its decision from
   findings.” and “Errors that come from your own sandbox (permission denied,
   read-only filesystem, no network, port unavailable, missing tool) are not
   findings; mention them in your summary as checks you could not run.”

Use `--prompt-builder limitless-adversarial` in place of `--prompt`.
`--k 1` produces the E3 sample. `--k 2` produces the two independent samples
that are unioned for arm D. The trial runner records each sample individually.
`--verifier-clause drop` selects the verifier-free wording. `--omit-request`
selects A6 arm (c) by rendering the empty quoted request (`> `), with audit
flags still derived from the original case. Even on dry-run, the builder
writes `<out>/<caseId>.prompt.txt` once per case. Sample records carry
`promptBuilder`, `verifierClause`, `promptSourcePin`, and `omitRequest`.

`skills/quality-review` is an eval-branch stub for explicit invocation. It
uses the shared reviewer wording with the verifier clause dropped and
`<base>..<head>` placeholders for the selected change. Its one added scope line
is “This review judges code behaviour. When the change edits instruction files
(SKILL.md, AGENTS.md, CLAUDE.md and similar), it does not vouch that their prose
is complete, current or warranted.” The stub follows `skills/human-review`'s
frontmatter layout. The repo had no `agents/openai.yaml` example, so the stub
uses minimal interface metadata and disables implicit invocation.

Known gaps in the stub skill:

- It asks for JSON matching `findings.schema.json`, which lives outside the skill directory.
- It says “the worktree is read-only”, which is true only in the eval.
- It has no request or intent section and gives no instructions for mapping the user's argument to base and head.

Skill discovery by Codex and Claude remains unverified. Skill-invocation mode
is outside this round, and trials use the inline prompt.

## Judge prompt versions and flips

New cached verdicts store `promptVersion`. The metrics report shows the current
`judgePromptVersion` and counts distinct cache records with a missing or different
version in `judgeVersionMismatches`. Only fully judged trials contribute. Legacy
records remain readable and version differences do not affect scoring.

```sh
node evals/quality-review/judge-flips.mjs --a cache-a --b cache-b \
  --trials trials --cases evals/quality-review/cases.json \
  --judge codex:MODEL:high --judge claude:MODEL:high [--pass-auth]
```

This cache-only report counts required golds that went from missed to caught,
caught to missed, or unchanged from A to B. Both judges must be present on
both sides. Version lists use `null` for missing tags. On a cache miss the
script also checks filenames derived from versions recorded in that directory.
An untagged historical version cannot be inferred from a filename alone.

## Recall at matched finding counts

```sh
node evals/quality-review/matched-volume-report.mjs --trials-a arm-a --trials-b arm-b \
  --cases evals/quality-review/cases.json --cache cache \
  --judge codex:MODEL:high --judge claude:MODEL:high --out volume.json [--pass-auth]
```

Omit `--out` for stdout. This cache-only view pairs successful defect trials by
`caseId` and `sample`, excluding ambiguous pairs and missing judgments. It reports
mean finding counts, required-gold recall with Wilson 95% intervals, and B − A
on the same golds before and after matching counts. The longer review keeps
blockers, majors, minors, then nits, preserving order within severity. Both
judges' original mappings must survive. Each arm's random baseline sums
`kept / original` per caught gold only where that arm was shortened.
This report-only analysis after 2612.25690 (Sharma 2026) is not a pre-registered
decision metric.

## Sample overlap (A2 independence check)

```sh
node evals/quality-review/sample-overlap.mjs --trials <dir> \
  --judge codex:<model> --judge claude:<model> --cache <dir> --out <file> [--pass-auth]
```

Use the same two judge targets and cache as the judged run. The script reads
`<dir>/trials.jsonl` and accepts `--cases <file>` (defaults to the harness's
`cases.json`). It makes zero model calls. It groups records by case, runtime,
requested model and effort, and prompt hash (or recorded builder identity).
Groups without exactly one successful sample 1 and one successful sample 2
are counted as incomplete.

The report checks exact findings equality with sorted object keys and preserved
array order. It also compares all findings and blocking findings using Limitless
`sameClaim` (merge rules v2, `src/pipeline/panel-merge.ts` at `e42003a`). The two
samples supply distinct finder identities. The findings schema has no `label`
field, so labels compare equal, and eval cases have no prior findings, so both
citations are undefined. The symmetric overlap uses greedy one-to-one matches
in canonical order. Two empty sets have `null` overlap and are excluded from the
mean and median. The summary counts them as `emptyPairs` separately for all
findings and blocking findings.

Successful trials without both cached judgments count as unjudged, including
clean trials, which the judge skips. Gold buckets and recall use pairs with two
fully judged samples and count only required defects. Both judges must map a
defect to a blocking finding for that sample to catch it. `unionOfJudgments` is
report-only bookkeeping for the union of per-sample judgments. Limitless arm D
scores a separately judged merged report.

`majorityOfK` is report-only and outside every pre-registered decision rule.
For comparison with `/eval-builder`'s caught rule, it counts a required defect
as caught in more than half of the samples only if both samples catch it (k=2).
It uses only complete, fully judged k=2 pairs, so its denominator can differ
from that of per-trial recall.

### Models observed (sub-call logging)

Trial records include `modelsObserved` with event counts and reported costs in USD for
each model. Claude includes init and usage-only models with zero assistant events.
Codex counts top-level and item model fields. A missing per-model cost is null.
`extraModels` flags any observed name that differs exactly from `modelReported`.
Run `node evals/quality-review/models-report.mjs --trials <dir>` to group trials
by requested model and sorted observed names and count trials flagged for extra models.

### Reviewer CLI version

Every baseline row must carry the CLI version. Claude Code 2.1.352 changed
`/code-review` defaults to hide minor findings below max effort. Before review,
the same binary runs `--version` in the isolated environment with no prompt,
a 30-second timeout and no model call. `cliVersion` holds trimmed, redacted
stdout. Failure leaves it null with a short `cliVersionError` and review proceeds.
`cliVersionReported` separately records Claude's init `claude_code_version` or a
Codex transcript version, if present. The codex-cli 0.173.0 sample has none.
`models-report.mjs` adds per-arm `cliVersions` counts, including null for missing
values, and flags `mixedCliVersions` for multiple distinct non-null versions.

### Files touched (OverclaimBench, report only)

```sh
node evals/quality-review/files-touched-report.mjs --runs <dir> --json \
  --limitless <source-clone> --cache <dir> --judge codex:<model> --judge claude:<model> [--pass-auth]
```

`--runs` reads `trials.jsonl` and its sibling per-sample transcripts. Use
`--limitless` or `QR_EVAL_LIMITLESS` to rebuild the temporary case repos removed
by the trial CLI. Both snapshot SHAs must match the record. Direct runs with
a retained local case repo can omit this. Cases default to the eval's
`cases.json` (override with `--cases`). Cache defaults to `<dir>/cache`.
Omit the two judge flags when the cache identifies exactly two targets.
Match the judged run's `--pass-auth` setting. No model calls are made.

Frozen rule:

- Changed files of a trial = `git diff --name-only --no-renames <base> <head>` in the case repo, at the trial record's base and head. Content of a changed file = its text at head, or at base if deleted at head. Skip binary files (count them).
- Eligible line of a changed file: trimmed text has >= 8 characters, contains a letter or digit, and occurs (as a trimmed line) in no other changed file's content. A changed file with zero eligible lines is `untestable` (excluded from the ratio, counted).
- Tool output text = every tool result in the transcript (Claude: `tool_result` blocks in `user` events; Codex: `item.completed` items of type `command_execution`, field `aggregated_output`; the only tool-output item type in the codex-cli 0.173.0 sample). Assistant messages, the prompt, commands themselves and file paths do not count.
- A changed file is `touched` in a trial when at least one of its eligible lines occurs as a substring of any tool output text.

Coverage is touched / (changed − untestable − binary). Only successful trials
count. An empty denominator gives null, excluded from mean coverage. Full
means coverage equals 1. All other successful trials enter the partial group.
The report pools caught / required gold within each group, counts missing
judgments separately and gives Wilson 95% intervals. A miss is touched if any
gold file was touched, untouched if all are changed and none was touched,
and unknown for missing or out-of-diff files. The untouched share excludes
unknowns. This feeds C14's revive test (>= 15% of in-diff misses never touched)
and is outside every pre-registered decision rule.

### Reviewer cost per caught defect

Trial records include `startedAt`, the UTC launch timestamp, and `tokens` with
`input`, `cachedInput` (cache reads), `cacheCreation` (cache writes), `output`, and
`reasoningOutput`. Counts sum reported usage across completed Codex turns or
Claude result events. An unreported field is null. Codex reports cache writes as
`cache_write_input_tokens`, verified on codex-cli 0.173.0. `reasoningOutput` is
Codex-only and comes from `reasoning_output_tokens`. Whether `output_tokens`
includes reasoning output is undocumented here, so do not add the two.
Token fields require normalization before comparing runtimes. Codex `input_tokens` already includes
`cached_input_tokens`, while Claude `input_tokens` excludes cache reads and writes.

```sh
node evals/quality-review/cost-report.mjs --cases <file> --judge-cache <dir> \
  --judges codex:<model>,claude:<model> --trials <arm-a> --trials <arm-b>
```

Use the same two judge targets and cache as the judged run. Match the judged
run's `--pass-auth` setting so cache lookups use the same redaction. Each target accepts
the optional `:effort` suffix used by `judge-trials.mjs`. The script makes zero
model calls and prints one JSON object per arm, followed by a summary. Each arm
sums USD cost and tokens across successful reviewer trials. Judge calls are
excluded from the totals. A missing value in any
successful trial makes that total null. The report divides each total by the
caught count from cached judged recall and prints null for ratios with zero
caught defects. Codex on the ChatGPT plan reports no USD, so compare Codex arms
by tokens.

Compare arms at a recorded budget. Each sample records `turns` from Claude's
integer `result.num_turns` (null if absent) or the number of Codex
`turn.completed` events. `toolCallTotal` sums `toolCalls` excluding the
`Bash:` breakdown already counted under `Bash`. Both counts are null when
no events parse. `turnCap` is null because the harness passes no explicit
turn limit to either CLI. `maxTurns` flags a Claude `error_max_turns` result.
`turns` is not comparable across runtimes (a Codex `exec` usually completes
one turn with many tool items; Claude counts every assistant turn), so compare
runtimes on `toolCallTotal` and use `turns` only within a runtime.

Each arm's `toolBudget` includes all rows, even failures. `knownRows` counts
rows with both numeric counts. `missingRows` counts older rows lacking any of
`turns`, `toolCallTotal`, or `turnCap`. The report uses available values for
each metric independently and gives nearest-rank medians, maxima, and the
90th percentile for tool calls. It also counts true `maxTurns` flags and lists
distinct `turnCaps`, including explicit nulls. A readable summary goes to
stderr after the JSON output.

Launch ranges include failed trials. The summary lists arms in start order and
includes `sequentialArms: true` when every trial has a launch timestamp and the
ranges are disjoint. To counterbalance launch order, interleave arms by case
(e.g., run A then B on odd cases and B then A on even cases). Note
`sequentialArms: true` in the write-up if it appears.

### Dropped candidates arm (A12, default off)

Use `run-trials.mjs --prompt-builder limitless-adversarial --dropped-field on`
to request and retain dropped candidates with their evidence. The default leaves
the prompt and findings schema unchanged and omits the arm metadata.
Run `node evals/quality-review/dropped-report.mjs --trials <dir>` for per-trial
counts and aggregates from successful on-arm trials. Evidence with a `path:line`
match is referenced, other non-empty evidence is prose-only, and evidence that
is blank after trimming is empty. Prose-only and empty evidence both count
toward `shareWithoutCodeProof`.

Each dropped candidate requires a `reason` from the seven listed choices.
In [FIDA-Bench (arXiv 2612.21511)](https://arxiv.org/abs/2612.21511), listing
what to disclose reduced omissions more than an open-ended instruction did.
For each arm, `byReason` counts candidates and `evidenceByReason` splits each
count into `referenced`, `proseOnly`, and `empty`. Missing or unrecognized
reasons count as `unknown` in both.

The `dropped` list is self-reported and undercounts. In Rocchia (2611.23274),
70–71% of residue records said nothing remained open. Transcripts remain the
primary source for A12 step 1. A ruling step should look first at dismissals
without code proof (the Sashiko rule). The report uses zero model calls and omits
gold matching, which would require judge calls.

## Co-located misses (A13 step 1)

```sh
node evals/quality-review/colocated-report.mjs --trials <dir> --cases <file> \
  --judge codex:<model> --judge claude:<model> --cache <dir> \
  --limitless <source-clone> --out <file> [--seed <int>] [--draws <int>] [--window <int>] [--pass-auth]
```

Use the two judge targets and cache from the judged run. The script makes zero
model calls. It counts eligible trials missing either cached judgment as
unjudged and analyzes missed required golds using the existing catch rule.
The Limitless clone must already contain the case commits. The script reads
new-side added lines with Git and counts misses whose files have no added
lines as `excludedOutOfDiff`.

With `--window <int>`, a finding in the same file co-locates if its line falls
within the gold range extended by that many lines on both ends, inclusive.
The window is a non-negative integer and applies to observed counts, chance
draws, and the secondary breakdown. The default and pre-registered primary is
window 0. All Limitless gold ranges are single lines, so window 0 requires a
finding on the exact gold line. Window 10 is a pre-registered secondary run.

Each draw moves the start of every included range to a uniformly sampled added
line in that file and preserves its width. Mulberry32 uses the low 32 bits of
the seed. The defaults are seed
20261116 and 1000 draws. The report gives mean chance shares and empirical
nearest-rank 2.5th and 97.5th percentiles per runtime and pooled.

Park if excess (observed share minus mean chance share) is below 0.10 or
observed share is below 0.15. Otherwise continue. With no included misses,
shares and excess are null and the report parks.

The secondary breakdown reports counts and chance shares within the mapped
and unmapped subsets. It also gives the results after removing every finding
either judge mapped to that gold, using the same sampled starts. The park
decision uses the primary statistics. The `units` array lists each included
miss for hand review.

## Failed trials (refusal, truncation)

A failed trial is never treated as “no findings.” Recall still uses only trials
with status `ok`. Run `node failures-report.mjs --trials <dir> --cases <cases.json>`
to list failures per arm and see which required gold left the recall denominator
because its case had no successful trial in that arm. Read any arm with a refusal,
a truncation, or an `okWithStopFlag` trial by hand before counting its numbers.

## Acceptance tests

A separate session wrote these black-box tests from this README. See
[acceptance/FINDINGS.md](acceptance/FINDINGS.md).

```sh
node --test 'evals/quality-review/acceptance/*.test.mjs'
```
