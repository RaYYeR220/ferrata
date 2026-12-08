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
