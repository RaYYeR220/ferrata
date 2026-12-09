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

# Strong tier (recorded 2026-12-08 before the strong-tier test runs; amended after them, see Amendments)

The strong tier runs T1, T2 and F with Claude Code headless (`claude -p`, `--model sonnet`; each result line records
the model id the run reports and `claudeVersion`) on the logged-in subscription, so `usd` is 0 with
`costNote: "subscription"` and the tokens are the run's own `usage` (prompt tokens = input + cache creation + cache
read). Nothing was tuned for it: the prompts, caps, scorer and grounding check are the small tier's, unchanged since
the R3 freeze (79b163a). The harness around them is not the small tier's, though: see "What differs from the small
tier" below. `eval/src/strong.ts` holds the runner; `npx tsx --tsconfig eval/tsconfig.json eval/src/cli.ts run --tier
strong --method T1|T2|F` runs it. The T1, T2 and first F runs used Claude Code 2.1.339 (F v2: see its amendment).
The runner starts `claude` without a shell, so on Windows an npm-installed Claude Code (a `claude.cmd` shim) is not
found: pass `--claude <path>` with a native executable (the native installer's `claude.exe`).

**Same prompts.** T1: no system prompt, the T1 prompt (`eval/prompts/t1.txt` with the question) as the user message.
T2: `T2_SYSTEM` as the system prompt, the question as the user message. F (first run): the agent's `SYSTEM_PROMPT`
as the system prompt, and the small tier's first F turn (the goal, the empty walk, "Nothing yet. Make your first
step.") as the user message; F v2 differs, see its dated amendment below. `--system-prompt` replaces Claude Code's
own system prompt (an empty one leaves only its one-line SDK preamble); the user message goes on stdin.

**Tools: one MCP server per arm.** T1 has no tools (`--tools ""` turns every built-in tool off, and no MCP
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
(T2 10, F 25) is a backstop only. Refused calls are counted in `toolCalls`; T2's trace lists them (`refused: true`),
while F's trace is the walk's own steps, which a refused call never reaches. A batch of tool calls in one JSON-RPC
request is refused whole (every call counted).

**Answer rules.** T1: the last fenced Cypher block of the final reply. T2: that, else the last successful
`read_cypher` (with its parameters), as the small tier. F: the walk's last successful `answer` (its compiled Cypher and
parameters, from the server's `GET /runs/eval-strong-F.<question id>`); a walk with no answer is `step_cap` when it
reached the cap, else `gave_up`. Every candidate query is then checked, run on the full store (`runQuery`: 60 s, core's paging fallback past
Relate's 256 MB value limit) and scored by the same `scoreCandidate` as the small tier. A small-tier F answer is the first `answer` that succeeds, since its loop stops
there; over MCP the model may answer again after seeing the rows, and the last answer counts. Five F
questions were answered more than once (21331, 21975, 30688, 30754, 30892); scored on their first answer instead,
none changes (all five are wrong either way).

**What differs from the small tier.** The prompts and caps are the same; the harness around them is not:
- *F's tool text.* F sees Ferrata MCP's own tool descriptions (`apps/cli/src/mcp/session.ts`), which are shorter than
  the frozen `cursorTools` text the small tier's agent sees (`packages/agent/src/tools.ts`): `find` drops "Not for
  property values such as countries, statuses, dates or ids", and `start`, `filter` and `answer` lose their usage
  guidance. The argument schemas and their descriptions are the same, and MCP's `find` and `start` add an optional
  `goal` argument: the walk's goal is set only when the model passes one (the small tier always sets it to the
  question). In the F run, 113 of the 117 recorded walks carry a goal the model
  passed and 4 carry none.
- *The loop.* The small tier sends one message per turn (the goal, the walk so far and the last result), requires a
  tool call every turn, and runs only the first call of a turn. Claude Code keeps the whole conversation, may make
  several calls in one turn (each counts toward the cap), and may stop with a text reply.
- *Output budget.* 800 tokens per small-tier call; Claude Code's default (128,000) per strong-tier call.
- *F's tool results.* The small tier's agent caps each tool result at 6,500 characters (`packages/agent/src/run.ts`,
  lists shortened first). Ferrata's MCP server caps only `answer`, at 50 rows / 20,000 characters
  (`apps/cli/src/mcp/session.ts`), and passes its other results on uncut (menus are fit by the cursor itself on
  both tiers).
- *T2's tools.* The small tier emulates Relate's two tools in process (`get_schema` from Ferrata's catalog,
  `read_cypher` capped at 50 rows / 8,000 characters). The strong tier calls Relate's own server: its `get_schema`
  lists every label in the store, Ferrata's catalog labels included (the model queried them in 21114 and 21321;
  no final query uses them), and its `read_cypher` returns every row (30559 got 67), although `T2_SYSTEM` says at
  most 50.
- *Sampling and reasoning.* The small tier runs at temperature 0. `claude -p` sends no temperature, top_p or top_k
  (a captured request carries the model, system prompt, messages, tools, `max_tokens`, `output_config` with the
  effort, metadata and `stream`), so the strong tier samples at the API's defaults. Thinking is off on both tiers;
  the effort setting (`medium`) has no small-tier counterpart.

*Amendment 2026-12-09, strong F v2.* The bullets above describe the first strong F run (`strong-F.jsonl`). Ferrata's
MCP server now takes its tool text from the agent itself: every cursor tool's description and argument schema is
`cursorTools`' (`toolDefs` in `apps/cli/src/mcp/session.ts`), and the server's MCP `instructions` are the agent's
frozen `SYSTEM_PROMPT` (`mcpInstructions`), verbatim except two deletions (`MCP_DROPPED`), nothing reworded: the
line that describes the agent's own loop ("Every turn you see the goal, the steps taken so far, the current walk and
the result of your last step. Call exactly one tool."), and the sentence "Never reply with plain text." (it keeps
that loop from ending without a tool call; a client that answers a person must be free to present rows or explain a
refusal in text). Claude Code puts server instructions in the conversation's system note, after its environment
lines, under "# MCP Server Instructions" and "## ferrata" (captured with Claude Code 2.1.340), so the F arm sends no
system prompt of its own (`--system-prompt ""`); its user message is unchanged. The second run, `strong-F.v2.jsonl`,
uses that server with the same model, caps and isolation, its walks tagged `eval-strong-F-v2.<question id>`
(`--run-tag v2`). Its tool text and guidance are the small tier's but for the two deletions. What still differs: the
loop (above), the output budget (above), the optional `goal` (above), the two deletions, and where the guidance sits
(a system note in the conversation, not the system prompt). Claude Code had updated itself to 2.1.340 by then; each
result line records the version it ran with.

**Isolation.** Each question is its own `claude -p` from an empty directory outside the repo, with
`--setting-sources project` (no user settings; the directory has no project settings), `--settings
{"disableAllHooks":true}`, `--disable-slash-commands`, `--no-session-persistence`, `--permission-mode dontAsk`, and
the environment switches `CLAUDE_CODE_DISABLE_CLAUDE_MDS`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY`,
`CLAUDE_CODE_DISABLE_ADVISOR_TOOL` (a server-side tool that would consult another model) and
`CLAUDE_CODE_DISABLE_THINKING` (the small tier runs with thinking off for every method). `--effort medium` pins
Claude Code's default. The environment is an allowlist (`ENV_ALLOW` in `eval/src/strong.ts`: OS paths and home,
temp, locale, proxy and CA settings, `CLAUDE_CONFIG_DIR`) plus those switches, so no `ANTHROPIC_*` variable and no
other `CLAUDE*` variable of a parent session reaches the run. A captured request
holds Claude Code's one-line SDK preamble, the method's system prompt, the method's tools, a short environment note
(working directory, platform, date) and an account note; no files, memory, skills or other tools.

