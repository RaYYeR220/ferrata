# Question source

- Dataset: `neo4j/text2cypher-2025v1` on Hugging Face, https://huggingface.co/datasets/neo4j/text2cypher-2025v1
- Pinned revision: `d88b8a7d477c8c1809218f6c566bd31f1ad1e504`
- Files: `data/test.parquet`, `data/train.parquet`
- Filter: `database_reference_alias == 'neo4jlabs_demo_db_offshoreleaks'` gives 115 test and 921 train items.
- License: Apache-2.0 (dataset). The underlying ICIJ Offshore Leaks data is ODbL + CC BY-SA.
- Reproduce: `npx tsx eval/scripts/extract-questions.ts` (the only step that needs the network).

`offshoreleaks-test.json` holds all 115 test questions. `offshoreleaks-train-sample.json` holds 150
items drawn from the 921 train items: sort by `instance_id`, Fisher-Yates shuffle driven by
mulberry32 seeded with `20261208`, take the first 150, sort by id again.

The dataset stores Cypher with literal two-character escapes (backslash-n and backslash-quote); the
extractor turns them into real newlines and quotes.

# Gold answers

`eval/gold/*.json` hold the result of each gold Cypher run on Neo4j's public demo server
(Query API v2, db `offshoreleaks`), normalized so nodes are their ICIJ `node_id` and relationships are
`[type, startNodeId, endNodeId]`. Statuses: `ok`, `empty` (0 rows), `timeout` (60 s), `error`.
Only `ok` entries are scored. Answers over 500 rows are stored as a row count plus hashes.
Re-fetch with `npx tsx eval/src/cli.ts fetch-gold`.
`eval/gold/parity.json` records how many `ok` gold queries give identical normalized results on the committed Relate store.

# Headline set

`eval/gold/headline-set.json` marks each question `headline: true` when the gold status is `ok` AND the
Relate store reproduces the gold (parity `identical`) AND the question is not unverifiable. Unverifiable means
LIMIT without ORDER BY whose unlimited pool reached the 5,000-row cap (`rowsNoLimitTruncated`) or could not be
fetched; `score()` returns reason `unverifiable` for those. Rebuilt by `npx tsx eval/scripts/parity.ts`.

# ORDER BY tie rule

For gold queries with ORDER BY, exact row order is `match`. The rule accepts any reordering of the same rows: if the
order differs but the candidate's row multiset equals the gold's, the answer is correct with reason `match_tie_order`.
It exists for ties at equal sort keys, which two engines may order differently, but it cannot tell a tie from a wrong
sort direction, so `eval/results/summary.json` counts `match_tie_order` separately for every method. Ties that swap
different rows in or out at a LIMIT cut-off stay `mismatch` (documented limitation). The rule lives in `score()` and
applies to every method alike.

# Pre-registered rulings (2026-12-08T12:29Z, before any full test run)

Recorded after the 5-question model pilot (`eval/results/pilot.json`) and before any T1, T2, F or FR run on the
test questions. They apply identically to every method and tier.

**R1. Set semantics.** Rows are compared as sets: duplicate rows are ignored on both sides. Duplicates come from path
multiplicity and parallel edges, not from meaning. Without ORDER BY, the candidate's distinct rows must equal the gold's
distinct rows. With ORDER BY, both sides are de-duplicated keeping first occurrences and compared as sequences; the
reordering rule (`match_tie_order`) is unchanged. LIMIT without ORDER BY: the candidate's distinct rows must be a
subset of the unlimited gold pool and as many as the gold's distinct rows. Gold answers stored as digests carry
set digests too (`rowsDigest.set`, `rowsDigest.orderedSet`, `distinctCount`), refreshed from the same Neo4j server
and checked against the stored multiset digest. Parity and the headline set are recomputed with this scorer.

**R2. One answer-shape instruction.** The same sentence is appended to the T1 prompt, the T2 system prompt and the
Ferrata agent's system prompt:
"Return whole nodes when the question asks for entities, officers, intermediaries or addresses; return a property
only when the question names that property; keep every matching row unless the question asks for distinct/unique
values or a count."

**R3. Tuning on train only.** Ferrata's system prompt and tool descriptions may be tuned on a fixed 30-question
subset of `offshoreleaks-train-sample.json`, in at most 3 iterations, and are then frozen (committed) before any test
run. Subset: the train-sample questions whose gold status is `ok`, sorted by id, Fisher-Yates shuffled with
mulberry32 seeded with `20261209` (`seededSample` in `eval/scripts/extract-questions.ts`), first 30. Test questions
are never looked at while tuning. Train accuracy per iteration (F) and T1 once on the same 30 are reported in
`eval/results/tuning/`.

# Strong tier (recorded 2026-12-08, before the strong-tier test runs)

