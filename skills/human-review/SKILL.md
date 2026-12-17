---
name: human-review
description: Turn a branch, pull request, commit range, or uncommitted work into one self-contained HTML review page (annotated diffs, before/after wireframes, data-model and API summaries, diagrams, a suggested reading order, and a comment-and-verdict loop) so a person can understand and review the change in minutes instead of half an hour. Use when the user asks to review, recap, walk through, explain, or summarize a change, PR, or branch for a human, or runs /human-review.
argument-hint: "[PR number | base..head | branch]"
---

# Human review

You turn a code change into a page a reviewer can read in a few minutes. The
page leads with the shape of the change (what users see, what contracts moved,
where the risk is) and only then drops into annotated diffs. Everything ships
as **one HTML file** with no server, account, or network access. The renderer,
syntax highlighter, diagram library, and fonts are bundled in this skill.

Your job has two halves:

1. **Mechanics.** The bundled CLI reads git and builds the page. Diffs are
   pulled from git by the build, never retyped by you, so the code on the page
   is true by construction.
2. **Editorial judgment.** You write `recap.json`: the title, the risk read, the
   reading order, the visuals, and a few sharp annotations. This is the part
   that turns a 30-minute review into a 3-minute one, and where you spend your
   effort.

The CLI is `scripts/human-review.mjs`, a single script with no dependencies. It
runs the same under **Bun or Node 18+**: use whichever is installed (check with
`command -v bun node`). The commands below show `node`; with Bun, write `bun` in
its place. There's no npm install step. If `${CLAUDE_SKILL_DIR}` isn't expanded in your environment, use
the directory that contains this `SKILL.md`.

## Workflow

### 1. Decide the scope

Map the user's argument to `collect` flags:

| User says | Flags |
| --- | --- |
| nothing | (none): current branch vs. the default branch's merge-base, **plus** uncommitted and untracked changes |
| a PR number, `#123`, or PR URL | `--pr 123` (uses the GitHub CLI `gh`) |
| `main..feature`, `abc123..def456` | `--base main --head feature` |
| a branch name | `--head that-branch` |
| "just my uncommitted changes" | `--base HEAD` |
| "the last commit" | `--base HEAD~1 --no-uncommitted` |

When you're invoked after doing work in this conversation, the scope is the
**whole work unit**: everything this thread changed (the original
implementation, later fixes, tests, docs), not just the last edit. Exclude
unrelated changes that were already in the tree before the thread started; if
you can't tell them apart, say what you assumed.

### 2. Collect

```bash
node "${CLAUDE_SKILL_DIR}/scripts/human-review.mjs" collect [flags]
```

It prints the file list and writes three files to `<repo>/.human-review/<branch>/`
(that folder is added to `.git/info/exclude` so it never gets committed):

- `review.txt`: the diff with **old and new line numbers on every line**. Read it.
- `diff.json`: the machine form the build uses. Don't edit it.
- `recap.json`: a skeleton with every changed file pre-listed. You fill it in.

If `recap.json` already exists from an earlier run of *this* change, `collect`
leaves it alone. Update it rather than starting over. If it describes a
different change (or you didn't write it and it doesn't match the diff), move it
aside and write a fresh one.

### 3. Read the change