**Store.** The baselines (T1, T2) ran, and were scored, against the committed store (a `git archive` copy of
`stores/offshoreleaks` at the commit the runner was committed in): its schema includes Ferrata's catalog labels
(`FerrataCatalog`, `FLabel`, `FRelType`, `FProp`, 176 nodes), and it has no recorded walks. Relate's `get_schema`
lists every label in the store, and walks recorded by other runs (`Walk`, `Step`, `Route`) hold questions and their
queries, so T2 must not see a store that has them; the runner refuses T1 and T2 on a store with any `Walk`, `Step` or
`Route` node, before the first `claude -p`. F runs on the working store with `--record`, like the small tier:
its walks go into the same ledger as the small tier's, told apart by `runId` (`eval-strong-F.<question id>` here,
`eval-small-F` there); the store is opened once, by the runner, and closed when the run ends.

**Runs.** Concurrency 3. A run first generates every question (one line per question in
`eval/.cache/strong/`), then opens the store once to score; both phases resume, so no question is sent twice. A
usage or rate limit, or a login failure (401 / 403, "Please run /login"), stops the run without recording the question
it hit; overloaded or dropped runs are not recorded either (the resume runs them). A T2 or F session in which no tool
call reached the server is an infrastructure failure, not an attempt: the run stops without recording it. A
`claude -p` error that is the model's own (for example a refusal) is recorded as an `llm:` method error and the
question counts as wrong.

**Amendments (after the strong-tier runs).** Added after the runs, none of them changing a run: the F run tag
`eval-strong-F.<question id>` and the Store paragraph's wording (3f4963e, before the F run); then, after a methodology check, "What
differs from the small tier", the sampling line, the answer-rule note on repeated answers, the trace and `/runs`
wording, the Claude Code version, the environment allowlist, the login and infrastructure stops, the walk check for
T1 and T2, and batch refusal in the gateway. The runs in `eval/results` were made before those last guards; the
environment they had held no `ANTHROPIC_*` variable, no stop condition occurred, every T2 and F session reached its
server, and T1 and T2 ran on a store without walks. Generation lines made before `claudeVersion` existed were stamped
2.1.339 (the binary was unchanged from 2026-12-07 22:28 through the runs). T1, T2 and F were then all rescored from
their generation files with the current executor (`runQuery` with core's paging fallback), without new model calls.

# FR: routes learned on train

*Amendment 2026-12-09, route labels.* FR's routes were won only by train walks, but a route's goal (the text
`routes()` matches on) was set when the route was first created, not when it first won. So 15 of the 27 won routes
carried a goal other than their winning train walk's: 13 a test question's text (9 set verbatim when a v1 small-tier F
test walk first created the route, 3 verbatim by the ledger backfill, 1 the strong-tier F agent's paraphrase of test
30555) and 2 other train questions'. Effect on the reported FR run (`small-FR.jsonl`): none measurable. FR scored the same
as F v2, which uses no routes, on all 14 exposed questions (the test questions whose text a won route carried), and
the FR run made one `routes` call in total. Fixed after the run: a route's first win
sets its goal (08bf95b), the backfill never touches won routes, and the 15 were relabelled in the committed store
(30eaeb9). FR was not re-run.
