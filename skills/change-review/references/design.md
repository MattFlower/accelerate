# Why change-review is built this way

Read this before changing the script, the prompts or `SKILL.md`. The skill is a
port of Change Review in [Tempest](https://github.com/MattFlower/tempest-rs)
(`crates/tempest-core/src/change_review/`), where every prompt and rule was
chosen by measuring it against review cases whose defects were known and
whose findings were judged by two readers. Several plausible alternatives were
measured too, and made results worse. They are listed at the end, so that
nobody adds them back as an obvious improvement.

## What it is for

The report is made to be handed to an agent and fixed without the owner reading
it first. Two things go wrong when that is done with an ordinary review:

1. **Fixes for things the change did not cause.** Reviewers report what they
   notice nearby: defects that were there before, code the change did not
   touch, "adjacent bugs that are marginally related". Fixing them makes the
   change grow, and over many changes makes the codebase slowly worse.
2. **Fixes that undo something done on purpose.** A reviewer with an incomplete
   picture calls deliberate behaviour a bug, and the fix overrules a written
   decision.

Small real bugs getting fixed is fine. Fixes that widen the change, or that
overrule a written decision, are not. Everything below serves that.

Reviewers want to report something. Left alone they report nitpicks, defects
older than the change, and things outside it, and they rate the same finding
differently from run to run. Asking them to rate more carefully did not make
them rate alike. So:

- **Reviewers report facts, never a severity**: a consequence and a trigger
  from fixed lists, where the defect comes from, and the code that shows it.
- **Code decides severity, and what is shown.** No model takes part in that
  step; the same facts always give the same result.
- **A third run checks what is left**, answering questions of fact. The
  checker's own opinion of where a finding belongs is not read.
- **The reviewers are separate processes that never saw the conversation**
  that wrote the change: only the diff, the base's rules and the request.
  Not subagents of the invoking agent, and not the invoking agent itself.
- **An empty report is a normal answer**, and the prompt, the report and the
  instructions to the agent all say so.

## The pipeline

1. **Scope.** The change is everything since the merge base with trunk,
   committed or not, staged or not. Per file it records the lines the change
   wrote (added, or now standing where it removed some) and the unchanged lines
   the diff shows beside them. `CLAUDE.md` and `AGENTS.md` are read from the
   **base** commit, so a change cannot write the rule it is judged by.
   Untracked files are not reviewed; up to five are named in a note.
2. **Reviewers.** Claude and Codex when both are installed, else the one there
   is, twice (two samples of one reviewer still find more than one does), all
   at once. Claude runs `claude -p --output-format json --permission-mode
   plan`; Codex runs `codex exec --sandbox read-only --skip-git-repo-check -`.
   Both read the prompt from standard input, in the repository's root. Every
   run is told its model and effort (see "Models and effort").
3. **Focused pass**, only when Codex reviews: a third run, by Codex, that is
   given no diff and no request and looks only for (A) filters the change adds
   or alters, trying to construct inputs that get past them, and (B) output
   paths that skip a filter other paths apply. Its findings join Codex's own
   and are rated major whatever their trigger. If it fails, the report says so
   and carries on.
4. **Assess.** Severity from the table below. Withheld, and counted: what the
   reviewer itself calls pre-existing, what is not tied to a line the change
   touches (what the request names in so many words is exempt), and what rates
   below major. What is major or above and withheld only as not the change's
   (pre-existing, not tied to it, or beside it) may be a follow-up, and is
   checked too.
5. **Pair** the two reviewers' findings: one short agent call, falling back to
   matching by wording when it fails. Pairing decides order and the "found by"
   line only. A finding from one reviewer alone that is not on (or caused by) a
   line the change wrote is withheld as beside the change.
6. **Past decisions.** If the user has chosen what to do with earlier
   follow-ups, the pairing step is asked which of the findings to be checked
   are ones already decided (against the 60 most recent choices), falling
   back to wording. Those are checked last among the possible follow-ups.
7. **Check**, by Claude when installed, else the first reviewer: what passed
   the rules, 40 findings at most, and up to eight possible follow-ups, in
   batches of eight of one kind or the other, all at once. Three questions
   per finding: `holds` (yes / no / unsure), `cause` (the change / an older
   path the change newly reaches / before), and `intent` (stated, with an
   exact quotation and where it is / none / required otherwise). An answer
   about a finding the batch was not given is a slip, and is ignored.
8. **Reading question**, asked only of what the check would put under Fix: is
   it a defect only under one reading of the request, where another reading,
   under which the code is right, is defensible? As in the check, an answer
   about a finding that run was not given is ignored.
9. **Harm question**, asked only of what is headed for Ask first or
   Follow-ups: would leaving it be serious or limited? It orders those lists
   and moves nothing. The prompt also asks how the problem is reached; that
   answer is kept in the wording and ignored.
10. **Settle:**

    | The check says | Goes to |
    |---|---|
    | holds, caused by the change, nothing written, one reading | **Fix** |
    | holds, caused by the change, intent stated | **Ask first**, quotation shown |
    | holds, caused by the change, reading open | **Ask first**, passage and other reading shown |
    | holds, older code newly reached | **Ask first** |
    | holds, caused by the change, of a finding the rules withheld as not the change's | **Ask first**: the rules and the checker disagree |
    | holds, behaved so before, and a quotation found where it is said to be says it is meant | withheld, pre-existing |
    | holds, behaved so before, otherwise | **Follow-ups** |
    | the same, and the user has already decided it | withheld, already decided |
    | does not hold, or unsure | withheld, not confirmed |
    | no usable answer | under Fix it stays, marked not checked, with a note (of those from one reviewer only, five at most); withheld, it stays withheld, and if that check did not finish a note says so |

    Order within a tier: under Ask first and Follow-ups, serious first; then
    what both reviewers found; then severity; then findings whose quoted code
    is really in the file. Findings are numbered F1, F2, … in that order.
11. **Quotations are looked up** where the checker says they are, and the
    report says when one was not found. That informs; it never moves a finding.

### Severity

| Consequence | Normal use | Unusual input, or needs a person to step in |
|---|---|---|
| data loss, secret leak, boundary break, outage | blocker | minor (a secret leak stays major) |
| crash, wrong result, silent failure, lost work, bypassable check, compatibility break | major | minor |
| unmet requirement (needs a request), rule violation (needs the quoted rule to be in the base's rules) | major | major |
| test gap, nuisance, unclear | minor | minor |
| style | nit | nit |

Only major and above is shown.

### What the agent is given

`--json` gives Fix and Ask first, the notes, counts of what was withheld, and
each follow-up by name only (`followUps`: id, title, place, and whether it
would be serious to leave). It leaves out the withheld findings, what a
follow-up says in full, **and the reviewers' own summaries**, which may mention
what was withheld: an agent shown a problem tends to act on it. `--all` adds
them, for a person; `follow-up <id> <F>` shows one follow-up in full.

## Follow-ups

Real problems the change did not cause. They never hold up the change: Ask
first is "decide before the pull request", a follow-up can wait. A new way to
reach old code is therefore Ask first and not a follow-up, since the change
ships that exposure.

- **Only what was checked is offered.** Unanswered, a possible follow-up
  stays withheld. Minor findings are not offered: they are mostly the change's
  own.
- **An older problem is withheld as meant only when the quotation that says
  so is found**; the checker's word alone does not hide a problem that holds.
- **The agent is told only its name** until the user chooses. It lists them
  to the user in one message once the rest is dealt with, serious first, and
  the user chooses for each: a new session, a ticket, a fix here (in a commit
  of its own), or nothing. `follow-up <review> <F> <session|ticket|here|discard>`
  carries that out; `undo` takes a choice back.
- **A session or a ticket is made by the agent**: the command gives the
  prompt, or the ticket's title and body, and records the choice once it is
  run again with the worktree, the ticket's address, or for a fix here, the
  commit. A fix here is remembered only once its commit is named, so that a
  session that stops first does not hide the problem.
- **For a security problem** (marked security, or a secret leak) the agent is
  told to ask again before filing a ticket that others could read.
- **A choice is remembered**, one file each, in `.change-review/follow-ups/`
  of the repository's main checkout, so that all its worktrees share them.
  Later reviews withhold what matches one as already decided, counted and not
  dropped: a wrong match hides a real problem.

## Models and effort

Each step is told its model and effort, so that a review does not change with
what the user last chose in their own sessions:

| Step | Claude | Codex |
|---|---|---|
| Reviewer, focused pass | `claude-opus-5-5`, `high` | `gpt-6.2-astra`, `medium` |
| Pairing, past decisions | `claude-opus-5-5`, `high` | the same |
| Check | `claude-opus-5-5`, `high` | the same |
| Reading question | `claude-opus-5-5`, `high` | the same |
| Harm question | `claude-haiku-5-5`, `high` | the same |

Models are named in full: an alias such as `haiku` can be pointed at another
model, and was. The report records each reviewer's model and effort.

## Constants

| | Value |
|---|---|
| Reviewer and focused-pass timeout | 20 minutes |
| Pairing timeout | 5 minutes |
| Check, reading and harm timeout (each batch) | 15 minutes |
| Check batch | 8 findings |
| Findings checked at most | 40, and 8 possible follow-ups |
| Findings paired by a model at most (per reviewer) | 60 |
| Past decisions matched against | the 60 most recent |
| Unchecked one-reviewer findings listed at most | 5 |
| Diff shown in the prompt at most | 240,000 bytes; larger files are named instead |
| Request, and each rule file, at most | 16,000 characters |
| Shortest quoted line that counts as evidence | 6 characters |
| Shortest rule or intent quotation | 12 characters |
| Largest file read to look up a quotation | 2 MB |

## What was measured

On a set of real changes with known defects, every finding judged by two
readers (genuine = real and caused by the change):

- **Reviewers.** Codex found every defect that was found; Claude found about
  half of them and none that Codex missed. As a checker it is the other way
  round: Claude found a written intent about four times as often as Codex did.
  Hence Claude checks when installed.
- **The check.** Of what the earlier rules showed, 56% was genuine. With Claude
  checking, the Fix list was 75% genuine, with nothing older than the change and
  nothing that was not a defect in it. With Codex checking it was 61%, and
  Codex marked almost everything to fix. Claude never marked a genuine finding
  as not holding; the genuine ones it held back went to Ask first with a
  quotation, or were older than the change.
- **The reading question** moved about a third of the Fix list to Ask first,
  mostly judgement calls, and raised the Fix list from 66% to 83% genuine. Its
  answer varies from run to run.
- **The focused pass**, by Codex, found five of eight filter and output defects
  that no general review had found; by Claude, none. With it, findings matching
  13 of 16 required defects reached the check, against 5 without.
- **The three-way cause question** (change / new path / before) let nothing
  older than the change into Fix and moved new routes to old weak code to Ask
  first. Telling the checker instead to count a new route as the change's own
  defect brought two required defects back into Fix, but let four of five truly
  older findings in with them.
- **The harm question** called a quarter of Ask first serious, including most
  of the required defects there; most genuine findings that judges rated minor
  were called limited. Nothing the reviewers report separated them. How the
  problem is reached separated nothing, which is why that answer is ignored.
- **Beside the change.** A one-reviewer finding on a line the change wrote was
  a known defect 18% of the time; one on the unchanged lines a diff shows
  around a change, 4%.
- **Models and effort**, one review of each case, every shown finding judged by
  two readers; a setting was taken only where it matched Opus at `xhigh`
  within the difference between two `xhigh` runs. The check on Opus at
  `high` placed findings as `xhigh` did (60% of Fix genuine, the same serious
  and required defects under Fix) for 57% of the cost and 40% of the time; Opus
  at `medium` and Sonnet let a few more judgement calls and non-defects into
  Fix. Every model rated harm alike, within `xhigh`'s own noise, and Haiku
  costs about 3% of Opus. On the reading question Opus sends to Ask first the
  real defects whose fix would reach beyond what was asked, where Sonnet
  leaves them under Fix and Haiku sends most findings to Ask first; Opus at
  `high` leaves about five more judgement calls under Fix than at `xhigh`,
  a cost accepted when every Opus step moved to `high` (2026-12-14). Pairing
  is not measured. As a reviewer, Opus at `high` found as many defects as `xhigh`
  with about 30% fewer findings. Codex on `gpt-6.2-astra` (two runs of each,
  2026-12-12 and 2026-12-15) showed more of the required defects than
  `gpt-6.3-astra` (11 and 10 of 16, against 9 and 8) and put more of them
  under Fix, with Fix as clean; it is pinned so that a new Codex default does
  not change reviews unmeasured. A Codex that cannot run it fails that
  reviewer.
- **Follow-ups.** Of 46 judged findings that used to be withheld as
  pre-existing, 12 were real, 29 judgement calls and 5 wrong: about one in four
  is clearly worth doing.

Not measured yet: the check as built, on fresh runs over a full set of cases;
how much applying a review's fixes grows a change; pairing, and matching
against past decisions; and follow-ups as offered.

## Do not add

Each of these was tried or researched and made results worse.

- **A severity field for reviewers to fill in.** They do not rate alike.
- **Majority voting among more reviewers.**
- **Running code or tests as a filter on findings.**
- **Deleting a finding that fails a check.** Withhold it and count it; deletion
  costs recall when the check is wrong.
- **A way for the checker to withhold without quoting something written.** Its
  opinion that a behaviour is reasonable is not an intent. Holding it to a
  quotation is what kept it from dropping real defects.
- **A likelihood ("rare") or cost ("diagnostic only") question in the check.**
  "Rare" removed more genuine findings than judgement calls; so did
  "diagnostic only".
- **Counting a new route to old weak code as the change's own defect.** It goes
  to Ask first: fixing it means changing code the change did not write.
- **Using the harm answer to remove findings.** It orders only.
- **Offering minor findings as follow-ups**, or ones nobody checked.
- **Withholding an older problem as meant on the checker's word alone.**
  Only a quotation found where it is said to be does that.
- **A cap on checked findings under Fix.** The check decides what is fixed. A
  cap would cut by some feature of a finding, and no recorded feature
  (severity, consequence, trigger, origin, reviewer, evidence) predicted which
  findings were real: every ordering tried did no better than a shuffle.
- **Claude running the focused pass** (it found nothing), **or Codex checking
  when Claude is installed** (it filters almost nothing).
- **Letting an unusual trigger keep its severity.** It put findings to fix on
  changes that had no serious defect.

## Changing it

- The six prompts are copied from Tempest's `prompt.rs` character for
  character, and their first sentences are how the tests' stand-in agents tell
  them apart. Do not reword them. A change to a prompt, the severity table, the
  limits or the tiers is a change to a measured result: measure it before and
  after.
- `node --test scripts/change-review.test.mjs` (or `bun test`) runs the tests
  with stand-in agents on a scratch search path. No test reaches a real agent;
  one that would, fails.

## Different from Tempest

- A command line run by the invoking agent, not two MCP tools; the agent runs
  it in the background instead of waiting in 50-second calls.
- No setting for "always before a pull request": the agent runs it when asked.
- Antigravity is not offered as a reviewer (headless, it cannot be held to
  reading).
- Reports are kept in the repository, in `.change-review/`, which ignores
  itself, rather than in an application's data folder.
- Only the current worktree is reviewed, not a pull request by number.
- No architecture policy: Tempest also reviews a change against its own
  architecture rules (`tempest arch`), which this skill does not have.
- Follow-ups: choices are kept in the main checkout's `.change-review/`
  rather than the application's data; a ticket goes to GitHub (`gh issue
  create`) unless the user names another tracker, where Tempest uses Linear
  when the repository has a team key in its settings; a new session is a git
  worktree the agent makes, not a Tempest worktree.
