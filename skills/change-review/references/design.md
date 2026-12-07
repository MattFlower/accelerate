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
   Both read the prompt from standard input, in the repository's root.
3. **Focused pass**, only when Codex reviews: a third run, by Codex, that is
   given no diff and no request and looks only for (A) filters the change adds
   or alters, trying to construct inputs that get past them, and (B) output
   paths that skip a filter other paths apply. Its findings join Codex's own
   and are rated major whatever their trigger. If it fails, the report says so
   and carries on.
4. **Assess.** Severity from the table below. Withheld, and counted: what the
   reviewer itself calls pre-existing, what is not tied to a line the change
   touches (what the request names in so many words is exempt), and what rates
   below major.
5. **Pair** the two reviewers' findings: one short agent call, falling back to
   matching by wording when it fails. Pairing decides order and the "found by"
   line only. A finding from one reviewer alone that is not on (or caused by) a
   line the change wrote is withheld as beside the change.
6. **Check**, by Claude when installed, else the first reviewer: batches of
   eight at once, 40 findings at most. Three questions per finding: `holds`
   (yes / no / unsure), `cause` (the change / an older path the change newly
   reaches / before), and `intent` (stated, with an exact quotation and where
   it is / none / required otherwise).
7. **Reading question**, asked only of what the check would put under Fix: is
   it a defect only under one reading of the request, where another reading,
   under which the code is right, is defensible?
8. **Harm question**, asked only of what is headed for Ask first: would leaving
   it be serious or limited? It orders that list and moves nothing. The prompt
   also asks how the problem is reached; that answer is kept in the wording and
   ignored.
9. **Settle:**

   | The check says | Goes to |
   |---|---|
   | holds, caused by the change, nothing written, one reading | **Fix** |
   | holds, caused by the change, intent stated | **Ask first**, quotation shown |
   | holds, caused by the change, reading open | **Ask first**, passage and other reading shown |
   | holds, older code newly reached | **Ask first** |
   | holds, behaved so before | withheld, pre-existing |
   | does not hold, or unsure | withheld, not confirmed |
   | no usable answer | stays under Fix, marked not checked, with a note; of those from one reviewer only, five at most |

   Order within a tier: under Ask first, serious first; then what both
   reviewers found; then severity; then findings whose quoted code is really in
   the file. Findings are numbered F1, F2, … in that order.
10. **Quotations are looked up** where the checker says they are, and the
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

`--json` gives Fix and Ask first, the notes, and counts of what was withheld.
It leaves out the withheld findings **and the reviewers' own summaries**, which
may mention them: an agent shown a minor finding tends to act on it. `--all`
adds both, for a person.

## Constants

| | Value |
|---|---|
| Reviewer and focused-pass timeout | 20 minutes |
| Pairing timeout | 5 minutes |
| Check, reading and harm timeout (each batch) | 15 minutes |
| Check batch | 8 findings |
| Findings checked at most | 40 |
| Findings paired by a model at most (per reviewer) | 60 |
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

Not measured yet: the check as built, on fresh runs over a full set of cases,
and how much applying a review's fixes grows a change.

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
- Each tool runs with its own default model and effort, as in the measurements.
