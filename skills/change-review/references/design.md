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

As a review of the whole change runs it. A review of a change that has a
saved review looks only at what was edited since: see "Re-review".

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
   run is told its model and effort (see "Models and effort"). Mistral Vibe
   reviews only when named (`--agent vibe`), as `vibe --enabled-tools read_file
   -p --output text`: that holds it to reading files, but leaves it no shell,
   so it can run neither git nor a search, as the prompts expect of a checker.
   Nothing about it has been measured.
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
   Follow-ups: would leaving it be serious or limited, grounded in a realistic,
   reachable trigger? It orders those lists and moves nothing. The prompt also
   asks how the problem is reached; that answer is kept in the wording and
   ignored. Because findings are renumbered after ranking (`inOrder`) and again
   when carried into a re-review (`carry`), `harmPrompt` requires standalone
   explanations without citing peer finding IDs, and `standaloneHarmWhy`
   deterministically omits `harmWhy` whenever a standalone finding ID token
   (`F1`, `f12`, `_F2_`, …) appears — on new runs, carried findings, and when
   opening older saved reports (without rewriting files on disk). Tier,
   severity, harm rating, ordering, claim, evidence, and carried identity stay
   intact, and outputs render `Serious if left` cleanly without a dangling
   colon when `harmWhy` is omitted. As in check and reading, a harm answer
   about a finding another batch was asked about is ignored.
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
11. **Quotations are looked up** where the checker says they are
    (`Sources.verifyCitation` and `Sources.hasQuote`, which share one lookup), and
    the report records informational provenance (`quoteProvenance` for intent
    quotations, `passageProvenance` for open-reading passages: `request`,
    `base`, `base_removed`, `reviewed_only`, `diff_span`, `base_unavailable`,
    `unavailable`, `unverified`). It accounts conservatively for removed lines,
    whole-file renames (`git diff -M`), contiguous cross-file moves, oversized
    files, combined diff spans, filenames starting with `request` (e.g.
    `request-policy.md:1`), and unavailable base git data; never claims
    authorship from a path comparison; and enforces a plain-file canonical
    worktree boundary (never following external paths, `..` traversals, or
    escaping file/directory symlinks). Provenance only informs the owner; it
    never moves a finding or grants automatic Fix permission. Older saved
    reports without provenance fields still render cleanly.
    - **Every piece around an ellipsis must be there**, in order and without
      overlap, and at least one must be 12 characters or more. A shorter piece
      (`Never`, `not`) must be a word of its own, not part of `nothing`,
      `cannot` or `not_found`. Such pieces used to be passed over, so `Never
      ... publish private reports` was found in text that says to publish them,
      and an older defect was withheld as meant on the strength of it. A long
      piece may still start or end inside a word (after the `\n` of a string
      literal, say). Punctuation, emphasis (`_not_`), comment marks, and
      scripts that put no spaces between words are allowed for.
    - **Each version of the file and each hunk of its diff is searched on its
      own**, so a match is never put together from the file as it was and as it
      is, or from either side of the gap between two hunks. A quotation in one
      piece may still run from a removed line into the one put in its place
      (`diff_span`).
    - **A miss counts as `unverified` only where all of the source was seen**:
      the file on disk, or a deleted text file, all of which is in its diff. For
      a file too large to read, what its diff shows can be found, and a miss is
      `unavailable`.
    - **`request` always means the request**, with or without backticks or a
      place in it (`request:12`, `request (paragraph 2)`). A file of that name
      at the root is cited as `./request:12`. Neither is searched for the other.
    - A link, a path out of the worktree, and anything under `.git` (in any
      case) are never read, nor is what the diff shows for them.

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
`review.round` says whether the whole change was reviewed, and why, or what a
re-review's round did; a finding an earlier review made has `carried`, with
how it stands. What a re-review resolved is withheld, so it is counted and
not given.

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

## Re-review

A review of a change that has a saved review is a **re-review**. A second
whole review words everything differently, so it surfaces fresh small findings
all over the change, the agent fixes those too, and the change grows each
round, for the minutes and money of the first review again. Easy to get wrong:

- **What a review was of is a git tree, not a commit.** A review covers
  uncommitted work, so `reviewedTree` writes the tracked files as they are on
  disk into the repository as a tree, through an index of its own
  (`GIT_INDEX_FILE`, a copy in a temporary folder), and the report keeps its id
  (`reviewedTree`). The user's index, branches and stashes are not touched.
  Nothing refers to the tree, so git prunes it in time (two weeks by default);
  then the next review is of the whole change.
