# Intent judgment evaluation

This suite evaluates the app's judgment of the **original learner answer**,
not the quality of its correction. All cases use English as the target
language and Japanese as the native language. The 60 synthetic, everyday
cases cover 36 initial explain tasks, 16 initial condense tasks, and eight
retry tasks (six explain, two condense).

## Label rubric

- **yes:** the requested communicative function is clear and complete.
  Grammar, spelling, awkward phrasing, and register issues alone do not
  lower the label if the meaning is clear. For condense, the answer captures
  the source's key points accurately and concisely in bullets.
- **partial:** the answer makes a meaningful attempt but is missing part of
  the task (e.g. only one comparison side, an unsupported opinion, an
  incomplete sequence), is unclear, or omits/distorts a key summary point
  or retains excessive detail.
- **no:** the answer doesn't perform the requested function or summarize the
  source. Fluent text doing an unrelated communicative function, an unrelated
  answer, a copied instruction, or a generic single word can be a no.
- Retry answers are judged against the **new** prompt (and, for condense,
  the new paragraph in that prompt), never the original subject/source.
- `expected` is the canonical rubric label; a few genuinely borderline
  cases provide `accept` with two adjacent acceptable labels. Each case
  includes a note explaining its reference judgment.

## Run

Copy `.env.eval.example` to the gitignored `.env.eval` in the repository
root and fill in the HTTP API root (e.g. an OpenAI-compatible URL ending in
`/v1`), API key and model. Then:

```sh
npm run eval:intent
```

Shell environment variables take precedence over the file. The runner
supports simple `KEY=VALUE` lines, optional matching quotes and whole-line
comments. `EVAL_REPEATS` (default 1) and `EVAL_CONCURRENCY` (default 3) are
positive integers; `EVAL_FILTER` is a case-ID substring (e.g.
`retry-condense`). `EVAL_REASONING_EFFORT` defaults to `none`, matching the
app's default. Without all three required credentials the eval skips.

The runner constructs an HTTP `LlmConnection` and directly invokes
`requestFeedback` or `requestRetryFeedback`, including mistai's real
`streamChatCompletion` and the app's real JSON parsers. Only the unused
browser room transport is stubbed in Node. An empty localStorage shim
ensures the unknown-level default; no user settings are read. A request has
a three-minute deadline; the dedicated Vitest config allows two hours for a
run (raise `--testTimeout` for unusually large repeat runs). Only the app's
normal system prompt and task payload are sent, never the reference label
or eval rubric.

## Results and verification

JSON (full case records including reasons, label, repeat, latency, and
errors) and Markdown (tables and misjudged answers) are saved in
`results/`, which is gitignored. The summary is also printed. The API key
and base URL are not included in report metadata; provider error bodies
are withheld and configured secrets are redacted from retained text.

- Overall and grouped accuracy use `accept` when present, otherwise
  `expected`. Per-label precision/recall and the 3×3 confusion matrix use
  canonical `expected` labels, so an accepted alternative may still be
  off-diagonal. Severe errors count canonical yes → no / no → yes.
- Missing, invalid or empty judgments and app JSON parse errors count as
  parse failures. HTTP/transport failures are counted separately. Both
  count as incorrect and reduce recall, but neither creates a confusion
  matrix prediction. Undefined ratios are reported as N/A (JSON null).
- Consistency is the fraction of repeated cases with the same valid
  prediction across all repeats; N/A when there is only one repeat.

`npm test` includes credential-free schema/coverage, metric, configuration
and HTTP-mocked tests covering all four real feedback paths. It never runs
the live eval. The eval files are deliberately outside the production
TypeScript project; check them separately with
`npx tsc --noEmit -p tsconfig.eval.json`.
