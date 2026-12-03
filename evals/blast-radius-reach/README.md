# Blast-radius reach eval

Measure how often different reviewer reach lists include the files a later fix touched outside a PR diff. The two stages use Node ESM and local Git with zero npm dependencies or paid calls. Use a local working clone and place the output directory outside it.

```sh
node evals/blast-radius-reach/measure.mjs \
  --repo /path/to/clone --cases /path/to/cases.json --split test \
  --stage eligibility --out /path/to/results

node evals/blast-radius-reach/measure.mjs \
  --repo /path/to/clone --cases /path/to/cases.json --split test \
  --stage arms --out /path/to/results
```

Both commands accept a JSON object with a `cases` array. Each case has `id`, `base`, `head`, `split`, and `defects`. Each defect has `file` and `adjudication`. The arms stage accepts `--hr /path/to/human-review.mjs`. Its default is `skills/human-review/scripts/human-review.mjs` in the repository containing this evaluator. Each Git operation reads the selected clone without checking out revisions.

## Targets and eligibility

- **D** is the set from `git diff --name-only --no-renames base head`.
- **Fix commits** are the union of `git rev-list --first-parent --no-merges head..<fix>` for each fix SHA. Extract 7–40 hex SHAs after `fixed in` from adjudications and deduplicate them across defects. Defects without a fix SHA still contribute to T2. **F** is the union of the paths from `git diff-tree --no-commit-id --name-only -r --no-renames <commit>` for these commits.
- **EXCLUDE** covers test path segments `test`, `tests`, `__tests__`, and `spec`, and basenames containing `.test.`, `.spec.`, or `_test.`. It also covers `*.md`, anything under root-level `evals/`, and the lockfile basenames `bun.lockb`, `bun.lock`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, and `go.sum`.
- **MergeAtlas noise**, also covered by EXCLUDE, matches the patterns below. Only the last pattern is case-insensitive.

  ```text
  (^|/)(__snapshots__|goldens?)/
  \.(snap|golden|lock|min\.js|min\.css|map)$
  (^|/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|go\.sum)$
  (^|/)(CHANGELOG|CHANGES|HISTORY|RELEASES?|NEWS)(\.(md|markdown|txt|rst|adoc))?$
  ```

- **T** consists of paths in F outside D that exist in `git ls-tree -r --name-only head` and pass EXCLUDE.
- **T2** consists of defect paths outside D that pass EXCLUDE, regardless of whether they exist at head.
- **Eligibility** requires that the base, head, and every fix SHA resolve to commits via `git cat-file -e <sha>^{commit}`, each fix passes `git merge-base --is-ancestor head fix`, and T is non-empty.

The eligibility stage writes `eligibility.json`, an array of records with `id`, `eligible`, `reason`, `|D|`, `|T|`, and `|T2|`. Reasons are `unresolved_base`, `unresolved_head`, `unresolved_fix`, `fix_not_descendant`, or `empty_T`. Counts that cannot be determined are `null`. Stdout contains only aggregate counts for the requested split, including ineligible counts by reason, total and median |T|, and the number of cases with non-empty T2. The median uses known |T| counts, including zero. This stage computes eligibility without running any arms.

## Arms

All final arm lists contain unique paths outside D that exist at head and pass EXCLUDE.

- **A** invokes `node <hr> collect --base <base> --head <head> --no-uncommitted --out <scratch>` from the clone. Each invocation gets a fresh directory under `<out>/hr/<case-id>/`, encoding special characters in the case ID. A uses the paths in `diff.json` at `blast.symbols[*].outside.at[*].path`. The evaluator records `blast.notes` and the searched symbol names.
- **A-all** (`A_all` in JSON) uses `git grep -l -w -F -e <name> <head>` for every searched symbol name and strips the head prefix from each matching path.
- **B** uses `git log -n 200 --format=%x00 --name-only --no-renames --full-diff <head> -- <path>` separately for each path in D. Split the log on NUL and drop the preamble. Each commit contributes a set of non-empty file lines, and commits touching more than 50 files are dropped. Count files at head outside D that pass the MergeAtlas noise regex. For each changed file, take the ten highest counts with first-seen ties, keeping counts of at least three and at least 30% of retained commits. Union the results, then apply EXCLUDE.
- **C** extracts terms from added and removed hunk lines in `git diff --no-renames -U0 base head`. Terms include identifiers matching `[A-Za-z_$][A-Za-z0-9_$]*` of length at least four after excluding the JS, TS, Python, Go, and Ruby keyword and common-builtin list in `metrics.mjs`. Single-, double-, and backtick-quoted one-line literal contents qualify at lengths 3–80 with at least one letter. Keep the first 400 unique terms in source order and record whether the list was capped. Search each term with case-sensitive `git grep -l -w -F -e <term> <head>`. Drop and log terms whose hits exceed 30 distinct paths outside D, before scoring exclusions. Union the remaining hits.
- **BC** is B ∪ C. **ABC** is A ∪ B ∪ C.

## Arms outputs

- `arms.jsonl` has one row per eligible case with the arm lists, T, T2, broad terms and counts, the term cap flag, and Human Review notes and symbol names. Path lists are sorted.
- `summary.json` and stdout report macro recall of T as the mean of case recalls, micro recall as total T hits divided by total |T|, and macro recall of T2 over cases with non-empty T2. They also report median and p90 list size and yield, measured as ten times total T hits divided by total listed paths. Undefined rates and percentiles are `null`. Percentiles interpolate linearly between adjacent ranks.
- The summary reports paired 95% percentile bootstrap intervals for the macro recall differences BC−A, B−A, C−A, A-all−A, and ABC−A. Each of the 10,000 resamples draws eligible cases with replacement, sharing the same drawn cases across arms. Mulberry32 uses seed 20261203.
- `t-sample.json` contains up to ten distinct `{id, file}` pairs from T sampled without replacement for a hand check. It continues from the same seeded PRNG after the bootstrap.

## Tests

```sh
node --test evals/blast-radius-reach/
```

The integration test creates a throwaway Git repository and passes a fake `--hr` script that writes the minimal `diff.json` used by the evaluator. To also exercise the repository's real Human Review script against that same throwaway fixture, run:

```sh
BLAST_REACH_TEST_REAL_HR=1 node --test evals/blast-radius-reach/
```