- **New findings come only from the edit.** Reviewers and the focused pass are
  given the diff from that tree to the worktree (`rereviewPrompt`,
  `focusedFixPrompt`), with the whole change to read as context. The prompt is
  not relied on: `assess` is given the edit as the change (`scopeSince`), so a
  finding must be tied to a line the edit touched, and one reviewer's to a line
  it wrote, exactly as in a whole review. What is not is withheld as
  `outside_fix` whatever else is true of it, and is **not** offered as a
  follow-up: the follow-up check would send it to Ask first when the checker
  says the change caused it, which is the second opinion on reviewed lines
  this exists to stop. A fix that broke something is a finding like any other
  and goes through the check, the reading and the harm questions; the reading
  and harm prompts still describe the whole change, as measured.
- **A line of the edit named as the cause is not proof the edit caused it.**
  `assess` checks where the named line is, not that it causes anything, so a
  reviewer can restate an old concern against a line the fix happened to touch
  (the focused pass did, three times, in Tempest's first real run). So in a
  re-review the check prompt has a fourth question (`CHECK_SINCE`,
  `since_review`): would the problem be there if the edit were undone? An
  answer of `there_before` is a withholding, so it takes a quotation: the lines
  of the file **as it was reviewed** that do it, found in
  `git show <tree>:<path>` (`wasReviewed`). Then the finding is withheld as
  `outside_fix`. Without the quotation found, it is placed as if the question
  had not been asked. A finding the checker dates before the whole change
  (`cause: before`) is still a follow-up. The first three questions keep their
  measured wording; the fourth is unmeasured.
- **Earlier findings are obligations.** Each one the earlier review put under
  Fix or Ask first is carried into the new report (`carried`) in the tier it
  had, with its check, and an answer: `resolved`, `still_present`,
  `cannot_tell`, or `unchanged`. The checker is asked from the code
  (`standingPrompt`, at the check's model and effort, while the reviewers
  run). **That the flagged lines changed is never an answer:** on Reval's
  revision histories that proxy called 73% of still-present concerns resolved
  (arXiv 2611.23275).
- **`resolved` is a withholding, so it takes a quotation.** The checker must
  quote the code that now prevents the problem (or a line the edit removed),
  and it must be found where it says (`Sources.hasQuote` over the edit).
  Otherwise the finding stays where it was as `cannot_tell`; so does one the
  checker did not answer for, and a note says so. A resolved finding is
  demoted, not deleted: withheld as `resolved`, counted, named on the page.
- **A finding whose file the edit did not touch is not asked about**
  (`unchanged`). It stays open. If the agent fixed it in another file it is
  still listed, and the instructions tell the agent to say so to the user and
  change nothing more. File, not line: a fix is rarely on the flagged line.
  Asking about every finding on every round would be the alternative.
- **Follow-ups are carried as they were**, never re-asked, so the newest
  report still lists what the user has to choose for. One chosen for since
  (under any earlier review's id; matched by its words, which carrying keeps)
  is withheld as already decided. What the earlier review withheld is not
  carried.
- **The whole change is reviewed, and the report says why**
  (`round.fullBecause`), when there is no earlier review of the worktree, the
  earlier one recorded no tree, the merge base differs, the commit it was of
  is not `HEAD` or an ancestor (a rebase, an amended commit), the tree is
  gone, or it was asked for (`--full`).
- **With nothing edited since, no agent runs.** The earlier findings are
  carried as they were and a note says so.
- **A re-review with no request uses the earlier review's**: it is the same
  change. The report keeps the request for that.
- **Each report records its round** (`round`): the round's number, the review
  it follows, files and lines the edit added and removed, earlier findings
  resolved and still open, new findings under Fix and Ask first. The report's
  own additions and deletions are still the whole change's. Read down a chain
  of reports, this is how much fixing grew the change; nothing collects it
  yet.
- **The earlier review is the newest report of this worktree in the folder
  this review is saved to.** By default that is the worktree's own
  `.change-review/`, which no other worktree writes to; with `--out`, where
  several worktrees may share one folder, a report counts only when its
  `worktree` is this one. Another worktree's review is never followed, though
  the choices made for follow-ups are shared through the main checkout.

What a re-review runs: the two reviewers and (with Codex) the focused pass,
each on the edit alone; the pairing call only if both report something; one
checker run per eight earlier findings in edited files; then the check, the
reading and the harm questions for the new findings alone. Models and effort
are as pinned. It was not made one reviewer: the reviewers were measured as a
pair, and there are no fix rounds to measure another arrangement on.

## Models and effort

Each step is told its model and effort, so that a review does not change with
what the user last chose in their own sessions:

| Step | Claude | Codex |
|---|---|---|
| Reviewer, focused pass | `claude-opus-5-5`, `high` | `gpt-6.2-astra`, `medium` |
| Pairing, past decisions | `claude-opus-5-5`, `high` | the same |
| Check, and how earlier findings stand | `claude-opus-5-5`, `high` | the same |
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
| Earlier findings asked about again at most | 40; the rest are carried as could not be told |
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

- **Re-review**, one real run in Tempest (2026-12-17, Claude and Codex, a
  28-line change and a 3-line fix that left some findings open and broke
  something): the first review took 143 s; the re-review 162 s and, run
  again, 335 s. All twelve earlier findings were answered rightly (5
  resolved, 7 still present) and the fix's own defect was found both times.
  So on a small change a re-review is **not** cheaper: every agent run has a
  floor of a minute or two whatever it is shown, and the re-review adds the
  standing check. What it saves grows with the change, and is unmeasured. In
  the first of those runs the focused pass, which was not yet told what the
  earlier review had found, reported three earlier findings again in other
  words; told, it reported none.

Not measured yet: the check as built, on fresh runs over a full set of cases;
how much applying a review's fixes grows a change (each re-review's report now
records it, and nothing has collected it); pairing, and matching against past
decisions; and follow-ups as offered. For re-review: the eval cases have no
fix rounds, so how often `resolved` is wrong, how often a fix's own defect is
found from the edit alone, and what a re-review costs beside a whole review
are all unknown. A reviewer may still report an earlier finding again in other
words when the edit rewrote its lines (it is told what is known and asked not
to); the two are not merged.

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
- **Taking a finding as resolved because its lines changed.** Measured
  elsewhere, that called 73% of still-present concerns resolved. Only the
  checker's answer, with the code that makes it so quoted and found, resolves
  one.
- **A whole review after every fix.** It raises new small findings all over
  the change, and fixing those is how a change grows. `--full` is for when the
  user asks.
- **Offering what a re-review finds outside the edit as a follow-up.** The
  follow-up check would send it to Ask first when the checker says the change
  caused it: a second opinion on lines already reviewed.

## Changing it

- The ten prompts (the reviewer's, the focused pass's, the pairing step's,
  the check's with its fourth question for a re-review and its route comparison
  question for the opt-in shadow trial, the reading and harm questions', and
  for a re-review the reviewer's, the focused pass's and the one that asks how
  earlier findings stand) are copied from Tempest's
  `prompt.rs` character for character, and their first sentences are how the
  tests' stand-in agents tell them apart. Do not reword them. A change to a prompt, the severity table, the
  limits or the tiers is a change to a measured result: measure it before and
  after.
- `node --test scripts/change-review.test.mjs` (or `bun test`) runs the tests
  with stand-in agents on a scratch search path. No test reaches a real agent;
  one that would, fails. In the tests, `Agents.review` asks for the whole
  change (`--full`), since most tests review one scratch repository several
  times; `reviewAgain` asks as a user does, and is what the re-review tests
  use.

## Second-opinion shadow trial (opt-in)

An opt-in shadow trial measures whether an independent route check should
revisit confirmed focused Follow-ups in newly added tracked files. It is **off
by default** and never changes visible reports, ordering, saved follow-up
decisions, or instructions to fixing agents.

- **How to opt in:** run `change-review.mjs second-opinion enable` (which sets
  `"changeReviewSecondOpinion": true` in `<main checkout>/.change-review/config.json`,
  mode `0600`), edit that file directly, or set `CHANGE_REVIEW_SECOND_OPINION=1`
  in the environment. Run `change-review.mjs second-opinion disable` to opt out.
- **When it runs:** only after normal settlement (`settle`) and saving on
  **complete first reviews** (no earlier saved review for the same worktree and
  base, and both reviewers, focused pass when run, pairing, all main check
  findings, and all reading findings finished cleanly). Re-reviews, `--full` /
  fallback re-runs of an already-reviewed change on the same base, incomplete
  reviews, carried findings, and architecture checks are skipped.
- **Eligibility:** focused Follow-ups (`tier === "follow_up"`, `focused === true`)
  in newly added tracked files of the reviewed diff (`git diff -M`, so renames,
  copies, modifications, deletions, and untracked files outside the diff are
  excluded) whose first check answered `holds=yes`, `cause=before`, and
  `intent!=stated`. Prior owner decisions have already been moved to `withheld`
  (`already_decided`) by `settle` and are excluded. Complete first reviews with
  a fresh snapshot and zero eligible findings skip the model call and are
  counted as `empty` reviews; stale snapshots are recorded as `stale_snapshot`
  even when zero findings qualify.
- **Independent check:** runs
  `codex exec --sandbox read-only --skip-git-repo-check --ephemeral` with
  `gpt-6.1-terra` at `medium` effort, using the standard read-only checker
  context, request, and candidate claims plus the route comparison question
  (`routeCheckPrompt`), without the first checker's verdict. Uses normal
  checker batch limits (`CHECK_BATCH` / `MAX_CHECKED`) and timeout
  (`CHECK_TIMEOUT_MS`). Never falls back to another agent or model automatically.
- **Recording and isolation:** a confirmed new route (`new_path`) or faulty
  edit (`change`) that would place in **Ask first** or **Fix** is recorded only
  as `would_ask`; other valid answers are recorded as `keep_follow_up`, leaving
  the Follow-up untouched. Missing answers, malformed answers (strict parser),
  stale snapshots (worktree `HEAD` or tracked tree changed before the call or
  differed when the call finished), timeouts, unavailable models, and runner
  errors are isolated under `failureKind` separately from negative decisions.
- **Local metrics and privacy:** appended to
  `<main checkout>/.change-review/change-review-second-opinion.jsonl` (mode
  `0600`, symlink-refusing, rotated at 10 MiB to `.1`). Stores only review and
  finding IDs, model/effort, route classification (`holds`, `cause`, `intent`,
  `rawTier`), proposed action, elapsed time, isolated failure kinds,
  empty-review records, and subsequent owner decisions (`session`, `ticket`,
  `here`, `discard`, `undo`) recorded via `follow-up` while the trial remains
  enabled (walking `carried` back to the originating review and reconciling
  mid-shadow decisions). Never writes source code, file paths, prompts,
  requests, ticket references, or raw responses.
- **How to inspect results:**
  - `change-review.mjs second-opinion [--json]` — summarizes recorded complete
    first reviews (including empty reviews), eligible follow-ups, `would_ask` vs
    `keep_follow_up`, route classifications, isolated failures, elapsed-time
    median/max, and matched subsequent owner decisions.
  - `change-review.mjs second-opinion status [--json]` — reports opt-in state,
    pinned model/effort, log path, and record counts.
  - `change-review.mjs second-opinion clear [--json]` — deletes the local
    shadow trial log.

## Harm ranking replay

Harm ranking runs after the reading stage and before settlement sorts and
renumbers findings (`F1`, `F2`, …). Saved reports record private replay inputs
so offline replay can evaluate the harm stage faithfully without altering
public outputs:

- **Exact replay (`exact`):** New saved reports record `harmStage` on disk
  (`<id>.json`) with only lightweight identifiers and flags — each weighed
  finding's pre-sort `inputKey`, final post-sort `findingId` (mapped through
  `settleTracking` and re-review `inOrderTracking`), 0-based `batch` index,
  whether the original run applied an answer (`answered`), `batchSize`, and any
  `failedBatches`. No finding prose, quotes, or source text are duplicated.
  Public outputs omit `harmStage`: `reportJson(report, false)` and
  `reportJson(report, true)` both strip `harmStage`, and Markdown/plain-text
  reports ignore it.