Read all of `review.txt` (in chunks if it's long). Generated files and
mechanical ones (renamed with identical contents, or only moved or re-indented
lines) are summarized with their proof instead of printed, and a line that only
moved is marked `⟵ moved from <file>:<line>`. A hunk that touches access control,
authentication, SQL, deserialization, crypto, or a shell or `eval` call may carry
a line like `⚑ check this for security (line 42): …`. The page shows the same
question to the reviewer at that line. Look at the spot yourself (see "Security
cues" below). The header of `review.txt` also lists **signals**: facts the CLI computed from
the diff, git history and file paths (see "Signals" below; read it before you choose
`risk.level`), and a **blast radius**: for each function or type the change
defines, edits, or removes, where its name appears elsewhere at head (see
"Blast radius" below). Open surrounding source when a hunk doesn't make sense
on its own: callers, types, the rest of a component. Read the commit messages
and the PR description (`--pr` includes it in `diff.json`).

While reading, keep a short inventory. This is your raw material:

- **Surfaces:** routes, screens, components, popovers and dialogs, empty, error,
  and loading states, role- or permission-dependent UI.
- **Contracts:** schema and migrations, API routes and payloads, events,
  config, public functions and types, CLI flags.
- **Behavior:** what now happens differently at runtime, including the
  failure paths.
- **Risk:** anything that could break, leak, lose data, or surprise a user;
  anything irreversible; anything you aren't sure about.
- **Evidence:** tests added or changed, and what you actually ran.
- **Vocabulary:** words a reviewer new to this code wouldn't know: internal
  names (modules, roles, flags), domain terms, and abbreviations. Note what
  each one means as you learn it; you'll need it for `background` and `terms`.

One full pass is enough. Write from your notes rather than reading the whole
diff again. The precision check (below) sends you back only to the lines each
claim rests on.

### 4. Write `recap.json`

**Read `references/format.md` first.** It is the schema for every field and
block. For any UI change, also read `references/wireframes.md`. For
architecture or flow diagrams, read `references/diagrams.md`.
`references/example-recap.json` is a complete, strong recap of a mid-sized
feature (UI, schema, API, permissions). Read it once to calibrate the tone: plain
words, short sentences, and project terms explained.

What to write, and how, is covered in "Writing for a reviewer" below.

When the draft is done, do the **precision check** (below) before you build.

### 5. Build

```bash
node "${CLAUDE_SKILL_DIR}/scripts/human-review.mjs" build <dir>
```

Add `--open` to open the page in the user's default browser, but only when the
user is at this machine. Leave it off in a CI, SSH, or other remote session. The
CLI also skips opening when it detects one of those, and prints the path instead.

Use `build <dir> --check` to validate without writing the page while you
iterate. The build validates `recap.json` against the real diff. Errors name
the JSON path and the fix: an annotation on a line that isn't in the diff, a file that
isn't in the change, an unknown block type, a bad screenshot path. Fix every
error. Read the warnings and fix them unless you have a reason not to. That
includes the readability warnings (long sentences, too many code names in one
sentence, an abbreviation nobody defined, a term in `terms` that the prose never
uses): rewrite the sentence rather than trimming a word to get under the limit.
The output is `<dir>/review.html`.

If the build says the code moved since `collect`, run `collect` again, then
rebuild. Never hand over a stale review.

### 6. Look at it

This is your own check, separate from `--open`. If you have any way to render a
page (a browser pane, a headless browser, a screenshot tool), open `review.html`
with it and check it once. Check that
wireframes aren't cramped or overlapping, that diagrams render, and that notes
sit on the lines they describe. Do one fix-and-rebuild pass, not an open-ended
polish loop. If you have no way to render a page, a clean `build` is your check;
say in the handoff that you didn't look at it.

The page never needs a server: it loads nothing from the network, so the reader
opens the file as is. If your own browser can't open `file://` URLs, you may
serve the folder on localhost just for this look. Call it a temporary preview
for your check, never a "review server", so the user doesn't think the page
depends on it. Stop it when you're done looking.

### 7. Hand off

Reply with:

- the path to `review.html` (it's already open if you passed `--open`). It is
  one self-contained file: the user can send it to anyone, who opens it
  straight from disk with no server or network,
- two or three sentences: what changed, the risk level, and the one or two
  places the reviewer should look first,
- a note that they can comment on any line or block, pick a verdict, and press
  **Copy feedback for the agent** to send it back to you.

Don't paste the recap content into chat. The page is the deliverable.

## Writing for a reviewer

A reviewer opens the page with four questions. Answer them in this order, and
answer each one only once:

1. **What is this?** Covered by `title`, `brief`, `background`, and `summary`.
2. **Should I worry?** Covered by `risk` and `focus`.
3. **What does it look like, and what contracts moved?** Covered by `sections`:
   wireframes, screenshots, data model, API, diagrams.
4. **Show me the code that matters.** Covered by `keyChanges` (annotated diffs),
   `concerns` (every file, grouped by what it does), and `files` (triage).

`ask` and `tests` sit near the top: what you need from the reviewer, and what the
tests do and don't cover. `questions` and `checks` close the loop: what you need
answered, what you already verified, and what they should try themselves.
`notExamined` is what you didn't look at.

**The reviewer reads before they see your conclusions.** Research on
AI-assisted review found that showing an AI's conclusions first makes reviewers
fixate on what it flagged and miss the rest. So the page holds back your
*findings* until the reviewer has viewed that file or asks to see them:

- **Held back:** `risk` (the level *and* its `why`); `risk`, `question`, and
  `praise` annotations; `risk`, `security`, and `question` callouts; and
  `notExamined`, which opens only when every file has been viewed (or on "Show
  all").
- **Always visible:** everything else: `title`, `brief`, `background`, `terms`, `ask`, `summary`,
  `focus`, `tests`, sections (wireframes, diagrams, captions, API and states
  notes), `note`, `decision`, `breaking`, and `perf` callouts, `note` and
  `decision` annotations, key-change summaries, concern and file notes,
  `questions`, `checks`, and the CLI's security cues (a fixed question computed
  from the diff, not your opinion).

If every changed file is mechanical or generated, there is nothing to read
first, so nothing is held back.

Write the visible parts **descriptively**: what changed, how it works, where to
look. Put what you *concluded* (bugs, sharp edges, doubts) only in the held-back
fields. A visible caption that says "choosing Never still produces a 7-day
link" gives the finding away; "the Expires menu offers 1 day, 7 days, 30 days,
and Never" doesn't. Two more of the same kind:

- `background` describes the system as it was *before* the change. It never
  hints at what the change gets wrong.
- A `terms` entry gives what a word is *meant* to mean ("a link that hasn't
  been revoked and hasn't expired"). Don't define it by what buggy code
  actually does.

### Write for someone new to this code

Assume the reviewer is a capable engineer who has never opened this part of the
repo and has just switched over from other work. Dense, insider prose is the
main reason a page like this is hard to read. For every field:

- **Say what a thing does before what it's called.** Write "the server keeps only
  a hash of the token (`token_hash`)", not "`token_hash` is SHA-256'd".
  Backticks are for names the reader will look for in the code, not for every
  noun.
- **Define project words.** That means internal names (modules, roles, flags),
  domain terms, and any abbreviation an engineer outside the team might not
  know. Explain each one in place the first time, or put it in `terms`. Prefer
  everyday words to insider shorthand: "turns the link off" over "soft-revokes",
  "checks" over "gates", "looks up" over "resolves".
- **One idea per sentence.** Aim for under 20 words. Split a sentence that
  joins two facts with a semicolon or a dash.
- **Two code names per sentence is plenty.** Three starts to turn a sentence
  into a puzzle, and the build warns at four.
- **Effect before mechanism.** Say what changes for a user or a caller, then
  how.
- **Make the top of the page stand alone.** `brief`, `background`, `ask`,
  `summary`, and `risk.why` are read before any code. Don't lean on a name the
  page only explains further down; say it in words there, or define it in
  `terms`. If the change exists to work around something (a browser limit, a
  vendor bug), say what that something is in one clause.
- **Full sentences, not telegraph.** "Owners only." is fine as a file note.
  "Gate `canShare` not `canEdit`; editors 403" is not.

Before and after, the same annotation:

> `req.body.ttlDays ?? 7` turns an explicit `null` (the popover's *Never*) into 7.

> **Title:** *Never* becomes 7 days. **Text:** `req.body.ttlDays ?? 7`
> replaces `null` with 7, and `null` is what the popover sends for *Never*.

`references/example-recap.json` is written this way. Match it.

### The fields that carry the most weight

- **`title`**: under 70 characters of plain text (backticks for code are
  fine), and it names the outcome, not the activity.
  "Read-only share links for project boards", not "Add share link feature".
- **`brief`**: one to three sentences in plain language that a product person
  could follow. What changed for whom, and the one mechanism that matters.
- **`background`**: two to four plain sentences, shown under the brief as
  "Before this change". Say what this part of the system does today and how
  its pieces fit together: what a reviewer would need to hear from a teammate
  before reading the diff. Describe, don't evaluate, and don't restate the
  change. Skip it only for a change so small or so self-explanatory that it
  needs no setup.
- **`terms`**: three to eight words from your vocabulary notes that the page
  uses and a newcomer would trip on, each as
  `{ "term": "live link", "means": "A link that hasn't been revoked or expired." }`.
  The page lists them under the background and underlines each one where
  it's first used in a section; hovering or tapping shows the meaning. Write
  `term` the way the prose writes it: either one code name in backticks
  (`` "`canShare`" ``) or plain words ("live link"), never a mix like
  `` "`beforeRetry` hook" ``. Keep `means` to one plain sentence. Don't list words every engineer knows,
  and leave out a word the page explains where it uses it.
- **`risk`**: `low`, `medium`, or `high`, plus one line of why. Calibrate
  honestly. A refactor with full test coverage is `low`. A new unauthenticated
  route, a data migration, or auth or billing logic is at least `medium`. If
  you found a real bug, say so here.
- **`summary`**: two to five bullets of *what changed*, each one a fact a
  reviewer would otherwise have to dig out. No "this PR…" throat-clearing.
- **`ask`**: one to three lines on the *kind of feedback you want*, shown under
  the brief as "What I need from you". Name a decision ("Decide whether public
  links may never expire"), a second opinion on one area ("Check the lock order in
  `queue.ts`; I couldn't test it under load"), or the depth that fits ("A skim
  is enough: a rename plus tests"). Describe what you want; don't state what you
  found. Don't repeat a `questions` item here; if you have questions, `ask` can
  just say so ("Answer the two policy questions below").
- **`focus`**: the suggested reading order, three to six stops. Each stop is a
  short title, a why ("check how…", "this is where…"), and a `ref` to
  `path:line` or `#block-id`. This is the most valuable thing on the page. Put
  the riskiest or most consequential thing first. Name the *area and what to
  check*, not your verdict or any mechanism that implies a flaw: "How the
  `ttlDays` default is chosen", not "Expiry default swallows Never" and not
  "which lines are skipped before matching". The verdict goes in a `risk` annotation, which the
  reviewer sees after their own look.
- **`concerns`**: every changed file, grouped by **what it does together**, in
  reading order. A concern is a named slice of the change ("Token storage and
  lookup", "Share popover", "Migration") with a one-line `why`, and its files in
  the order to read them: types, schema, and interfaces first, then the code
  that uses them, with **each test right after the code it tests**. Don't group
  by layer (Server, Web, Tests): research on review ordering finds that keeping
  related parts together is what helps, and reviewers rate orders with no
  visible logic among the worst. `collect` writes a rough starting set (each
  file with its tests, grouped by directory); expect to rename, merge, and
  reorder it. The build warns when a test lands in a different concern than its
  code. Edge cases:
  - A test that exercises several files goes after the last of them, in the
    concern of the code it mainly tests. Type-level tests (`test-d/`, `*.test-d.ts`)
    go with the API they check.
  - A file that serves several concerns goes in its main one; say what else it
    touches in its `files` note (and use several key-change tabs, below).
  - No tests? That's fine: say so in `checks` rather than inventing a concern.

  `focus` and `concerns` are two different orders. `focus` is *where to
  start*: a few stops, riskiest first. `concerns` is the complete order for
  everything, and the All files list follows it.
- **`files`**: a `review` level for each file, and a short `note` for anything
  non-obvious:
  - `careful`: logic, security, data, or contracts. Read every line.
  - `skim`: straightforward or presentational. Glance at it.

  There is no "skip". Files the diff *proves* need no reading are tiered
  automatically, with the proof shown: **mechanical** (renamed with identical
  contents, or every changed line is an existing line moved or re-indented) and
  **generated** (lockfiles, snapshots, build output, `linguist-generated`).
  Leave them out of `files` and `concerns`. You can raise one to `careful` or
  `skim` if it matters (a lockfile bump that pulls in a new major version), but
  you can't mark anything as needing less attention than `skim`. Accurate
  triage is how a 40-file PR becomes a 6-file read, without hiding real code.
- **`tests`**: `covers` and `doesNotCover`, each a short list of facts a reviewer
  can check against the test files: "Tests create, list, and revoke a link
  through the real handlers" and "No test sends an expired token". These are
  always visible, so keep them to what the tests do. `doesNotCover` is for
  plain gaps you have *not* already turned into a finding: if the missing test
  points at a bug or doubt you hold back as a `risk` or `question` annotation,
  leave it out of `tests` entirely. If there are no tests, write
  `"doesNotCover": ["No tests were added or changed"]`.
- **`notExamined`**: what you did not look at or could not run: callers outside
  the diff, a migration on real data, behavior under load, the UI in a browser.
  Be concrete ("ran no tests" and "didn't run the app" belong here). The page shows it only after the reviewer's pass, under "Before
  you sign off", next to an "Anything else?" box. Leave it empty only if you
  really looked at everything the change touches.

### Annotations

Annotations are the margin notes on `keyChanges` diffs. They make the code
legible.

- Put **two to five per file**, on the load-bearing lines. Don't annotate every
  hunk.
- Say what the reader can't see at a glance: *why* a line exists, what it
  guards against, what breaks if it's wrong, or what it interacts with
  elsewhere. Never restate the code ("increments the counter").
- Pick the `kind` honestly. Each kind gets its own color:
  - `risk`: a bug, a sharp edge, or a missing check. Be specific about the
    failure and suggest the fix. *Held back until the reviewer's own pass.*
  - `question`: you aren't sure. Don't guess silently. *Held back.*
  - `decision`: a deliberate tradeoff the reviewer should agree with, visible
    from the start. Behavior that surprises you, or that you can't tell is
    intended, is a held-back `question` instead.
  - `note`: context: what the line is for, what it interacts with.
  - `praise`: use sparingly, for something genuinely worth copying. *Held back.*

  Notes and decisions explain the code and are always visible, so they mustn't
  smuggle in a verdict ("this is wrong because…" belongs in a `risk`).
- When a note needs more than one sentence, give it a short `title` that states
  the point ("*Never* becomes 7 days"). The text then carries the detail.
- Use `"to"` for multi-line spans, and `"side": "old"` for a removed line,
  numbered from the OLD column of `review.txt`.
- Line numbers come from `review.txt`. The build rejects any line that isn't in
  the diff and tells you which ranges are valid.

### Security cues

When a hunk's added lines touch access control, authentication, SQL built from
strings, deserialization, crypto (including weak hashes and `Math.random` for
tokens), TLS verification switched off, relaxed cookie flags, or a shell or
`eval` call (or a removed line mentions a check), `collect` marks one line in it
and the page asks one specific question there: "Is `canShare` applied on every
path that reaches this code?" Cues are rare (one per hunk, two per file, five per
change) and fixed. You can't edit or silence them, and the PR text can't either.
Tests, docs, JSON, lockfiles, generated files, and moved lines are skipped. For
each `⚑` in `review.txt`:

- Read the code around it and answer the question for yourself.
- If you find a real problem, add a `risk` annotation on that line saying what
  breaks and how to fix it. Don't copy the cue's wording.
- If it's fine, say nothing. Don't annotate to say "this is OK".
- If the line plainly isn't the code the cue assumes (a string in a data file, a
  word list or table of patterns), a visible `note` annotation that says what the
  line *is* ("A list of path words the signals match on") is fine. Describe it; don't rule on safety.
- A cue on a file you left out of `keyChanges` still shows in All files. You
  don't need to promote the file.
- A security issue the scan missed still gets a `risk` annotation or a
  `security` callout (both held back).

### Signals

The page shows a short "From git" list under the title, and `review.txt` lists the
same rows in its header. They're computed by `collect` from the diff, git history
and file paths, never from the PR title or description or from the commit messages
under review, so what the author wrote can't steer them. Each row has a tag:
**verified** (the diff, git history or paths; history rows show the command that reproduces
them) or **author text** (counted from git but classified by earlier commit
wording, such as "fix-style commits"). They cover: an author with no earlier
commits to some of the changed files, files mostly written by someone else, files
with repeated recent fixes, changes spread across many directories, paths named
for auth, secrets, money, migrations, or deploy, source changes with no test
file, and existing test files with lines removed or rewritten. A row appears
only when it says something, and there is no score.

- You can't edit them, and there's no recap field for them. Don't restate them.
- Use them to calibrate `risk.level` and the order of `focus`: a first-time
  author in a path named for auth deserves a closer look than the same diff
  from the file's owner. A signal may lift the level by one step above what the
  diff alone suggests (low to medium), but it can't take a small diff to `high`
  by itself. In `risk.why`, mention a signal only to say what it means for this
  diff or to say you disagree with it; don't just repeat it. `risk.why` is held
  back until the reviewer's pass is done, which is the right place for a
  disagreement: it's your conclusion.
- A "path names suggest…" row is a name match only, not a finding about the code.
- Open the hunks in each listed existing test file. If an assertion, expected
  value, or fixture got looser or was removed, raise it as a `focus` stop or a
  check and say whether the request asked for it. Quote the before and after
  lines before calling a changed test "weakened".
- Your own `risk.why` is shown tagged **inference**.
- History signals are left out, with a note, on a shallow clone or when history can't be
  read in time. Don't fill the gap by guessing.

### Blast radius

For JavaScript, TypeScript, Python, Go, and Ruby, `collect` finds the top-level
functions and types, and the public methods of classes, that the change adds
(`new`), removes, changes the declaration line of (`signature-changed`), or
edits inside (`body-changed`; edits to comments alone don't count), and
searches the repo at head for each name (`git grep -w`). The page shows a "Blast
radius" section after Key changes: for each name, the lines outside the diff
that mention it (in other files, or in unchanged parts of a changed file, with
the line text), comment and doc lines that still name it, how many test files mention it, a note
when the name is defined twice or is too common to mean much, and which changed
functions no test file names. It's a text search, so it says "mentioned", not
"called". Short and generic names (`get`, `render`, `parse`) are skipped. You
can't edit it.

"Often changed together" uses MergeAtlas-style co-change. For each changed path, it checks up to 200 commits, skips commits touching more than 50 files, and shows up to 10 partners that appear in at least 3 and 30% of the remaining commits.
Treat it as history. It never establishes a call or dependency.
Open partners that hold the same rule, value, string, or config and check whether they needed the same change.
Never write that a partner "is affected" without opening it and quoting the line.

- Use it to decide what to read **outside** the diff. Open the mentions that
  matter, especially for a `removed` name that's still mentioned or a
  `signature changed` function mentioned in files this change didn't touch.
- Before you write a `risk` annotation from it, open the line and confirm it's
  the same symbol and not a same-named one.
- To show the reviewer a caller, use a `code` block. It can show any file at
  head, with annotations. Put it in `keyChanges` right after the changed file,
  or in a section. A held-back annotation on a file outside the diff opens when
  the reviewer finishes the pass (or chooses "Show all"), since there's no file
  for them to mark Viewed.
- The section is visible from the start, so a removed function that's still
  named elsewhere is already in front of the reviewer. Don't echo it in visible
  fields; your analysis of it goes in a `risk` annotation.
- Don't restate the list in prose. Point a `focus` stop at `#blast-radius` only
  if the outside callers are where the review should go.

### Key changes

`keyChanges` holds **three to eight** files that carry the change, ordered the
way the reviewer should read them. Each one gets a one-sentence `summary` (what
the file's change does and why) and its annotations. Narrow a long file to the
relevant hunks with `"lines": [start, end]` (new-file numbers). The reviewer can
still expand the rest. Every file is also in **All files** at the bottom, so
you don't need a tab for each one. A big file that changed for several reasons
can appear in several tabs: give each a `label` and narrow it with `hunks` or
`lines`. A `path:line` ref opens the tab that shows that line.

### Visuals: match the change to the block

| The diff changes… | Show it with |
| --- | --- |
| Rendered UI: layout, controls, states, copy, navigation | **Required:** `wireframe` blocks in a `compare` (Before / After), or `screenshot` blocks if you can run the app. Show the entry point, the opened surface, and the resulting state. |
| Who can do what (roles, flags, plans) | `states` matrix, with changed cells marked by `was` |
| Database schema or migrations | `dataModel` with per-field `change` and `was` |
| HTTP, RPC, or GraphQL endpoints, or events | `api`, with real example payloads |
| Library or SDK surface: new options, exported functions, types, error classes | `markdown` table of options (name, type, default, effect); `code` blocks of the new signatures or types, annotated; `compare` of before/after usage as fenced code in `markdown` |
| Control flow, request lifecycle, or sequence | `mermaid` (`sequenceDiagram` or `flowchart`) |
| Architecture, or module boundaries moving | `diagram` with before/after panels (see `references/diagrams.md`) |
| A compatibility or migration concern, or a decision | `callout` (`breaking`, `risk`, `decision`, `security`, `perf`, `note`) |
| Unchanged code the reader needs for context | `code` block (any file at head, with annotations) |

Rules for visuals:

- **Before/after is the default comparison.** Use `compare` for anything that
  has a before. Use after-only when the before is just absence.
- **UI changes always get a picture.** Prose and diffs don't substitute for one.
  Screenshots from actually running the app are the best evidence; wireframes
  are the fallback. Say in the caption when a wireframe's layout is inferred.
- **Ground every visual in the diff.** Use the real labels, field names, routes,
  and status codes. Mark anything inferred as inferred. Don't invent screens,
  fields, or behavior.
- **Don't overdo it.** A two-file bug fix needs a title, brief, risk, focus, one
  or two key changes, and files. No sections. Add a visual only when it
  explains something faster than the diff does.

### Questions and checks

- **`questions`**: decisions you need from the reviewer about intent or policy,
  phrased so they can answer in a line ("Should public links be able to never
  expire?"). They're always visible, so don't restate a finding as a question
  or name the mechanism you suspect ("should expired tokens still resolve?" gives
  away what you found; "what should happen at expiry?" doesn't);
  the finding goes in a held-back `question` or `risk` annotation. The page has
  an **Answer** box for each one.
- **`checks.verified`**: only what you **actually ran or confirmed in this
  session**, and only results that came out fine. It's always visible, so a
  probe that revealed a problem goes in a held-back `risk` annotation, not here. Add `cmd` only when the reviewer could rerun it from the repo root
  (`{"text": "...", "cmd": "npm test"}`); describe ad-hoc probes in `text`
  instead. If you ran nothing, leave it empty. Reading the code isn't
  verification; what you concluded from reading belongs in annotations. Never
  imply verification you didn't do.
- **`checks.manual`**: two to five concrete things a human should try, written
  as steps that don't give away what you expect them to find. The reviewer can
  tick them off. Name an action, not the unusual input that triggers a suspected
  bug, and don't add a step that only makes sense because of a finding ("type-
  check the project" after you found a compile break gives it away). Leaky: "Create a link with Never and notice it still expires." Safe:
  "Create a link with Never selected and note the expiry it shows."

### Precision check

Before you build, go through everything a reviewer will take on trust (every
annotation, key-change `summary`, concern and file `note`, `focus` why, `ask`
line, `tests` entry, and `notExamined` entry) and test each one. Re-open the
lines the claim rests on, in `review.txt` or the source, and run `git`, `grep`,
or the code where that helps. Don't trust memory or your notes. This is a check
of each claim, not a second read of the whole diff. Drop or fix any that fails:

1. **Supported by the diff?** Point to the `review.txt` line that makes it true.
   If it depends on code outside the diff, read that code and show it in a `code`
   block if the reviewer needs to see it; otherwise drop the claim, or move it to
   `notExamined` if it's something you couldn't check. In one production study, about one in five
   AI review comments made claims the diff didn't support.
2. **Actionable?** It must tell the reviewer what to check or decide, or explain
   a *why* the code can't show. Otherwise drop it.
3. **More than the code says?** If it paraphrases the line, drop it.
4. **The right kind?** A conclusion (a bug, a doubt, "this looks wrong") belongs
   in a held-back kind. Reword anything visible that gives a verdict away.
5. **Worth the reviewer's trust?** One wrong or noisy note makes them discount
   the rest. Silence beats a weak note, and a file with no annotations is fine.
6. **Readable cold?** Reread it as someone who has never opened this repo. Every
   word must be everyday English, explained where it's used, or in `terms`. If
   you'd have to read a sentence twice, rewrite it (see "Write for someone new
   to this code").

The same goes for anything you take from the blast radius: a mention is not a
call until you've read the line.

Also re-open every `path:line` you cite in prose (focus, summaries, notes):
`build --check` verifies annotation lines but not what a prose citation says.

Then run `build --check`.

### Honesty

The page will be trusted. A confidently wrong recap is worse than none, because
the reviewer skips the line you summarized incorrectly.

- Everything structural (diffs, file list, stats) comes from git via the build.
  Everything you write (prose, wireframes, data models, API examples) must
  match the diff. If you didn't see it, leave it out.
- Say "inferred" when you infer.
- If you find a bug while recapping, flag it as a `risk` annotation, mention it
  in `risk.why` (both held back until the reviewer's own pass), point a `focus`
  stop at the area without naming the bug, and tell the user in your handoff.
  Don't quietly fix code during a review unless they ask.

## When feedback comes back

The reviewer's **Copy feedback for the agent** button produces Markdown that
starts with `# Review feedback:`. It contains the verdict, an overall note,
anything the reviewer says the page didn't make them look at (treat that as a
gap in your review: look there, and add it to `notExamined` or the annotations if
it belongs), answers to your questions, and comments anchored to `path:line` (with the code
line quoted) or to a named block. When the user pastes it:

1. Treat it as review comments from the user and address each one: fix the
   code, answer in chat, or explain why not.
2. Then refresh the review so it covers the **whole** work unit, not only the
   fixes: run `collect` again, update `recap.json` (line numbers shift, so
   re-check annotations), and run `build`. Saved comments belong to a version
   of the code: once the code changes, the new page starts clean. (A rebuild
   after a recap-only edit keeps them.)
3. Summarize what you changed per comment.

## Security and privacy

- The page contains source code. Treat `review.html` like the repo itself, and
  don't upload or publish it anywhere unless the user asks.
- `collect` and `build` redact secret-looking values (API keys, tokens, private
  keys, `.env` values, passwords in config files) and report how many and where
  (`path:line`). `collect` covers the diff. `build` covers the full file
  contents it embeds, including lines outside the diff, so it can report values
  `collect` didn't. Look at each spot. A blanked placeholder or doc example
  (`token: 'secret123'`) is harmless. If a line the reviewer needs to read was
  blanked, say so in the handoff. It's a heuristic, so never copy a secret into `recap.json`, a
  wireframe, or an API example; use obvious placeholders.
- The page's Content-Security-Policy blocks all network requests, so remote
  images or stylesheets in your HTML or Markdown won't load.
- The signals name contributors (from git history), so check before sharing the
  page outside the team. Emails aren't stored in it.
- Everything runs locally. The CLI only touches the network for `--pr`, which
  uses `gh` and `git fetch`.

## Troubleshooting

- **"not inside a git repository"**: `cd` into the repo first.
- **No changes found**: on the default branch with a clean tree, the CLI falls
  back to the last commit (for a repository's first commit, it compares
  against the empty tree). Otherwise pass `--base`.
- **"holds a review of …"**: each branch gets its own folder under
  `.human-review/`; pass `--slug <name>` or `--out <dir>` to choose another.
- **`--pr` fails**: `gh` must be installed and authenticated
  (`gh auth status`). As a fallback, fetch the PR branch and use
  `--base origin/main --head <branch>`.
- **JSON syntax error**: the build prints the line and column.
- **Huge diffs**: the page stays fast because files render only when opened.
  Lean on `concerns` and `files[...].review` to show the reviewer where to
  spend their time (mechanical and generated files are tiered for you), and keep
  `keyChanges` to eight or fewer.
- **File size**: about 350 KB for the renderer, plus the diff and the full
  text of changed files (so readers can expand context), typically a few
  hundred KB to a few MB. A `mermaid` block adds about 2.7 MB, since the
  library is inlined only when used. Screenshots add their own size.
