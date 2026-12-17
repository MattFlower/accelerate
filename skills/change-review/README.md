# /change-review

Find the defects in what a worktree has changed, before you open a pull
request, and get back a report an agent can act on without you reading it
first.

This is not [`human-review`](../human-review/). That skill builds a page that
helps a person understand a change. This one looks for what is wrong with it,
for an agent to fix.

## What it does

Everything the worktree has changed since it left trunk (committed, staged or
not; untracked files are named and skipped) is reviewed by two independent
reviewers: Claude and Codex, each run headless and read-only, in a fresh
session that has never seen the conversation that wrote the change. Where Codex
is one of them, it also makes a focused pass at whatever the change filters,
redacts or validates, and at each new output that might skip a filter.

Reviewers report facts (what goes wrong, what it takes to trigger it, where it
comes from, the code that shows it) and never a severity. From there it is
rules, not judgement:

1. A fixed table turns the facts into a severity. What is minor, style,
   pre-existing by the reviewer's own account, or not tied to a line the change
   touches is **withheld**: counted, kept, and not shown unless asked for.
2. The two reviewers' findings are matched, so the report can say who found
   what. A finding from one reviewer alone, on a line the change did not write,
   is withheld.
3. A checker (Claude when installed) answers three questions of fact about each
   remaining finding, and about serious findings withheld as older than the
   change or outside it: does it hold, did this change cause it, and does
   anything written say the behaviour is meant. The answers, not the checker's
   opinion, decide where each finding goes.

The report has four parts:

- **Fix**: it holds, this change caused it, and nothing written says the
  behaviour is meant. Fix what it describes and no more.
- **Ask first**: it holds, but something written says the behaviour is meant
  (quoted, with where), or it is a defect only under one reading of the
  request, or the code that is wrong is older than the change, which only adds
  a new way to reach it, or the rules had withheld it as not the change's and
  the check says it is. The user decides. What would be serious to leave
  comes first.
- **Follow-ups**: it holds, and the change did not cause it, so it does not
  hold up a pull request. Named only, so that the agent does not fix it
  unasked; once the rest is dealt with, the agent asks you what to do with
  each: a new session, a ticket, a fix here, or nothing. What you choose is
  remembered, and later reviews do not raise it again.
- **Not shown**: a count of what was withheld, and why.

An empty report is a normal result: it means the change is ready.

The design aims at two failures of handing review findings straight to an
agent: fixes for things the change did not cause, which make the change (and
the codebase) slowly worse, and fixes that undo something written that way on
purpose. Each rule was chosen by measurement; see
[`references/design.md`](references/design.md).

## Usage

Ask your agent for a change review, or run `/change-review` (as a plugin,
`/accelerate:change-review`). Say what the change is for; the reviewers measure
the change against it.

The script can also be run directly:

```bash
node scripts/change-review.mjs review --request 'Add a --dry-run flag to the sync command'
node scripts/change-review.mjs show            # the last review of this worktree
node scripts/change-review.mjs show <id> --all # including what was withheld
node scripts/change-review.mjs follow-up <id> F3 # one follow-up in full
node scripts/change-review.mjs follow-up <id> F3 discard # or session, ticket, here; undo takes it back
```

| Option | |
| --- | --- |
| `--base <ref>` | Measure against this branch or commit instead of trunk. |
| `--request <text>`, `--request-file <path>` | What the change is for, in the asker's words. `--request-file -` reads it from standard input. |
| `--agent claude\|codex` | Choose the reviewers (give it twice for two). Default: both if installed, else the one there is, twice. |
| `--json` | The report as JSON for an agent: Fix and Ask first, follow-ups by name only, the reviewers' own summaries left out. |
| `--all` | Include the withheld findings (and, with `--json`, the reviewers' own summaries). |
| `--out <dir>` | Keep reports somewhere other than `.change-review/`. |

A review takes 5 to 25 minutes and uses your Claude and Codex accounts: two or
three review runs, a matching run, and a few checking runs. Each step runs on a
set model and effort, whatever you last chose in your own sessions: Claude on
Opus 5.5 (Haiku 5.5 for the cheapest step), Codex on GPT-6.2 Astra at
medium effort, whatever your own Codex default is. Reports are saved as `<repo root>/.change-review/<id>.json` and
`<id>.md`, readable by you only, and your choices for follow-ups in
`.change-review/follow-ups/` of the main checkout; the folder ignores itself in
git. One review runs per worktree at a time.

## Requirements

- Bun or Node.js 18+
- git
- Claude Code (`claude`) or Codex (`codex`), or both: both is better

## Layout

```
SKILL.md                         what the agent is told: when to run it, what to do with the report
scripts/change-review.mjs        everything mechanical: scope, prompts, agent runs, rules, reports
scripts/change-review.test.mjs   tests with stand-in agents (node --test, or bun test)
references/design.md             why it is built this way, and what not to add
```

## Credits

A port of Change Review from [Tempest](https://github.com/MattFlower/tempest-rs).
