# Properties block evaluator

Run with Node.js and a local Git that supports `git cat-file --batch -Z`.

```sh
node evals/property-diff/measure.mjs --repo <clone> --cases <cases.json> --split <split> --out <dir>
node evals/property-diff/measure.mjs --repo <clone> --recent <N> --tip <sha> --out <dir>
node --test evals/property-diff/
```

Pass the clone root as `--repo` and a directory outside the clone as `--out`.
The evaluator creates the output directory if needed. It reads tracked files at
each commit with `ls-tree` and one `cat-file` batch, then caches extracted
snapshots by commit SHA. It operates offline without checking out revisions.

Case-file mode selects rows from the JSON object's `cases` array whose `split`
matches. Each case supplies `id`, `base`, `head`, `split`, `source` and
`defects`. The first `pr #<number>` in `source` supplies the PR number.
Recent mode uses the first-parent history from the supplied tip, newest first,
with IDs `commit-<first seven SHA characters>` and bases `<head>^1`. A trailing
`(#<number>)` in the subject supplies the PR number. Cases without a PR match
have `pr: null`. A failed base or head read produces `ok: false` and a reason.

## Slices

Each entry has `slice`, `key`, `change` (`added`, `removed` or `modified`)
and `path`. Text extractors use lexical patterns. Non-test paths exclude
segments named `test`, `tests`, `__tests__`, `spec` or `fixtures` and basenames
containing `.test.`, `.spec.` or `_test.`.

| Slice | Compared properties |
| --- | --- |
| `deps` | String versions in `dependencies`, `devDependencies`, `peerDependencies` and `optionalDependencies` in each tracked `package.json` outside paths containing `node_modules/`. Keys are `<section>:<name>`. Invalid JSON on either side skips that path and marks `deps` in `notChecked`. |
| `ci` | Direct `.yml` and `.yaml` files under `.github/workflows/`. Added or removed files yield only `workflow:<path>`. In retained files, jobs under top-level `jobs:` use the first indentation width. A job block runs through the line before the next nonblank line at equal or lesser indentation. Compare block text under `job:<path>#<jobid>`. |
| `env` | Whole-tree set of `[A-Z][A-Z0-9_]*` names after `process.env.`, `Bun.env.` or `import.meta.env.`, or in single- or double-quoted `process.env[...]` accesses. Scan non-test `.ts`, `.tsx`, `.js`, `.mjs` and `.cjs` source. |
| `schema` | SQL files under `src/db/migrations/`. Added files yield one entry per case-insensitive CREATE TABLE, ALTER TABLE, DROP TABLE, CREATE INDEX or DROP INDEX match, with applicable IF NOT EXISTS, IF EXISTS and UNIQUE clauses accepted. Keys are `<verb>:<name>` with hyphenated verbs and double quotes or backticks stripped from names. Added files without matches and modified or removed files use `migration:<path>`. |
| `routes` | Set of single-, double- or backtick-quoted literals in non-test files under `src/server/`. The whole literal is `/api`, `/webhooks`, `/mcp` or `/worker`, optionally followed by a slash and zero or more characters other than whitespace, quotes or backticks. Backticks containing interpolation are skipped. |
| `cli` | Same literal rules in non-test files under `src/cli/`, matching `^--[a-z][a-z0-9-]+$`. |
| `config` | Fields at the first indentation width of the brace-delimited `export interface Config` body in `src/config.ts`. Accept identifier fields with optional `readonly` and `?`. Compare text after the colon through the line where brace, bracket and parenthesis nesting closes, after stripping comments and collapsing whitespace. A missing file or interface on either side marks `config` in `notChecked`. |
| `exports` | Per non-test `.ts` and `.tsx` file under `src/`, compare names of exported functions, classes, interfaces, types, enums and variable declarations, as well as local export-list names after aliasing. Accept the specified default, async, abstract and declare forms. Anonymous default exports use `default`. Skip re-export lists with `from`. Keys are `<path>#<name>`. Pair additions and removals of the same name across files one-to-one, drop the paired entries and count each pair as one move. |

Set slices use the lexically first path at the revision where the key is
present. Moving an occurrence without changing set membership produces no entry.
Primary entries use the first seven slices and are sorted by slice, key and path.
Exports and their moves are reported separately.

## Fixes and outputs

Fix SHAs are deduplicated 7–40 digit hex strings following `fixed in` in defect
`adjudication` strings. For P3, every fix must resolve to a commit descended
from or equal to head. Union the primary keys of each head-to-fix diff by
`{slice,key}`. `fixTouchesProperty` records whether the union is nonempty and
`fixSameKey` records whether it intersects the case's primary keys. Both fields
are null when there are no valid fixes or the fix comparison cannot be read.

- `blocks.jsonl` records each selected case in input order with `id`, `pr`,
  `base`, `head`, `ok`, `reason`, `entries`, `exports`, `exportsMoves`,
  `notChecked` and the two fix fields.
- `summary.json` also goes to stdout. It shows the count of ok cases, the
  primary nonempty count and rate, and two-sided Wilson 95% intervals with
  z = 1.959964. Each PR contributes one unit if it has an ok case and is
  nonempty if any such case is. Each ok case with a null PR is its own unit.
  The summary also counts cases with entries for each primary slice, the median
  and p90 of nonempty block sizes using linear interpolation, cases with export
  entries, total export moves, valid fix comparisons and their true outcomes,
  and `notChecked` counts by slice. Rates, intervals and quantiles with no
  observations are null (an empty interval is `[null, null]`).
- `sample.json` draws up to ten entry occurrences uniformly without replacement
  from the flattened primary entries of ok cases in block order. A partial
  Fisher–Yates shuffle uses Mulberry32 seeded with 20261204. Each row has
  `caseId`, `base`, `head` and `entry`.