The strong tier runs T1, T2 and F with Claude Code headless (`claude -p`, `--model sonnet`; each result line records
the model id the run reports) on the logged-in subscription, so `usd` is 0 with `costNote: "subscription"` and the
tokens are the run's own `usage` (prompt tokens = input + cache creation + cache read). Nothing was tuned for it:
the prompts, tools, caps, scorer and grounding check are the small tier's, unchanged since the R3 freeze (79b163a).
Only the transport differs. `eval/src/strong.ts` holds the runner; `npx tsx --tsconfig eval/tsconfig.json
eval/src/cli.ts run --tier strong --method T1|T2|F` runs it.

**Same prompts.** T1: no system prompt, the T1 prompt (`eval/prompts/t1.txt` with the question) as the user message.
T2: `T2_SYSTEM` as the system prompt, the question as the user message. F: the agent's `SYSTEM_PROMPT` as the
system prompt, and the small tier's first F turn (the goal, the empty walk, "Nothing yet. Make your first step.") as
the user message. `--system-prompt` replaces Claude Code's own system prompt; the user message goes on stdin.

**Same tools, one MCP server per arm.** T1 has no tools (`--tools ""` turns every built-in tool off, and no MCP
server is configured). T2 has Relate's own MCP server (`relate serve -d <store> --read-only --mcp <port> --auth none
--query-timeout-secs 60`, 60 s as the small tier's statement timeout), whose read-only surface offers exactly
`get_schema` and `read_cypher`. F has Ferrata's MCP server over HTTP (`startMcp`, what `ferrata mcp --http <port>`
runs), with the small tier's F tools (`find start focus look filter hop filter_rel back connect answer`) allowed and
`routes`, `confirm` and `reset` removed (`--disallowedTools`). `--strict-mcp-config` loads only the arm's server
(`eval/mcp/relate.json`, `eval/mcp/ferrata.json`, each tagged `?run=`: the question id for T2,
`eval-strong-F.<question id>` for F, which Ferrata records as the walk's `runId`).

**Same caps.** Claude Code reaches the arm's server through a gateway in the runner that counts `tools/call`
requests per question and answers every call past the cap itself, as an MCP tool error, without sending it on:
T2 after 6 tool calls (with the small tier's `LIMIT_REACHED` text: reply now with the final Cypher), F after 20
cursor steps ("the step cap of 20 is reached; the walk is over"). Neither server is changed. `--max-turns`
(T2 10, F 25) is a backstop only. Refused calls are counted in `toolCalls` and kept in the trace.

**Same answer rules.** T1: the last fenced Cypher block of the final reply. T2: that, else the last successful
`read_cypher` (with its parameters), as the small tier. F: the walk's last successful `answer` (its compiled Cypher and
parameters, from the server's `GET /runs/<question id>`); a walk with no answer is `step_cap` when it reached the cap,
else `gave_up`. Every candidate query is then checked, run on the full store (60 s) and scored by the same
`scoreCandidate` as the small tier. A small-tier F answer is the first `answer` that succeeds, since its loop stops
there; over MCP the model may answer again after seeing the rows, and the last answer counts.

**Isolation.** Each question is its own `claude -p` from an empty directory outside the repo, with
`--setting-sources project` (no user settings; the directory has no project settings), `--settings
{"disableAllHooks":true}`, `--disable-slash-commands`, `--no-session-persistence`, `--permission-mode dontAsk`, and
the environment switches `CLAUDE_CODE_DISABLE_CLAUDE_MDS`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY`,
`CLAUDE_CODE_DISABLE_ADVISOR_TOOL` (a server-side tool that would consult another model) and
`CLAUDE_CODE_DISABLE_THINKING` (the small tier runs with thinking off for every method). `--effort medium` pins
Claude Code's default. The parent's `CLAUDE*` variables and any Anthropic API key are dropped. A captured request
holds Claude Code's one-line SDK preamble, the method's system prompt, the method's tools, a short environment note
(working directory, platform, date) and an account note; no files, memory, skills or other tools.

**Store.** The baselines (T1, T2) ran, and were scored, against the committed store (a `git archive` copy of
`stores/offshoreleaks` at the commit the runner was committed in): its schema includes Ferrata's catalog labels
(`FerrataCatalog`, `FLabel`, `FRelType`, `FProp`, 176 nodes), and it has no recorded walks. Relate's `get_schema`
lists every label in the store, and walks recorded by other runs (`Walk`, `Step`, `Route`) hold questions and their
queries, so T2 must not see a store that has them. F runs on the working store with `--record`, like the small tier:
its walks go into the same ledger as the small tier's, told apart by `runId` (`eval-strong-F.<question id>` here,
`eval-small-F` there); the store is opened once, by the runner, and closed when the run ends.

**Runs.** Concurrency 3. A run first generates every question (one line per question in
`eval/.cache/strong/`), then opens the store once to score; both phases resume, so no question is sent twice. A
usage or rate limit stops the run without recording the question it hit; overloaded or dropped runs are not recorded
either (the resume runs them). A `claude -p` error that is the model's own (for example a refusal) is recorded as an
`llm:` method error and the question counts as wrong.
