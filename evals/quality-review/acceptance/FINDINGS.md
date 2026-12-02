# Quality-review black-box acceptance

## Suspected defects

None reproduced.

## Spec gaps

- **Gap 1 — Finding path canonicalization.** README lines 103–108 specify
  confidence clamping and integer-line validation. Lines 217–220 refer to the
  pinned matcher without saying whether the harness must remove a leading `./`
  or fold case before judging. The ID/text probe observed `./Config.txt`,
  `CONFIG.txt`, and `config.txt` unchanged in judge prompts. All three findings
  remained independently addressable. The test accepts either preserved or
  canonicalized spelling.
- **Gap 2 — Clean must-fix denominator.** README lines 245–249 say “The report
  includes clean must-fix rate and error count” and “Errors never count as clean
  passes.” The denominator is unstated. The fixture got 1/3, using the three
  successful clean samples and counting the failed clean sample separately as
  one error. Counting every attempted clean sample would give 1/4. The aggregate
  test documents and checks the successful-trial interpretation.
- **Gap 3 — Direct reviewer options.** README lines 91–101 document
  `runReviewer(opts)` and its default timeout, and lines 302–311 describe CLI
  spend flags. The direct-call option names and budget shape are missing. The
  timeout test uses `promptFile`, `timeoutMs`, and `budget: { max, used }`, verified
  through direct calls, with a fake executable supplied through `bin`.

## Passed probes

- **Mixed run.** Four synthetic case repos, two required gold defects per defect
  case, and two reviewer samples per case. Five successful and three failed
  trials all appeared in the same run. Nonempty mixed-run samples contained
  three findings each.
- **Normalization and severity.** Confidence −0.4 and 1.3 clamped to 0 and 1.
  Lines −1, 0, and 2,147,483,647 survived. Both judges mapping a major or blocker
  caught the gold. Both mapping a minor yielded an underrated miss.
- **ID and text isolation.** Literal `G1`, `F1`, and `G2` in finding text did
  not alter generated IDs or the resulting recall. Unknown gold, unknown
  finding, duplicate gold, and wrong entry count each retried once per judge
  and scored as unjudged. A shared finding went to the higher-confidence gold.
  A valid retry scored successfully.
- **Oracle controls and arithmetic.** An exact finding caught one of two golds.
  Valid empty findings with null mappings caught zero of two. Mixed recall was
  1/4, with zero unjudged trials. Clean must-fix was 1/3 with one clean error.
  The aggregate counted two defect failures and one clean failure. The failure
  report listed all three failed samples by case, sample, and class, and two
  excluded required golds for the case that had no successful trial.
- **Runtime failure and timeout.** A failure event on exit zero overrode an
  empty success payload. A timed-out reviewer persisted as `cancelled` with
  null findings and appeared in both the metrics and failure reports.
- **Spend and cache.** Missing confirmation, missing cap, and insufficient caps
  were refused before fake executables launched. Explicit caps also applied to
  dry runs. Identical samples shared one request per judge while both counted in
  recall. Partial cache required both spend flags for the missing request.
  Fully cached scoring worked without either flag. Malformed JSON and an
  unknown cached finding ID were rejected without launches. Validation sampling
  made zero calls with a zero-call cap.
- **Auth redaction.** A three-character fake Claude token emitted in stderr and
  a finding was absent from all written trial artifacts.

## Final suite run

`node --test 'evals/quality-review/acceptance/*.test.mjs'`

```text
ℹ tests 24
ℹ pass 24
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```