- **Legacy reconstruction (`reconstructed`):** Older reports without
  `harmStage` are reconstructed by `harmPlan` / `toWeigh` from final tier and
  check evidence without selecting on `harm` or `harmWhy`:
  - keeps `check.reading` so open-reading Ask findings are recovered;
  - recovers location-based Ask findings (`tier === "ask"` where `placed(check)`
    is `"fix"` because `mayBeFollowUp` disagreed with the checker before
    settlement cleared `withheldAs`), Follow-ups (`tier === "follow_up"`), and
    non-carried `already_decided` Follow-ups;
  - excludes `tier === "fix"`, other `withheld` reasons, unchecked findings,
    and carried findings from earlier rounds;
  - enforces production caps (`MAX_FOLLOW_UPS_CHECKED` for location-based Asks
    and `MAX_WEIGHED = MAX_CHECKED + MAX_FOLLOW_UPS_CHECKED` total).
- **Mapping and mismatch detection:** `harmPrompts` and `mapHarmRuns` preserve
  exact pre-sort keys, order, and batching and map answers back to final
  `findingId`s without colliding when pre-sort and final IDs overlap.
  `harmPlan`, `validateHarmSaved`, `validateStagePlaced`, and
  `compareStageRuns` flag missing/extra findings, replay mode mismatches
  (`exact` vs `reconstructed`), stage mismatches, batch count/key/mapping
  divergences, and invalid metadata instead of silently scoring incomplete
  intersections.
  - For the check and reading stages, `validateStagePlaced` wants the batches'
    keys, end to end, to be the expected finding ids once each and in order. A
    batch that failed still asked, so it is valid when its keys are right and
    nothing it asked about was placed; a finding no batch asked about is not.
  - `compareStageRuns` holds each side to the `expected_ids` either side
    recorded, and reports mismatches a run was saved with, so two runs that left
    out the same finding do not agree. `comparisonStatus` says `complete`,
    `legacy_unverified` (nothing wrong, but neither side recorded
    `expected_ids`, so both could be missing something) or `incomplete`, and
    `comparisonSummary` never words the last two as plain agreement. A run
    saved before the replay mode was recorded counts as `reconstructed`.
