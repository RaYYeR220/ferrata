# Challenge checklist

Each judging criterion, and where to look or what to run for it. Commands run from the repo root after `npm run setup`. The 5-minute path is [JUDGES.md](JUDGES.md); evidence tiers are in [CLAIMS.md](CLAIMS.md).

## Relate & connected context (30)

| What | Where / command |
|---|---|
| Relate is the engine of every surface: the CLI, the MCP server, the workbench (native over HTTP locally, WASM in the browser) and the eval | `packages/engine-native`, `packages/engine-wasm`, `packages/engine-http`; one `Engine` seam in `packages/core/src/engine.ts` |
| The committed persistent store, **directory mode**, and why | `stores/offshoreleaks/` (<!-- num:store.mb -->173.3 MB<!-- /num -->, <!-- num:store.parts -->12<!-- /num --> parts); README, [How it uses Relate](README.md#how-it-uses-relate) |
| Pulled from Neo4j with `relate pull` | `scripts/pull.cypher`, `scripts/neo4j.env`; CLAIMS D2 |
| Connected context: answers come from walking real relationships, one typed choice at a time, with counts served by the store | `packages/core/src/cursor.ts`, `menu.ts`; workbench Walk tab |
| The ledger is part of the graph: walks link to the data nodes they saw and answered with, and become routes recalled by vector search | `packages/core/src/ledger.ts`, `routes.ts`; JUDGES [step 4](JUDGES.md#4-where-the-ledger-is) |
| Relate features in use: read-only opens beside one writer, statement timeouts, `PROFILE`, explicit transactions, `COUNT { }`, `SHORTEST k`, range / fulltext / vector indexes, `SEARCH … VECTOR INDEX`, WASM in a Web Worker | README, [The Relate features it depends on](README.md#the-relate-features-it-depends-on) |
| Easy to follow, run and explore | `npm run setup`, then `npx ferrata ui --store stores/offshoreleaks-slice` (ready in <!-- num:measured.uiSlice -->≈2 s<!-- /num -->); no install: <!-- num:links.pagesApp.link -->[https://rayyer220.github.io/ferrata/app/](https://rayyer220.github.io/ferrata/app/)<!-- /num -->; your agent: `claude mcp add ferrata -- npx ferrata mcp --store ./stores/offshoreleaks-slice` (or `./stores/offshoreleaks` on a 16 GB machine; the server answers at once and opens the store in the background); Relate itself: `.tools/relate info -d stores/offshoreleaks` |

## Functionality & completeness (25)

| What | Where / command |
|---|---|
| CLI: `build`, `ask`, `walk`, `mcp`, `ui`, `eval`, `routes`, `seed` | `npx ferrata --help`; `apps/cli/` |
| MCP server, stdio and streamable HTTP, per-session walks, catalog resource `ferrata://catalog`; answers `initialize` at once while the store opens | `npx ferrata mcp`; `apps/cli/src/mcp/`; `npx vitest run apps/cli/test/mcp.test.ts` |
| Workbench: search, menus, facets, refusals with fix-its, live compiled Cypher with params and PROFILE, Connect, Replays, Routes, Eval | `npx ferrata ui`; `apps/web/src/app/`; `npm run e2e -w apps/web` |
| Zero-install demo on Relate WASM | <!-- num:links.pagesApp.link -->[https://rayyer220.github.io/ferrata/app/](https://rayyer220.github.io/ferrata/app/)<!-- /num -->; `.github/workflows/pages.yml` (deploy, then a smoke test against the live URL) |
| Works on the full graph within budgets | `node scripts/smoke-full.mjs` (peak <!-- num:measured.ramFull -->≈8.3 GB<!-- /num --> of RAM): `look()` <!-- num:measured.lookFull -->under 0.9 s<!-- /num -->, steps <!-- num:measured.stepFull -->under 2 s<!-- /num -->, the story walk asserted |
| Tests | `npm test`; `npm run e2e -w apps/web`; `node --test scripts/test/render.test.mjs` |
| Eval harness: gold fetch, parity, pilot, tuning, runs, report | `npx ferrata eval --help`; `eval/src/` |

## Usefulness (20)

| What | Where / command |
|---|---|
| A real user and problem: questioning a sensitive leak offline, without writing Cypher, often through a small or local model | README, [Use case](README.md#use-case) |
| The failure it prevents, on real data: <!-- num:story.exact -->2<!-- /num --> exact namesakes (<!-- num:story.panamaEdges -->4,364<!-- /num --> vs <!-- num:story.otherEdges -->1<!-- /num --> companies), `'British Virgin Islands'` vs `'BVI'` | JUDGES [step 2](JUDGES.md#2-walk-the-graph-2-minutes); CLAIMS S1, S4 |
| Measured against writing Cypher on Neo4j's own benchmark, with the negatives stated | README, [Results](README.md#results) and [Honest limits](README.md#honest-limits). Strong tier: Ferrata <!-- num:strong.F.correct -->34 / 95<!-- /num --> vs one-shot <!-- num:strong.T1.correct -->32 / 95<!-- /num --> and agentic <!-- num:strong.T2.correct -->33 / 95<!-- /num -->, <!-- num:strong.verdictShort -->on par with one-shot text2cypher<!-- /num --> (within noise; never claimed as a win). Small tier: <!-- num:small.F.correct -->24 / 95<!-- /num --> vs <!-- num:small.T1.correct -->34 / 95<!-- /num -->, <!-- num:small.verdictShort -->lower than one-shot text2cypher<!-- /num -->. Off-schema queries in <!-- num:history.offSchemaRuns -->0<!-- /num --> of <!-- num:history.runs -->6<!-- /num --> Ferrata runs |
| Plugs into the agent you already use, with your own model | the MCP one-liner; `npx ferrata ask` with any chat-completions endpoint |
| Every answer comes with the one query that produced it, readable and re-runnable | the Compiled query panel; `answer()` output |

## Documentation & reproducibility (15)

| What | Where / command |
|---|---|
| README in the template's sections (Use case, How it uses Relate with Mode / Why this mode / What the graph models, Setup and run, Where the data lives) | [README.md](README.md) |
| Every number in the docs is rendered from the data, and checked | `node scripts/render-docs.mjs --check` |
| Every claim with an evidence tier and a command | [CLAIMS.md](CLAIMS.md) |
| Pre-registered eval rules, recorded before any test run | [eval/questions/SOURCE.md](eval/questions/SOURCE.md); CLAIMS E5 |
| The eval re-scores from its cache with no key, byte for byte; a re-run writes to a scratch file | `npx ferrata eval report && git diff --exit-code eval/results/summary.json`; `npx ferrata eval run … --out eval/.cache/<file>.jsonl` |
| CI on every push, on Linux, macOS and Windows with Node 22 and 24: build, tests, the eval summary regenerated byte for byte, the docs and store-parts check | `.github/workflows/ci.yml` |
| Before submission, no number is left pending | `node scripts/render-docs.mjs --final` |
| Every version of Ferrata reported as it ran, with its cause, and paired per-question comparisons computed from the committed JSONL | README, [Results](README.md#results) (version history, question by question); CLAIMS E6–E9 |
| The store can be rebuilt from Neo4j | README, [Setup and run](README.md#setup-and-run) (Rebuild the store) |
| Licenses and attribution | [LICENSE](LICENSE), [LICENSES/Apache-2.0.txt](LICENSES/Apache-2.0.txt), [stores/offshoreleaks/ATTRIBUTION.md](stores/offshoreleaks/ATTRIBUTION.md), [models/README.md](models/README.md) |

## Creativity (10)

| What | Where |
|---|---|
| A cursor instead of a query box: the store serves the choices, so invented schema and values are refused before they reach a query | `packages/core/src/cursor.ts`, `refusal.ts` |
| The walk compiles to one deterministic, parameterised Cypher statement, so the agent's reasoning is a query you can read and re-run | `packages/core/src/compile.ts` |
| Walks are stored as graph, connected to the data they touched, and reused as routes | `packages/core/src/ledger.ts`, `routes.ts` |
| Four ideas from the Relate ideas list in one tool: the graph-walking agent cursor, instant Cypher, the judgment ledger, ICIJ in a browser tab | [github.com/jexp/relate-ideas](https://github.com/jexp/relate-ideas) |
| It audits the benchmark as well as the methods: <!-- num:gold.empty -->9<!-- /num --> gold queries answer nothing on Neo4j's own database, and <!-- num:gold.reversedOfficerOf -->3<!-- /num --> walk `officer_of` backwards | CLAIMS E2, E3 |
