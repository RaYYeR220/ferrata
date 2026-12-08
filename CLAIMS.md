# Claims and evidence

Every public claim Ferrata makes, with how strong the evidence is and the command that checks it. Commands run from the repo root after `npm run setup`; `.tools/relate` is `.tools\relate.exe` on Windows. Numbers are rendered from the data by `node scripts/render-docs.mjs`; `node scripts/render-docs.mjs --show <key>` prints any one of them with the file it comes from.

| Tier | Means |
|---|---|
| **REPRODUCIBLE** | Re-run it from this repository with the command shown. No key unless the row says so. Timings vary by machine. |
| **VERIFIED-LIVE** | Checked against a live external system (Neo4j's demo server, GitHub Pages) at the time stated; re-checking needs the network. |
| **MODELED** | Argued from the code or estimated, not measured. |
| **NOT-CLAIMED** | Explicitly not claimed. |

## The data and the store

| # | Claim | Tier | Evidence / command |
|---|---|---|---|
| D1 | The store holds the full ICIJ Offshore Leaks graph from Neo4j's demo server: <!-- num:store.nodes -->1,969,309<!-- /num --> nodes and <!-- num:store.rels -->3,273,524<!-- /num --> relationships. | VERIFIED-LIVE, REPRODUCIBLE | Counted on the demo server at pull time (`apps/web/src/landing/data.json`, "<!-- num:story.source -->Neo4j Labs demo server, db offshoreleaks, read-only, 2026-12-08<!-- /num -->"). `.tools/relate info -d stores/offshoreleaks` prints the store's totals, which add Ferrata's catalog and ledger nodes. |
| D2 | It was copied with `relate pull` in one paged run. | REPRODUCIBLE (network, <!-- num:measured.pullMinutes -->≈30 min<!-- /num -->) | `RELATE_TELEMETRY=0 .tools/relate pull --from scripts/neo4j.env --query scripts/pull.cypher --database stores/rebuilt`, then `npx ferrata build --store stores/rebuilt` |
| D3 | It is a Relate <!-- num:relate.version -->1.5.0<!-- /num --> directory store of <!-- num:store.mb -->171.0 MB<!-- /num --> in <!-- num:store.parts -->12<!-- /num --> Parquet parts, the largest <!-- num:store.maxPartMb -->30.3 MB<!-- /num -->, committed without LFS. | REPRODUCIBLE | `node scripts/render-docs.mjs --show store.mb` (sums `stores/offshoreleaks/manifest.json`); `node scripts/clean-store.mjs stores/offshoreleaks` asserts every file ≤ 90 MB and the store ≤ 400 MB (it also deletes parts the manifest does not reference, so run it with the store closed). |
| D4 | A single `.rl` file of the same graph would exceed GitHub's 100 MB per-file limit. | MODELED | The directory store's Parquet parts alone total <!-- num:store.mb -->171.0 MB<!-- /num -->. |
| D5 | A fresh clone opens read-only with no rebuild. | REPRODUCIBLE | In a fresh clone: `npx ferrata ui --store stores/offshoreleaks-slice` (or `npx ferrata ui` for the full graph). The WAL segment and lock files are committed (`.gitignore` keeps `stores/**/wal/*.log`). |
| D6 | Read-only openers work beside the one writer. | REPRODUCIBLE | [JUDGES.md, step 4](JUDGES.md#4-where-the-ledger-is): `ferrata ui --record` on a copy of the slice, and `.tools/relate query --read-only=live` on the same directory. |
| D7 | Ferrata never changes the ICIJ data; it writes only its catalog nodes (at build) and ledger nodes (when recording). | MODELED | The only write statements are in `packages/core/src/build.ts`, `catalog.ts` and `ledger.ts`; `ferrata ui`'s `/query` refuses writes (`npx vitest run apps/cli/test/ui.test.ts`). |
| D8 | The slice store and the browser seed are a story-centred cut of <!-- num:slice.nodes -->111,037<!-- /num --> data nodes (store <!-- num:slice.mb -->7.2 MB<!-- /num -->, seed <!-- num:seed.mb -->3.1 MB<!-- /num --> gzipped). | REPRODUCIBLE | `stores/offshoreleaks-slice/slice.json` records the rule and counts; `npx ferrata seed` re-cuts both from the full store. |

## The story

| # | Claim | Tier | Evidence / command |
|---|---|---|---|
| S1 | <!-- num:story.namesakes -->37<!-- /num --> nodes have names starting with "MOSSACK FONSECA"; <!-- num:story.exact -->2<!-- /num --> are named exactly `MOSSACK FONSECA & CO.`, one with <!-- num:story.panamaEdges -->4,364<!-- /num --> `intermediary_of` edges (Panama), the other with <!-- num:story.otherEdges -->1<!-- /num -->. | VERIFIED-LIVE, REPRODUCIBLE | Counted on Neo4j's demo server (`apps/web/src/landing/data.json`). On the store: `node scripts/smoke-full.mjs` asserts both Intermediary namesakes and the Panama one's <!-- num:story.panamaEdges -->4,364<!-- /num --> edges; on the slice, the `relate query` line in the README's Setup and run. |
| S2 | Panama namesake → `intermediary_of` → <!-- num:story.sizes.2 -->4,364<!-- /num --> companies → jurisdiction `BVI` <!-- num:story.sizes.3 -->1,372<!-- /num --> → status `Shelf company` <!-- num:story.sizes.4 -->612<!-- /num --> → their shareholders: <!-- num:story.officers -->FIRST SHAREHOLDERS LIMITED (363), CUSTODIAN LTD. (5) and CONSTANT LTD. (1)<!-- /num -->. Same counts on the slice and the full graph. | REPRODUCIBLE | `npm run e2e -w apps/web` (the workbench walk asserts each count); `node scripts/smoke-full.mjs` asserts <!-- num:story.sizes.4 -->612<!-- /num --> on the full graph, by name and by node. |
| S3 | The walk compiles to one parameterised statement, the one in the README, and runs in <!-- num:story.dbHits -->5,661<!-- /num --> db hits on the slice. | REPRODUCIBLE | From `apps/web`: `npx tsx --tsconfig ../../tsconfig.base.json scripts/landing-data.ts` re-runs the walk on the slice through the workbench's session, records the compiler's output and PROFILE, and fails if the counts differ from the whole graph's. |
| S4 | `filter('jurisdiction', '=', 'British Virgin Islands')` is refused with the fix-it `jurisdiction = 'BVI'`; over every Entity, the suggested count is the real one (<!-- num:story.bviAll -->165,428<!-- /num -->). | REPRODUCIBLE | `node scripts/smoke-full.mjs` (asserts the suggestion's count equals a direct count); `npm run e2e -w apps/web` (the refusal and its fix-it in the workbench). |

## The mechanism

| # | Claim | Tier | Evidence / command |
|---|---|---|---|
| M1 | No Ferrata surface (MCP, CLI agent, HTTP API) offers a tool that accepts Cypher. | REPRODUCIBLE | `npx vitest run apps/cli/test/mcp.test.ts` ("no cypher tool"); the tool list is `packages/agent/src/tools.ts`. The local UI server's `/query` is the page's engine transport: loopback only, token-guarded, write-refusing (M7). |
| M2 | Every value enters a compiled query as a `$param`; quotes, ampersands, unicode and Lucene syntax in names are inert. | REPRODUCIBLE | `npx vitest run packages/core/test/compile.test.ts packages/core/test/cursor.test.ts` |
| M3 | After every accepted step, the walk compiles to an executable query with a non-empty frontier that passes the grounding checker. | REPRODUCIBLE (fixture store), MODELED (full graph) | `npx vitest run packages/core/test/invariant.test.ts` runs seeded random walks and checks each step; on the full graph it holds by construction and `node scripts/smoke-full.mjs` spot-checks it. |
| M4 | Invented labels, relationship types, directions, keys and values are refused with real alternatives, never turned into an empty result. | REPRODUCIBLE | `npx vitest run packages/core/test/cursor.test.ts`; `node scripts/smoke-full.mjs` on the full graph. |
| M5 | `find` returns every exact namesake with its degree (above 50: the 50 best connected plus the total); nothing takes a hidden `LIMIT 1`. | REPRODUCIBLE | `npx vitest run packages/core/test/cursor.test.ts` ("namesakes are all returned"); `node scripts/smoke-full.mjs` (a name with tens of thousands of namesakes). |
| M6 | On the full graph a menu stays bounded: slowest `look()` <!-- num:measured.lookFull -->under 0.9 s<!-- /num -->, filters and refusals <!-- num:measured.stepFull -->under 2 s<!-- /num -->, menus ≤ 6,000 characters. | REPRODUCIBLE (≈7 GB RAM) | `node scripts/smoke-full.mjs` fails on any step over its budget. Measured on <!-- num:measured.where -->2026-12-08, Windows 11 laptop, Node 24, Relate 1.5.0 native binding; browser numbers in desktop Chrome<!-- /num -->. |
| M7 | `ferrata ui` binds 127.0.0.1, requires a per-process token on `/query`, `/names/search` and `/ledger/*`, and refuses write-class statements (`LOAD CSV` included) in every mode. | REPRODUCIBLE | `npx vitest run apps/cli/test/ui.test.ts` |
| M8 | `ferrata mcp --http` binds 127.0.0.1 and refuses non-loopback `Host` and `Origin`. | REPRODUCIBLE | `npx vitest run apps/cli/test/mcp.test.ts` |
| M9 | A recorded walk is written in one transaction (an aborted walk writes nothing); `SAW` links only real data nodes. | REPRODUCIBLE | `npx vitest run packages/core/test/ledger.test.ts` |
| M10 | Routes are recalled by vector search on the goal; a route gains a win only by confirmation, never by the agent. | REPRODUCIBLE | `npx vitest run packages/core/test/ledger.test.ts apps/cli/test/mcp.test.ts` |
| M11 | Each model call carries the walk state, not a growing transcript, so tokens per call stay roughly flat as a walk grows. | MODELED | `packages/agent/src/run.ts`; per-question token means are in the README's Results. |
| M12 | Scripts that start the relate CLI set `RELATE_TELEMETRY=0`. | REPRODUCIBLE | `git grep -n RELATE_TELEMETRY -- scripts apps/cli/src eval .github` |
| M13 | The live demo runs Relate WASM over the slice in the visitor's tab (boot <!-- num:measured.wasmBoot -->≈12–18 s<!-- /num -->). | REPRODUCIBLE, VERIFIED-LIVE after deploy | `npm run e2e -w apps/web` (WASM boot and namesake search); `.github/workflows/pages.yml` smoke-tests the deployed site. |

## The eval

| # | Claim | Tier | Evidence / command |
|---|---|---|---|
| E1 | The questions are Neo4j's `text2cypher-2025v1` test split for this database, all <!-- num:gold.questions -->115<!-- /num -->, verbatim. | REPRODUCIBLE (network) | `npx tsx eval/scripts/extract-questions.ts` (pinned dataset revision in `eval/questions/SOURCE.md`) |
| E2 | On Neo4j's own database, <!-- num:gold.empty -->9<!-- /num --> gold queries return 0 rows and <!-- num:gold.timeout -->2<!-- /num --> time out after 60 s (<!-- num:gold.date -->2026-12-08<!-- /num -->). | VERIFIED-LIVE | `npx ferrata eval fetch-gold --split test` re-runs every gold query on the demo server (it rewrites `eval/gold/`). |
| E3 | <!-- num:gold.reversedOfficerOf -->3<!-- /num --> gold queries walk `officer_of` from Entity to Officer, against its direction; <!-- num:gold.reversedOfficerOfEmpty -->3<!-- /num --> of them return 0 rows. | REPRODUCIBLE | `node scripts/render-docs.mjs --show gold.reversedOfficerOf` lists them. |
| E4 | The gold Cypher, run on this Relate store, reproduces Neo4j's answer for <!-- num:parity.identical -->95<!-- /num --> of <!-- num:parity.okGold -->104<!-- /num --> answerable questions; the headline set is <!-- num:headline.size -->95<!-- /num --> questions. | REPRODUCIBLE (≈7 GB RAM) | `npx tsx eval/scripts/parity.ts --split test` rewrites `eval/gold/parity.json` and `eval/gold/headline-set.json`. |
| E5 | The scoring rules, the answer-shape instruction and train-only tuning were recorded before any test run, and Ferrata's prompt was frozen before it. | REPRODUCIBLE | `git log --format='%h %cI %s' -- eval/questions/SOURCE.md packages/agent/src/run.ts`, against the `at` of the first lines in `eval/results/small-*.jsonl`. Tuning history: `eval/results/tuning/`. |
| E6 | Accuracy on the headline set, small tier v1: T1 <!-- num:v1.T1.acc -->35.8%<!-- /num -->, T2 <!-- num:v1.T2.acc -->34.7%<!-- /num -->, F <!-- num:v1.F.acc -->18.9%<!-- /num -->. <!-- num:v1.verdict -->The walk scored lower than one-shot text2cypher on this tier: 18.9% vs 35.8% (18 vs 34 correct of 95). Agentic text2cypher: 34.7%.<!-- /num --> | REPRODUCIBLE from cache; re-run needs `VENICE_API_KEY` | `npx ferrata eval report` (byte-identical: `git diff --exit-code eval/results/summary.json`) then `node scripts/render-docs.mjs --check`; re-run: `npx ferrata eval run --tier small --method T1` (likewise T2, F) with `--fresh`. |
| E7 | Small tier v2 (engine fixes only): F <!-- num:v2.F.acc -->pending<!-- /num -->, FR <!-- num:v2.FR.acc -->pending<!-- /num -->. <!-- num:v2.verdict -->pending<!-- /num --> | REPRODUCIBLE from cache | as E6 |
| E8 | Strong tier: T1 <!-- num:strong.T1.acc -->pending<!-- /num -->, T2 <!-- num:strong.T2.acc -->pending<!-- /num -->, F <!-- num:strong.F.acc -->pending<!-- /num -->. <!-- num:strong.verdict -->pending<!-- /num --> | REPRODUCIBLE from cache | as E6 |
| E9 | In v1, none of the queries Ferrata produced was off-schema (<!-- num:v1.F.offSchemaOfProduced -->0 / 60<!-- /num -->); it produced a query for <!-- num:v1.F.produced -->60 / 95<!-- /num --> questions, against <!-- num:v1.T1.produced -->95 / 95<!-- /num --> for one-shot text2cypher, which had <!-- num:v1.T1.offSchema -->3 / 95<!-- /num --> off-schema. | REPRODUCIBLE from cache | `eval/results/summary.json`, `hallucinated` and `produced` per run; the checker is `checkGroundingVerified` in `packages/core/src/grounding.ts`, applied to every method in `eval/src/run.ts`. |
| E10 | How v1's Ferrata walks ended: <!-- num:v1.F.outcomes -->60 of 95 produced a query (18 correct); 21 hit the step cap; 14 stopped on an engine error (9 timeouts, 5 value-size limits).<!-- /num --> | REPRODUCIBLE from cache | `node scripts/render-docs.mjs --show v1.F.outcomes` (read from `eval/results/small-F.jsonl`, with each engine error listed) |
| E11 | Small-tier spend on the headline set, v1: T1 <!-- num:v1.T1.usd -->$0.011<!-- /num -->, T2 <!-- num:v1.T2.usd -->$0.049<!-- /num -->, F <!-- num:v1.F.usd -->$0.104<!-- /num -->. | MODELED | Token usage reported by the API × the list prices in `packages/agent/src/budget.ts`; not a billing statement. |

## Not claimed

| # | Not claimed | Tier |
|---|---|---|
| N1 | That walking beats writing Cypher on accuracy. The verdicts in E6–E8 say how it compares, run by run. | NOT-CLAIMED |
| N2 | That answers are correct because their queries are grounded. Grounding rules out invented schema and values, not a wrong question. | NOT-CLAIMED |
| N3 | That Ferrata is a general text-to-Cypher compiler. | NOT-CLAIMED |
| N4 | That the slice equals the full graph. Only the story walk is checked on both. | NOT-CLAIMED |
| N5 | Run-to-run variance or statistical significance: one run per method. | NOT-CLAIMED |
| N6 | Anything about other datasets or other Relate versions than <!-- num:relate.version -->1.5.0<!-- /num -->. | NOT-CLAIMED |
| N7 | That the local servers are safe to expose beyond 127.0.0.1. | NOT-CLAIMED |