- **Remaining fidelity limitations:** Older reports without `harmStage` cannot
  recover original pre-sort keys, pre-sort ordering, original batch boundaries
  across >8 weighed findings, or whether `harm: "unrated"` came from a failed
  or omitted answer vs an explicit `unrated` reply.

## Different from Tempest

- A command line run by the invoking agent, not two MCP tools; the agent runs
  it in the background instead of waiting in 50-second calls. A review of the
  whole change is asked for with `--full` on that command line, where Tempest
  has `tempest review --full` and a `full` argument on its MCP tool.
- No setting for "always before a pull request": the agent runs it when asked.
- Antigravity is not offered as a reviewer (headless, it cannot be held to
  reading). Mistral Vibe can be, and is offered as in Tempest: only when named.
  Tempest's environment variables for its model and effort are not read, as for
  the other agents.
- Reports are kept in the repository, in `.change-review/`, which ignores
  itself, rather than in an application's data folder.
- Only the current worktree is reviewed, not a pull request by number.
- No architecture policy: Tempest also reviews a change against its own
  architecture rules (`tempest arch`), which this skill does not have. So a
  re-review here has no architecture findings to match to the earlier ones,
  as Tempest's does by title and file, and there is no `architecture::verified`
  / `provenance_for_verified` citation path for architecture-specific short or
  spaced doc citations.
- No Rust `stage_eval` harness, private eval datasets, or desktop IDE/MCP UI:
  Tempest ships a Rust `stage_eval` CLI harness (`crates/tempest-core/examples/stage_eval.rs`)
  for live/offline stage scoring against private labeled datasets and renders
  reports in its desktop session panel (`tempest-panels`). Accelerate keeps the
  same private `harmStage` on-disk schema, public-output redaction, and exported
  JS replay/validation/comparison helpers (`harmPlan`, `harmPrompts`,
  `mapHarmRuns`, `validateHarmSaved`, `validateStagePlaced`, `compareStageRuns`,
  `comparisonStatus`, `comparisonSummary`)
  for offline verification without adding a separate IDE or Rust harness.
- Re-review: the earlier review is looked for in the folder the new report is
  saved to (the worktree's own `.change-review/`, or `--out`) and must name
  this worktree, where Tempest looks in its data folder, which holds every
  worktree's reports; either way it is the newest saved review of this
  worktree. A recorded tree or commit that is not a git object id is treated
  as not recorded and never handed to git, since a report here is a file in
  the repository's folder. Tempest's eval harness and its gardener ask for
  the whole change every time (`full`); this repository has neither. Nothing
  here shows the round in an app.
- Follow-ups: choices are kept in the main checkout's `.change-review/`
  rather than the application's data; a ticket goes to GitHub (`gh issue
  create`) unless the user names another tracker, such as Linear or ptrack,
  where Tempest uses the one of those two that the repository's settings have a
  team key for; a new session is a git worktree the agent makes, not a Tempest
  worktree.
- Tempest's tools for measuring reviews are left out with its eval harness:
  the record of how each known defect was matched to a finding, the linking of
  repair results, the dev-only capture of paired findings and the snapshots
  kept for it, and the evidence evaluator that reads them. None of them runs in
  a live review.
- Second-opinion shadow trial: opt-in config (`config.json` with
  `changeReviewSecondOpinion: true`, toggled via `second-opinion enable|disable`
  or overridden with `CHANGE_REVIEW_SECOND_OPINION=1`) and metrics
  (`change-review-second-opinion.jsonl`) live in the main checkout's
  `.change-review/` rather than Tempest's application data directory and
  Settings UI, and the inspection CLI is `change-review.mjs second-opinion
  [status|enable|disable|clear] [--json]`.
