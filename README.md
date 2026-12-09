# Ferrata

**A graph-walking cursor for AI agents over Relate: the agent picks every step from what the store actually holds, so it cannot invent schema or values.**

Live demo, no install: <!-- num:links.pagesApp.link -->[https://rayyer220.github.io/ferrata/app/](https://rayyer220.github.io/ferrata/app/)<!-- /num --> · Review in 5 minutes: [JUDGES.md](JUDGES.md) · Every claim and its evidence: [CLAIMS.md](CLAIMS.md) · Rubric map: [CHALLENGE_CHECKLIST.md](CHALLENGE_CHECKLIST.md)

<!-- Numbers sit between num markers and are filled from the data by `node scripts/render-docs.mjs`; `--check` fails when one is stale. -->

**What it buys you.** On Neo4j's own text-to-Cypher benchmark for this graph (the <!-- num:headline.size -->95<!-- /num --> questions where the gold query answers and this Relate store reproduces it), a small model writing Cypher in one shot ran queries that silently returned nothing on <!-- num:small.T1.empty -->9 / 95<!-- /num --> questions and used schema that does not exist on <!-- num:small.T1.offSchema -->3 / 95<!-- /num -->. Walking with Ferrata: <!-- num:small.F.empty -->0 / 95<!-- /num --> and <!-- num:small.F.offSchema -->0 / 95<!-- /num -->; on the strong tier, <!-- num:strong.F.empty -->0 / 95<!-- /num --> and <!-- num:strong.F.offSchema -->0 / 95<!-- /num -->. A walk either ends in a query whose every label, relationship type and value is in the store, or stops without one.

**What it does not buy, yet: accuracy.** With a strong model the walk is <!-- num:strong.verdictShort -->on par with one-shot text2cypher<!-- /num --> (<!-- num:strong.F.correct -->34 / 95<!-- /num --> vs <!-- num:strong.T1.correct -->32 / 95<!-- /num -->; question by question <!-- num:strong.vsT1.onlyF -->10<!-- /num --> vs <!-- num:strong.vsT1.onlyBase -->8<!-- /num -->, exact McNemar p = <!-- num:strong.vsT1.p -->0.81<!-- /num -->). With the small model it trails (<!-- num:small.F.correct -->24 / 95<!-- /num --> vs <!-- num:small.T1.correct -->34 / 95<!-- /num -->), and <!-- num:small.F.stepCap -->18 / 95<!-- /num --> of its walks hit the step cap. The latest runs follow a menu fix found after the test runs; every earlier version is in [Results](#results).

Latest run per tier, on the same <!-- num:headline.size -->95<!-- /num --> questions:

| | Strong model · Ferrata | Strong model · one-shot text2cypher | Small model · Ferrata | Small model · one-shot text2cypher |
|---|---|---|---|---|
| Correct | <!-- num:strong.F.correct -->34 / 95<!-- /num --> (<!-- num:strong.F.acc -->35.8%<!-- /num -->) | <!-- num:strong.T1.correct -->32 / 95<!-- /num --> (<!-- num:strong.T1.acc -->33.7%<!-- /num -->) | <!-- num:small.F.correct -->24 / 95<!-- /num --> (<!-- num:small.F.acc -->25.3%<!-- /num -->) | <!-- num:small.T1.correct -->34 / 95<!-- /num --> (<!-- num:small.T1.acc -->35.8%<!-- /num -->) |
| Produced a query | <!-- num:strong.F.produced -->90 / 95<!-- /num --> | <!-- num:strong.T1.produced -->95 / 95<!-- /num --> | <!-- num:small.F.produced -->77 / 95<!-- /num --> | <!-- num:small.T1.produced -->95 / 95<!-- /num --> |
| Off-schema queries | <!-- num:strong.F.offSchema -->0 / 95<!-- /num --> | <!-- num:strong.T1.offSchema -->0 / 95<!-- /num --> | <!-- num:small.F.offSchema -->0 / 95<!-- /num --> | <!-- num:small.T1.offSchema -->3 / 95<!-- /num --> |
| Ran but silently returned nothing | <!-- num:strong.F.empty -->0 / 95<!-- /num --> | <!-- num:strong.T1.empty -->1 / 95<!-- /num --> | <!-- num:small.F.empty -->0 / 95<!-- /num --> | <!-- num:small.T1.empty -->9 / 95<!-- /num --> |

Across every Ferrata run (the <!-- num:history.runs -->6<!-- /num --> F runs, and FR), off-schema queries turned up in <!-- num:history.offSchemaRuns -->0<!-- /num --> and silently empty results in <!-- num:history.emptyRuns -->0<!-- /num -->.

![The workbench after the story walk: each step picked from a menu of what the store holds, the walk compiled to one parameterised Cypher statement, and its rows grouped by officer with PROFILE totals from Relate.](docs/shots/workbench-walk.png)

## Use case

An investigative journalist has a leak on a laptop: companies, the people behind them, the firms that set them up, their addresses. The data is sensitive, so it stays offline and gets questioned by someone who does not write Cypher, often through a small or local model: the setting where refusing an invented label or a guessed value matters most, and, today, the tier where Ferrata's accuracy is weakest ([Results](#results)).

Asking a model to write Cypher over that graph fails quietly, in two ways:

- **It guesses values.** Entities store their jurisdiction as `'BVI'`, not `'British Virgin Islands'`. A query with the guessed value runs, returns nothing, and an empty result reads like an answer.
- **It picks the wrong node.** In the ICIJ Offshore Leaks graph, <!-- num:story.namesakes -->37<!-- /num --> intermediaries have names starting with "MOSSACK FONSECA", and <!-- num:story.exact -->2<!-- /num --> intermediaries are named exactly `MOSSACK FONSECA & CO.` (on the full graph, <!-- num:counted.exactOfficersFull -->3<!-- /num --> officers carry the exact name too). The Panama intermediary is the intermediary of <!-- num:story.panamaEdges -->4,364<!-- /num --> companies (`intermediary_of` edges); the other, of <!-- num:story.otherEdges -->1<!-- /num -->. A query that matches `{name: 'MOSSACK FONSECA & CO.'}` and takes `LIMIT 1` can land on any of them.

Ferrata hands the model (or you, in the workbench) a cursor instead of a query box. At every step the store serves a menu of what really exists: relationship types by direction and target label with counts, property values with counts, and sample nodes. The cursor accepts only choices from that menu. A guess is refused, with the real alternative:

> <!-- num:story.refusal -->Entity has no jurisdiction 'British Virgin Islands'. 'British Virgin Islands' is a value of jurisdiction_description; those nodes have jurisdiction 'BVI'. Real values: 'BVI' (1372). Try filter('jurisdiction', '=', 'BVI').<!-- /num -->

![In the workbench a guessed value is refused in place: the fix-it offers the real value with its count in the current frontier, and the walk and its compiled query do not move.](docs/shots/workbench-refusal.png)

The question *"<!-- num:story.question -->Who holds the shares in Mossack Fonseca’s BVI shelf companies?<!-- /num -->"*, walked step by step:

| Step | What the store offers | Frontier after the step |
|---|---|---|
| `find('MOSSACK FONSECA & CO.')` | every exact namesake with its degree, so the walker chooses | — |
| pick the Panama namesake (`focus`); the walk pins it by `name` and `countries` | one real node | <!-- num:story.sizes.1 -->1<!-- /num --> Intermediary |
| `hop('intermediary_of', 'out')` | `intermediary_of → Entity`, with counts | <!-- num:story.sizes.2 -->4,364<!-- /num --> Entities |
| `filter('jurisdiction', '=', 'BVI')` | the jurisdiction facet of those companies | <!-- num:story.sizes.3 -->1,372<!-- /num --> |
| `filter('status', '=', 'Shelf company')` | the status facet of what is left | <!-- num:story.sizes.4 -->612<!-- /num --> |
| `hop('officer_of', 'in')` | `officer_of ← Officer` | <!-- num:story.sizes.5 -->3<!-- /num --> Officers |
| `answer(...)` | rows, the compiled query and its PROFILE | |

The walk compiles to one statement, exactly as the compiler emits it, with every value as a parameter (<!-- num:story.params -->`$p0 = 'MOSSACK FONSECA & CO.'`, `$p1 = 'Panama'`, `$p2 = 'BVI'`, `$p3 = 'Shelf company'`<!-- /num -->):

<!-- num:story.cypher -->
```cypher
MATCH (i0:Intermediary)-[r1:intermediary_of]->(e1:Entity)<-[r2:officer_of]-(o2:Officer)
WHERE i0.name = $p0 AND i0.countries = $p1 AND e1.jurisdiction = $p2 AND e1.status = $p3
RETURN o2.name AS o2_name, count(DISTINCT e1) AS count_e1
ORDER BY count_e1 DESC, o2_name
LIMIT 50
```
<!-- /num -->

The answer: <!-- num:story.officers -->FIRST SHAREHOLDERS LIMITED (363), CUSTODIAN LTD. (5) and CONSTANT LTD. (1)<!-- /num -->, each with the number of those shelf companies it is recorded as shareholder of.

Why this data: the Panama Papers graph is the best-known investigative use of a graph database, and Neo4j publishes a text-to-Cypher benchmark written for exactly this database, so the approach can be measured against writing Cypher (see [Results](#results)).

## How it uses Relate

**Mode: directory.** `stores/offshoreleaks/` is a Relate <!-- num:relate.version -->1.5.0<!-- /num --> directory store (native directory layout: Parquet parts, a manifest and a WAL), committed to this repository. `stores/offshoreleaks-slice/` is a smaller directory store cut from it.

### Why this mode

- **The whole graph fits in git as is.** The full store is <!-- num:store.mb -->173.3 MB<!-- /num --> of Parquet in <!-- num:store.parts -->12<!-- /num --> parts, the largest <!-- num:store.maxPartMb -->30.3 MB<!-- /num -->. A single `.rl` file would put the whole graph in one file, past GitHub's 100 MB per-file limit; the directory layout keeps every file small, so a plain `git clone` brings the graph, with no LFS and no download step.
- **Many readers beside one writer.** Ferrata opens the store read-only for everything except building it and recording walks. The one process that records (any Ferrata command run with `--record`, such as `ferrata mcp --record`) is the store's single writer, and read-only openers keep working next to it: the workbench, the eval, or `relate query --read-only=live`, which follows the writer's commits. A `.rl` file opens only while no writer holds it.
- **A fresh clone opens.** The WAL segment and the lock files are part of the store and are committed with it, so the clone opens read-only without a rebuild, and read-only opens never write to it.

### What the graph models

**The data:** the ICIJ Offshore Leaks Database (Panama, Paradise and Pandora Papers, Bahamas Leaks, Offshore Leaks), <!-- num:store.nodes -->1,969,309<!-- /num --> nodes and <!-- num:store.rels -->3,273,524<!-- /num --> relationships, pulled with `relate pull` from Neo4j's public demo server.

| Label | A node is |
|---|---|
| `Entity` | an offshore company, trust or fund: `jurisdiction`, `status`, incorporation and inactivation dates, `service_provider`, … |
| `Officer` | a person or company with a role in an entity |
| `Intermediary` | the law firm, bank or agent that set an entity up |
| `Address` | a registered address |
| `Other` | other records from the leaks |

| Relationship | Means |
|---|---|
| `(:Officer)-[:officer_of]->(:Entity)` | a role, in `link` ("shareholder of", "director of", …), with `start_date` and `end_date` |
| `(:Intermediary)-[:intermediary_of]->(:Entity)` | the intermediary set up or served the entity |
| `registered_address` | a node and its `Address` |
| `same_name_as`, `similar`, `same_as`, `same_company_as`, `same_id_as`, `similar_company_as`, `probably_same_officer_as`, `same_address_as`, `same_intermediary_as`, `connected_to`, `underlying` | ICIJ's own links between likely duplicates and related records |

**Ferrata's own nodes, in the same store:**

```
(:FerrataCatalog)-[:HAS]->(:FLabel {name, count})
                 -[:HAS]->(:FRelType {type, from, to, count})          one per (type, start label, end label) present
                 -[:HAS]->(:FProp {owner, key, kind, fill, top, …})     enum values with counts, examples for text
(:Walk {goal, method, model, outcome, cypher, params, steps, ms, …})
   -[:STEP {i}]->(:Step {op, args, ok, refused, frontier, ms})-[:SAW]->(data node)
   -[:ANSWERED_WITH]->(data node)
   -[:FOLLOWED]->(:Route {signature, template, goal, goalEmbedding, uses, wins})
VECTOR INDEX route_goal ON Route.goalEmbedding    384-d, embedded locally with all-MiniLM-L6-v2
```

The catalog is built once by `ferrata build`; the cursor reads it for menus and for checking every step. The ledger is connected context: each walk points at the data nodes it passed through and the nodes it answered with, so walks can be queried like the data. For example, which intermediaries agents walk through most:

```cypher
MATCH (w:Walk)-[:STEP]->(:Step)-[:SAW]->(i:Intermediary)
RETURN i.name AS intermediary, count(DISTINCT w) AS walks
ORDER BY walks DESC LIMIT 10
```

A walk that answered becomes a `Route` (its compiled template, values as holes). `routes()` recalls up to three confirmed routes for a similar goal through `SEARCH … VECTOR INDEX route_goal`. A route gains a win only through an explicit confirmation: the workbench's confirm button, `confirm` over MCP (on a server run with `--record`), or, in the eval, the train split's gold. Ferrata's own agent loop has no confirm tool; over MCP, `confirm` is meant for the person driving the client.

### How a walk works

The tools are `find`, `start`, `focus`, `look`, `filter`, `hop`, `filter_rel`, `back`, `connect`, `answer` and `routes` (MCP adds `confirm` and `reset`). **No tool accepts Cypher.**

1. Every menu is a query against the store, with real counts (catalog plus `COUNT { }` subqueries over the current frontier).
2. A step that is not on the menu (an invented label, relationship type, direction or value) is refused with a fix-it: what went wrong, the real options with counts, and the call to make.
3. After every accepted step the walk compiles to one valid, parameterised Cypher statement whose frontier is not empty. Values always travel as `$params`.
4. The static grounding checker (`packages/core/src/grounding.ts`) checks the labels, types, directions, keys and enum values of each compiled query against the catalog. The eval runs the same checker on every method's Cypher.
5. `answer` runs the compiled query read-only and returns the rows, the query and a PROFILE summary. With `--record`, the whole walk is written into the ledger in one transaction.

### The Relate features it depends on

| Relate feature | Where Ferrata uses it |
|---|---|
| `relate pull` from Neo4j | `scripts/pull.cypher`, `scripts/neo4j.env`: the store was copied from Neo4j's demo server in one paged run |
| Directory store; read-only opens beside one writer | `stores/`, `packages/engine-native` |
| Native Node binding: statement timeouts, `PROFILE`, explicit transactions | `packages/engine-native`; one transaction per recorded walk (`packages/core/src/ledger.ts`) |
| `COUNT { }` subqueries, `SHORTEST k` paths | menus (`packages/core/src/menu.ts`), `connect` (`packages/core/src/cursor.ts`) |
| Range, fulltext and vector indexes; `SEARCH … VECTOR INDEX` | `packages/core/src/build.ts`, `ledger.ts`, `routes.ts` |
| Relate WASM in a Web Worker | `packages/engine-wasm`: the live demo runs the slice in your tab |
| Relate's MCP server (`relate serve --mcp`) | the strong tier's agentic text2cypher baseline (strong tier: <!-- num:strong.state -->complete<!-- /num -->) |
| Agent-ready errors | Ferrata's refusals use the same shape: what is wrong, the real alternatives, what to call next |

## Setup and run

Needs Node 22.12+ and git, on macOS, Linux or Windows (every script is Node). The full graph peaks at <!-- num:measured.ramFull -->≈8.3 GB<!-- /num --> of RAM (a 16 GB machine); the slice runs anywhere. No API key is needed to explore. The clone downloads about 250 MB, because the whole graph is in it. Setup takes a few minutes: the npm install, the build and a 37 MB download.

```sh
git clone https://github.com/RaYYeR220/ferrata
cd ferrata
npm run setup    # npm ci, build, link the ferrata command, fetch the relate CLI v1.5.0 into .tools/ (sha256-checked)
```

**See the graph in the workbench**, from the repo root:

```sh
npx ferrata ui --store stores/offshoreleaks-slice   # the story-centred slice
npx ferrata ui                                       # the full graph
```

The slice is ready in <!-- num:measured.uiSlice -->≈2 s<!-- /num -->; the full graph opens in <!-- num:measured.openFull -->≈30–40 s<!-- /num -->, peaking at <!-- num:measured.ramFull -->≈8.3 GB<!-- /num --> of RAM. Open the URL it prints (`http://127.0.0.1:7400/app/`). Search `MOSSACK FONSECA & CO.`, pick the Panama namesake, click the `intermediary_of` row, then `BVI`, then `Shelf company`, and press Run. [JUDGES.md](JUDGES.md) has the full click path.

**No install:** <!-- num:links.pagesApp.link -->[https://rayyer220.github.io/ferrata/app/](https://rayyer220.github.io/ferrata/app/)<!-- /num --> runs the same workbench on Relate WASM over the slice, in your tab (boot <!-- num:measured.wasmBoot -->≈12–18 s<!-- /num -->).

**Let your own agent walk it (MCP).** From the repo root, after `npm run setup`:

```sh
claude mcp add ferrata -- npx ferrata mcp --store ./stores/offshoreleaks-slice
# or the full graph, on a 16 GB machine:
claude mcp add ferrata -- npx ferrata mcp --store ./stores/offshoreleaks
```

The server answers the client at once and opens the store in the background; the first tool call waits for it (the slice <!-- num:measured.mcpFirstCallSlice -->≈3 s<!-- /num -->, the full graph <!-- num:measured.mcpFirstCallFull -->≈70 s<!-- /num --> to open and index its names, once per process), and later calls are fast. If a client still gives up on the full graph, raise its timeouts (Claude Code: `MCP_TIMEOUT=120000 MCP_TOOL_TIMEOUT=180000 claude`) or use the slice.

Then ask, for example: *How many BVI shelf companies did the Panama Mossack Fonseca intermediary register?* Other MCP clients: a stdio server with command `node` and args `["<repo>/apps/cli/dist/bin.js", "mcp", "--store", "<repo>/stores/offshoreleaks-slice"]`. Add `--record` to write the agent's walks into the ledger (that process becomes the store's writer), or `--http <port>` to serve streamable HTTP on 127.0.0.1.

**Headless (`claude -p`, scripts, CI).** Save this as `ferrata.json` in the repo root:

```json
{ "mcpServers": { "ferrata": { "command": "npx", "args": ["ferrata", "mcp", "--store", "./stores/offshoreleaks-slice"] } } }
```

```sh
claude -p "How many BVI shelf companies did the Panama Mossack Fonseca intermediary register?" \
  --mcp-config ferrata.json --strict-mcp-config --allowedTools "mcp__ferrata"
```

Headless mode cannot ask for permission, so without the `--allowedTools` allow-list every Ferrata call is denied; `mcp__ferrata` allows all of that server's tools, and `--strict-mcp-config` keeps any other configured MCP server out of the run.

On Windows, if the client cannot start `npx` directly, use `"command": "cmd", "args": ["/c", "npx", "ferrata", "mcp", "--store", "./stores/offshoreleaks-slice"]` (or `"command": "node"` with `apps/cli/dist/bin.js` as the first argument).

**Walk it in the terminal:** `npx ferrata walk --store stores/offshoreleaks-slice` (a numbered menu; `f <key> <op> <value>`, `back`, `answer`).

**Ask with a model of your choice:** `npx ferrata ask "<question>" --store stores/offshoreleaks-slice` prints every step, the compiled Cypher, the rows and the cost. By default it calls Venice's API (`https://api.venice.ai/api/v1`) with `qwen-4-35b-a3b`, the eval's small-tier model, using `VENICE_API_KEY`. `FERRATA_BASE_URL`, `FERRATA_API_KEY` and `FERRATA_MODEL` point it at any other chat-completions endpoint with tool calling, local servers included. Put them in `.env` (copy `.env.example`; the CLI reads `<repo>/.env`) or export them.

**Query the store with Relate itself** (`.tools/relate.exe` on Windows):

```sh
.tools/relate info -d stores/offshoreleaks    # layout, totals and indexes, without opening the store
.tools/relate query -d stores/offshoreleaks-slice --read-only "MATCH (i:Intermediary {name: 'MOSSACK FONSECA & CO.'}) RETURN i.node_id, i.countries, COUNT { (i)-[:intermediary_of]->() } AS companies"
```

The relate CLI can send anonymous usage metrics (`relate telemetry status` shows the setting); Ferrata's own scripts always run it with `RELATE_TELEMETRY=0`.

**Check it:** `npm test` (unit and integration tests), `npm run e2e -w apps/web` (the workbench in a browser, over HTTP and over WASM; needs `npx playwright install chromium` once), `node scripts/smoke-full.mjs` (the cursor on the full graph, with time budgets), `node scripts/render-docs.mjs --check` (every number in these docs matches the data, and every store part the manifests reference is in the checkout). CI runs the suite, the eval summary regeneration and the docs check on Linux, macOS and Windows, each with Node 22 and 24 (`.github/workflows/ci.yml`).

**Rebuild the store from Neo4j** (optional, network, <!-- num:measured.pullMinutes -->≈30 min<!-- /num -->):

```sh
RELATE_TELEMETRY=0 .tools/relate pull --from scripts/neo4j.env --query scripts/pull.cypher --database stores/rebuilt
npx ferrata build --store stores/rebuilt          # indexes, catalog, ledger schema
node scripts/clean-store.mjs stores/rebuilt       # keep only the parts the manifest references
```

## Where the data lives

Everything is in this repository and on your disk. There is no database server and no cloud service; the only network calls are the ones you choose (an LLM endpoint for `ferrata ask` or the eval, Neo4j's demo server to re-pull or re-fetch gold answers).

| Path | What is there |
|---|---|
| `stores/offshoreleaks/` | the full graph, Ferrata's catalog and the walk ledger, in one directory store: `manifest.json`, `nodes/*.parquet`, `relationships/*.parquet`, `wal/`, `.relate.lock`, and `ATTRIBUTION.md` |
| `stores/offshoreleaks-slice/` | the slice store (<!-- num:slice.nodes -->111,099<!-- /num --> data nodes, <!-- num:slice.mb -->7.3 MB<!-- /num -->: Entities, Intermediaries, Officers and Others, no Address nodes); `slice.json` records the cut rule and counts |
| `apps/web/public/seed/` | the same slice as gzipped JSON (<!-- num:seed.mb -->3.2 MB<!-- /num -->) for the browser: Relate WASM <!-- num:relate.version -->1.5.0<!-- /num --> cannot open a directory store, so the tab loads the seed with `UNWIND` |
| `eval/questions/`, `eval/gold/`, `eval/results/` | the benchmark questions, Neo4j's gold answers as run on its demo server, and every method's per-question results |
| `models/all-MiniLM-L6-v2/` | the local embedding model for route recall |
| `scripts/pull.cypher`, `scripts/neo4j.env` | how the store was pulled (Neo4j Labs' published read-only demo credentials) |

The ledger lives with the data. `--record` on `ferrata ui`, `ferrata mcp`, `ferrata ask` or `ferrata walk` writes walks into whichever store it opened; the workbench's Replays tab and `npx ferrata routes` read them back.

The committed full store already holds the eval's ledger: <!-- num:counted.ledger.walks -->968<!-- /num --> walks with <!-- num:counted.ledger.steps -->6,671<!-- /num --> steps, and the <!-- num:counted.ledger.routes -->256<!-- /num --> routes they became (<!-- num:counted.ledger.routesWon -->27<!-- /num --> with a confirmed win). Each walk is tagged with its run (`runId`), so one run's walks can be queried against the data they touched. Strong-tier walks arrived over MCP, where `goal` is optional; `scripts/ledger-backfill.mjs` added the question text to those that had none (<!-- num:counted.ledger.backfilledV1 -->4<!-- /num --> first-run, <!-- num:counted.ledger.backfilledV2 -->114<!-- /num --> v2, <!-- num:counted.ledger.backfilledV3 -->119<!-- /num --> v3). Per-run counts and the query behind them: `scripts/facts.json` (`counted.ledger`).

## Results

A pre-registered eval on Neo4j's own `text2cypher-2025v1` benchmark: the <!-- num:gold.questions -->115<!-- /num --> test questions written for this database (`neo4jlabs_demo_db_offshoreleaks`), each with Neo4j's gold Cypher. The rules were recorded before any test run: [eval/questions/SOURCE.md](eval/questions/SOURCE.md).

- **Gold answers** come from running the gold Cypher on Neo4j's demo server (<!-- num:gold.date -->2026-12-08<!-- /num -->). <!-- num:gold.excluded -->11<!-- /num --> of <!-- num:gold.questions -->115<!-- /num --> gold queries answer nothing on Neo4j's own server (<!-- num:gold.empty -->9<!-- /num --> return no rows, <!-- num:gold.timeout -->2<!-- /num --> time out); they are excluded, as pre-registered. <!-- num:gold.reversedOfficerOf -->3<!-- /num --> gold queries walk `officer_of` backwards (Entity → Officer), and <!-- num:gold.reversedOfficerOfEmpty -->3<!-- /num --> of them return 0 rows.
- **Relate parity:** the gold Cypher, run on this Relate store, reproduces Neo4j's answer for <!-- num:parity.identical -->95<!-- /num --> of the <!-- num:parity.okGold -->104<!-- /num --> questions whose gold answers. Of the rest, <!-- num:parity.different -->2<!-- /num --> give different rows, <!-- num:parity.error -->1<!-- /num --> errors and <!-- num:parity.timeout -->1<!-- /num --> times out on Relate; <!-- num:parity.unverifiable -->5<!-- /num --> more cannot be verified on either engine (`LIMIT` without `ORDER BY` over a pool larger than the gold cache keeps).
- **Headline set:** the <!-- num:headline.size -->95<!-- /num --> questions where the gold answers, Relate reproduces it, and the answer is verifiable. Every method is scored on the same set. Scores on all <!-- num:gold.ok -->104<!-- /num --> answerable questions are in `eval/results/summary.json`.
- **Scoring:** execution match on the result rows as sets, nodes compared by their ICIJ `node_id` (ruling R1 in [SOURCE.md](eval/questions/SOURCE.md)). Where the gold has `ORDER BY`, rows are compared in order; a reordering of the same rows counts as correct and is tallied separately (`matchTieOrder` in the summary).
- **Off-schema query:** a produced query with any label, relationship type, direction, property key or enum value that does not exist in the store, or a syntax error. The same static checker scores every method.

**Methods.** **T1**, one-shot text2cypher: the dataset's schema string and the question, one Cypher query back. **T2**, agentic text2cypher: tools `get_schema` and `read_cypher`, up to 6 calls, errors fed back. **F**, Ferrata: the cursor tools only, up to 20 tool calls, starting cold (no routes). **FR**, Ferrata with routes learned only on the train split (<!-- num:train.size -->150<!-- /num --> train questions); test answers are never used (route labels: see [Honest limits](#honest-limits)). All methods share one answer-shape instruction (ruling R2). Ferrata's prompt was tuned on <!-- num:tune.size -->30<!-- /num --> train questions only and frozen before any test run (ruling R3). The rulings were recorded before any test run: [eval/questions/SOURCE.md](eval/questions/SOURCE.md).

**Tiers.** Small: <!-- num:small.model -->qwen-4-35b-a3b<!-- /num --> through Venice's API (`https://api.venice.ai/api/v1`), temperature 0; for every method the provider's own system prompt is off and the model's thinking mode is off. Strong: <!-- num:strong.model -->claude-sonnet-5-5<!-- /num -->, run by Claude Code headless (`claude -p`) with exactly one MCP server per method (Relate's own MCP server, `relate serve --mcp` read-only, for T2; `ferrata mcp` for F) and its built-in tools off. One run per method and version.

**Accuracy on the headline set, latest run per tier** (correct of the questions in the set):

| Method | <!-- num:small.label -->Small<!-- /num --> (<!-- num:small.model -->qwen-4-35b-a3b<!-- /num -->) | <!-- num:strong.label -->Strong<!-- /num --> (<!-- num:strong.model -->claude-sonnet-5-5<!-- /num -->) |
|---|---|---|
| T1 one-shot text2cypher | <!-- num:small.T1.acc -->35.8%<!-- /num --> (<!-- num:small.T1.correct -->34 / 95<!-- /num -->) | <!-- num:strong.T1.acc -->33.7%<!-- /num --> (<!-- num:strong.T1.correct -->32 / 95<!-- /num -->) |
| T2 agentic text2cypher | <!-- num:small.T2.acc -->34.7%<!-- /num --> (<!-- num:small.T2.correct -->33 / 95<!-- /num -->) | <!-- num:strong.T2.acc -->34.7%<!-- /num --> (<!-- num:strong.T2.correct -->33 / 95<!-- /num -->) |
| F Ferrata, v3 | <!-- num:small.F.acc -->25.3%<!-- /num --> (<!-- num:small.F.correct -->24 / 95<!-- /num -->) | <!-- num:strong.F.acc -->35.8%<!-- /num --> (<!-- num:strong.F.correct -->34 / 95<!-- /num -->) |
| FR Ferrata + routes (v2 engine) | <!-- num:small.FR.acc -->21.1%<!-- /num --> (<!-- num:small.FR.correct -->20 / 95<!-- /num -->) | — |

- **<!-- num:strong.label -->Strong<!-- /num -->:** <!-- num:strong.verdict -->The walk is on par with one-shot text2cypher on this tier: 35.8% (34 of 95) vs 33.7% (32 of 95) correct, a difference within run-to-run noise. Question by question: Ferrata alone right on 10, text2cypher alone on 8 (exact McNemar p = 0.81). Agentic text2cypher: 34.7%.<!-- /num -->
- **<!-- num:small.label -->Small<!-- /num -->:** <!-- num:small.verdict -->The walk scored lower than one-shot text2cypher on this tier: 25.3% (24 of 95) vs 35.8% (34 of 95) correct. Question by question: Ferrata alone right on 7, text2cypher alone on 17 (exact McNemar p = 0.06). Agentic text2cypher: 34.7%.<!-- /num -->

**Question by question** (Ferrata v3 against each baseline on the same questions; the exact McNemar test asks whether the questions only one side got right are lopsided):

| Tier · baseline | Only Ferrata right | Only the baseline right | Both right | Neither | Exact McNemar p |
|---|---|---|---|---|---|
| Strong · one-shot (T1) | <!-- num:strong.vsT1.onlyF -->10<!-- /num --> | <!-- num:strong.vsT1.onlyBase -->8<!-- /num --> | <!-- num:strong.vsT1.both -->24<!-- /num --> | <!-- num:strong.vsT1.neither -->53<!-- /num --> | <!-- num:strong.vsT1.p -->0.81<!-- /num --> |
| Strong · agentic (T2) | <!-- num:strong.vsT2.onlyF -->8<!-- /num --> | <!-- num:strong.vsT2.onlyBase -->7<!-- /num --> | <!-- num:strong.vsT2.both -->26<!-- /num --> | <!-- num:strong.vsT2.neither -->54<!-- /num --> | <!-- num:strong.vsT2.p -->1.00<!-- /num --> |
| Small · one-shot (T1) | <!-- num:small.vsT1.onlyF -->7<!-- /num --> | <!-- num:small.vsT1.onlyBase -->17<!-- /num --> | <!-- num:small.vsT1.both -->17<!-- /num --> | <!-- num:small.vsT1.neither -->54<!-- /num --> | <!-- num:small.vsT1.p -->0.06<!-- /num --> |
| Small · agentic (T2) | <!-- num:small.vsT2.onlyF -->6<!-- /num --> | <!-- num:small.vsT2.onlyBase -->15<!-- /num --> | <!-- num:small.vsT2.both -->18<!-- /num --> | <!-- num:small.vsT2.neither -->56<!-- /num --> | <!-- num:small.vsT2.p -->0.08<!-- /num --> |

On the strong tier each side gets questions the other misses, about equally often, so <!-- num:strong.F.correct -->34 / 95<!-- /num --> against <!-- num:strong.T1.correct -->32 / 95<!-- /num --> and <!-- num:strong.T2.correct -->33 / 95<!-- /num --> is parity within run-to-run noise, not a win: two strong Ferrata runs that differ only in the tool text the MCP server carries (v1 and v2 below) already disagree on <!-- num:pair.strongRepeat.flips -->9<!-- /num --> questions (<!-- num:pair.strongRepeat.onlyA -->4<!-- /num --> right only in the first, <!-- num:pair.strongRepeat.onlyB -->5<!-- /num --> only in the second).

**Ferrata's version history** (F correct on the headline set; the baselines did not change):

| F version | What changed | <!-- num:small.label -->Small<!-- /num --> | <!-- num:strong.label -->Strong<!-- /num --> |
|---|---|---|---|
| v1 | the prompt and tools as frozen after train-only tuning | <!-- num:v1.F.correct -->18 / 95<!-- /num --> (<!-- num:v1.F.acc -->18.9%<!-- /num -->) | <!-- num:strongV1.F.correct -->26 / 95<!-- /num --> (<!-- num:strongV1.F.acc -->27.4%<!-- /num -->) |
| v2 | small: engine robustness fixes · strong: the MCP server serves the tuned tool text | <!-- num:v2.F.correct -->18 / 95<!-- /num --> (<!-- num:v2.F.acc -->18.9%<!-- /num -->) | <!-- num:strongV2.F.correct -->27 / 95<!-- /num --> (<!-- num:strongV2.F.acc -->28.4%<!-- /num -->) |
| v3 | the menu key-cap fix | <!-- num:small.F.correct -->24 / 95<!-- /num --> (<!-- num:small.F.acc -->25.3%<!-- /num -->) | <!-- num:strong.F.correct -->34 / 95<!-- /num --> (<!-- num:strong.F.acc -->35.8%<!-- /num -->) |
| baselines T1 / T2 | unchanged | <!-- num:small.T1.correct -->34 / 95<!-- /num --> and <!-- num:small.T2.correct -->33 / 95<!-- /num --> | <!-- num:strong.T1.correct -->32 / 95<!-- /num --> and <!-- num:strong.T2.correct -->33 / 95<!-- /num --> |

v3 changed the cursor's menus: they had hidden low-fill property keys such as `status`, so on the story walk an agent could stop at the <!-- num:story.sizes.3 -->1,372<!-- /num --> BVI companies instead of reaching the <!-- num:story.sizes.4 -->612<!-- /num --> shelf companies. Across the benchmark, the v3 gain follows the fix but is not separated from run-to-run noise: there is one run per version, and the closest pair of strong runs already disagrees on <!-- num:pair.strongRepeat.flips -->9<!-- /num --> questions.

<details>
<summary>What changed in each version</summary>

- **v2, small:** <!-- num:v2.note -->Engine robustness fixes for the step timeouts and value-size limits v1 hit; same prompt, tools, model and scorer. T1 and T2 are the v1 candidates re-executed with the shared paging executor (scripts/rescore.mjs, no new model calls); FR is the first FR run, on this engine.<!-- /num -->
- **v2, strong:** <!-- num:strongV2.note -->Ferrata's MCP server serves the evaluated agent's tuned tool descriptions, and its system prompt as the server instructions; same model, caps and isolation.<!-- /num -->
- **v3, both tiers:** <!-- num:strong.note -->Menu key-cap fix: menus listed at most 12 property keys and left out low-fill ones (such as `status` once the BVI filter is applied), so a stock agent could not narrow the BVI companies to the shelf companies. Found by a clean-clone run of JUDGES.md, fixed in the cursor core with no prompt, tool or parameter change; F re-run on both tiers.<!-- /num --> Each earlier version stays reported as it ran.

</details>

Off-schema queries turned up in <!-- num:history.offSchemaRuns -->0<!-- /num --> of the <!-- num:history.runs -->6<!-- /num --> F runs (and not in FR), and silently empty results in <!-- num:history.emptyRuns -->0<!-- /num -->.

<details>
<summary>What each latest run produced: queries, failures, empty results, model calls, tokens and spend</summary>

Every count is over the same denominator (the questions in the set).

| Run | Produced a query | Off-schema queries | Failed to run | Empty result | Wrong rows | LLM calls / question | Tokens in / question | Spend on the set |
|---|---|---|---|---|---|---|---|---|
| small · T1 | <!-- num:small.T1.produced -->95 / 95<!-- /num --> | <!-- num:small.T1.offSchema -->3 / 95<!-- /num --> | <!-- num:small.T1.invalid -->1 / 95<!-- /num --> | <!-- num:small.T1.empty -->9 / 95<!-- /num --> | <!-- num:small.T1.wrong -->61 / 95<!-- /num --> | <!-- num:small.T1.calls -->1.0<!-- /num --> | <!-- num:small.T1.tokensIn -->2,747<!-- /num --> | <!-- num:small.T1.usd -->$0.011<!-- /num --> |
| small · T2 | <!-- num:small.T2.produced -->94 / 95<!-- /num --> | <!-- num:small.T2.offSchema -->2 / 95<!-- /num --> | <!-- num:small.T2.invalid -->0 / 95<!-- /num --> | <!-- num:small.T2.empty -->10 / 95<!-- /num --> | <!-- num:small.T2.wrong -->61 / 95<!-- /num --> | <!-- num:small.T2.calls -->4.2<!-- /num --> | <!-- num:small.T2.tokensIn -->10,221<!-- /num --> | <!-- num:small.T2.usd -->$0.049<!-- /num --> |
| small · F v3 | <!-- num:small.F.produced -->77 / 95<!-- /num --> | <!-- num:small.F.offSchema -->0 / 95<!-- /num --> | <!-- num:small.F.invalid -->0 / 95<!-- /num --> | <!-- num:small.F.empty -->0 / 95<!-- /num --> | <!-- num:small.F.wrong -->53 / 95<!-- /num --> | <!-- num:small.F.calls -->7.9<!-- /num --> | <!-- num:small.F.tokensIn -->24,036<!-- /num --> | <!-- num:small.F.usd -->$0.102<!-- /num --> |
| small · FR (v2 engine) | <!-- num:small.FR.produced -->71 / 95<!-- /num --> | <!-- num:small.FR.offSchema -->0 / 95<!-- /num --> | <!-- num:small.FR.invalid -->0 / 95<!-- /num --> | <!-- num:small.FR.empty -->0 / 95<!-- /num --> | <!-- num:small.FR.wrong -->51 / 95<!-- /num --> | <!-- num:small.FR.calls -->9.1<!-- /num --> | <!-- num:small.FR.tokensIn -->27,169<!-- /num --> | <!-- num:small.FR.usd -->$0.115<!-- /num --> |
| strong · T1 | <!-- num:strong.T1.produced -->95 / 95<!-- /num --> | <!-- num:strong.T1.offSchema -->0 / 95<!-- /num --> | <!-- num:strong.T1.invalid -->3 / 95<!-- /num --> | <!-- num:strong.T1.empty -->1 / 95<!-- /num --> | <!-- num:strong.T1.wrong -->63 / 95<!-- /num --> | <!-- num:strong.T1.calls -->1.0<!-- /num --> | <!-- num:strong.T1.tokensIn -->4,555<!-- /num --> | <!-- num:strong.T1.usd -->$0 (subscription)<!-- /num --> |
| strong · T2 | <!-- num:strong.T2.produced -->95 / 95<!-- /num --> | <!-- num:strong.T2.offSchema -->1 / 95<!-- /num --> | <!-- num:strong.T2.invalid -->1 / 95<!-- /num --> | <!-- num:strong.T2.empty -->1 / 95<!-- /num --> | <!-- num:strong.T2.wrong -->62 / 95<!-- /num --> | <!-- num:strong.T2.calls -->2.6<!-- /num --> | <!-- num:strong.T2.tokensIn -->8,782<!-- /num --> | <!-- num:strong.T2.usd -->$0 (subscription)<!-- /num --> |
| strong · F v3 | <!-- num:strong.F.produced -->90 / 95<!-- /num --> | <!-- num:strong.F.offSchema -->0 / 95<!-- /num --> | <!-- num:strong.F.invalid -->0 / 95<!-- /num --> | <!-- num:strong.F.empty -->0 / 95<!-- /num --> | <!-- num:strong.F.wrong -->56 / 95<!-- /num --> | <!-- num:strong.F.calls -->6.0<!-- /num --> | <!-- num:strong.F.tokensIn -->57,579<!-- /num --> | <!-- num:strong.F.usd -->$0 (subscription)<!-- /num --> |

How Ferrata's v3 walks ended: small, <!-- num:small.F.outcomes -->77 of 95 produced a query (24 correct); 18 hit the step cap; 0 stopped on an engine error.<!-- /num --> Strong, <!-- num:strong.F.outcomes -->90 of 95 produced a query (34 correct); 1 hit the step cap; 0 stopped on an engine error; 4 ended without a query.<!-- /num --> Of the queries that came back wrong, <!-- num:small.F.wrongColumns -->20<!-- /num --> of Ferrata's <!-- num:small.F.wrongCount -->53<!-- /num --> on the small tier return a different number of columns from the gold (one-shot text2cypher: <!-- num:small.T1.wrongColumns -->30<!-- /num --> of <!-- num:small.T1.wrongCount -->61<!-- /num -->); deciding what to return is a weak spot for both.

</details>

**Reproduce from the cached results** (no key, no model calls, no store): `npx ferrata eval report` rebuilds `eval/results/summary.json` from the committed per-question JSONL, byte for byte (`git diff --exit-code eval/results/summary.json` stays clean), and `node scripts/render-docs.mjs --check` confirms every number above. **Re-running a method** calls the model, costs money and opens the full graph (peak <!-- num:measured.ramFull -->≈8.3 GB<!-- /num -->) for all <!-- num:gold.questions -->115<!-- /num --> questions. Send it to a scratch file so the committed run stays as it is: `npx ferrata eval run --tier small --method F --out eval/.cache/F-rerun.jsonl` with `VENICE_API_KEY` set (a path relative to the repo root; `eval/.cache/` is git-ignored). Each line carries its question's verdict; v1's F run cost <!-- num:v1.F.usd -->$0.104<!-- /num --> on the headline questions. The workbench's Eval tab shows every question with each method's verdict and Ferrata's walks step by step.

## Honest limits

- **Accuracy is the open problem.** On the strong tier the walk is <!-- num:strong.verdictShort -->on par with one-shot text2cypher<!-- /num -->; on the small tier it scored <!-- num:small.verdictShort -->lower than one-shot text2cypher<!-- /num --> ([Results](#results)). On the small tier <!-- num:small.F.stepCap -->18 / 95<!-- /num --> walks hit the 20-step cap without an answer, and <!-- num:small.F.wrongColumns -->20<!-- /num --> of the <!-- num:small.F.wrongCount -->53<!-- /num --> wrong answers return a different number of columns from the gold. Grounding rules out invented schema and silent empties; it does not make a wrong answer right.
- **The latest runs follow a fix found after the test runs.** v3 fixes a menu bug that a clean-clone run of JUDGES.md exposed (menus capped at 12 property keys, hiding low-fill ones). It changed the cursor's menus, not the prompt, the tools or any parameter, and every earlier version stays in the tables above. The small-tier v3 run also carried a one-byte fix to how the agent's state ends a truncated query ([CLAIMS.md](CLAIMS.md), E5).
- **FR's route labels were not all from train.** A route's goal was set when the route was first created, not when it won, so 15 of the <!-- num:counted.ledger.routesWon -->27<!-- /num --> won routes carried another question's text, 13 of them a test question's. No measurable effect on the FR run: FR scored the same as F v2 on all 14 exposed questions, and the run made one `routes` call in total; fixed and relabelled after the run, FR not re-run ([SOURCE.md](eval/questions/SOURCE.md), FR amendment).
- **No off-schema queries is not the same as correct.** It means every label, relationship type, direction, key and value in a compiled query exists in the store. A grounded query can still answer a different question (a wrong hop, a property instead of nodes). It is also counted over the queries a method produced: in the latest small-tier run, Ferrata produced a query for <!-- num:small.F.produced -->77 / 95<!-- /num --> questions and one-shot text2cypher for <!-- num:small.T1.produced -->95 / 95<!-- /num -->, which is why both columns use the same denominator.
- **The benchmark's gold is imperfect.** <!-- num:gold.excluded -->11<!-- /num --> of <!-- num:gold.questions -->115<!-- /num --> gold queries answer nothing on Neo4j's own server (<!-- num:gold.empty -->9<!-- /num --> return no rows, <!-- num:gold.timeout -->2<!-- /num --> time out), and <!-- num:gold.reversedOfficerOf -->3<!-- /num --> walk `officer_of` the wrong way. The headline set also leaves out the questions where Relate's answer differs from Neo4j's gold (<!-- num:parity.different -->2<!-- /num --> different, <!-- num:parity.error -->1<!-- /num --> error, <!-- num:parity.timeout -->1<!-- /num --> timeout), so engine differences never count for or against a method, and <!-- num:parity.unverifiable -->5<!-- /num --> whose answer cannot be verified. The score covers <!-- num:headline.size -->95<!-- /num --> of <!-- num:gold.questions -->115<!-- /num --> questions.
- **One run per method and version.** The small tier runs at temperature 0; the strong tier uses Claude Code's default sampling (`claude -p` sends no temperature, so the API default applies). There are no repeated runs of the same configuration; the closest pair, two strong Ferrata runs that differ only in tool text, disagrees on <!-- num:pair.strongRepeat.flips -->9<!-- /num --> of <!-- num:headline.size -->95<!-- /num --> questions, which is the scale of noise to read the strong-tier gap against.
- **Scale.** The full graph peaks at <!-- num:measured.ramFull -->≈8.3 GB<!-- /num --> of RAM and takes <!-- num:measured.openFull -->≈30–40 s<!-- /num --> to open, plus <!-- num:measured.nameIndexFull -->≈13–17 s<!-- /num --> to build the name index once per process. The slice is a story-centred cut (<!-- num:slice.nodes -->111,099<!-- /num --> of <!-- num:store.nodes -->1,969,309<!-- /num --> nodes): walks outside its story reach smaller or empty frontiers there.
- **Large frontiers are sampled.** On very large frontiers, facet counts come from a bounded sample and are marked approximate in the menu, and frontier sizes are counted up to a cap ("N+").
- **Name search runs in process.** Relate <!-- num:relate.version -->1.5.0<!-- /num -->'s fulltext query took <!-- num:measured.fulltextFull -->17–28 s<!-- /num --> per lookup on the full graph in our smoke run, so `find` uses a token index built at open; the fulltext index stays in the store. Names shared by more than 50 nodes return the 50 best connected plus the total.
- **The browser runs the slice, read-only.** Relate WASM <!-- num:relate.version -->1.5.0<!-- /num --> cannot open a directory store, so the live demo loads the slice as JSON and does not write the ledger.
- **`connect`** finds shortest paths of up to 6 hops, without per-hop filters.
- **Timings** come from one Windows laptop (<!-- num:measured.where -->2026-12-08, Windows 11 laptop, Node 24, Relate 1.5.0 native binding; browser numbers in desktop Chrome<!-- /num -->); yours will differ.

## Not claimed

- Ferrata is not claimed to be more accurate than text2cypher (see [Results](#results)).
- Ferrata is not a general text-to-Cypher compiler.
- "No off-schema queries" describes the compiled queries, not the answers.
- Ferrata does not change the ICIJ data. It writes only its catalog and ledger nodes, and only when asked to record.
- The slice is not the full graph. The story walk gives the same counts on both; other questions may not.
- Nothing here is claimed about other datasets.

Every claim, its evidence tier and the command that checks it: [CLAIMS.md](CLAIMS.md).

## Security

- `ferrata ui` binds 127.0.0.1, puts a per-process token in the page it serves and requires it on `/query`, `/names/search` and `/ledger/*`; `/query` runs a statement only if Relate's own plan of it (`EXPLAIN`, which runs nothing) classes it as a read of the store's own graph, and every procedure in that plan and every `CALL name` in the statement text is on a 14-procedure read-only allow-list. SHOW, TERMINATE and `USE` of another graph are refused, so is a statement Relate cannot plan, and a text guard for write clauses and `LOAD CSV` runs first. The in-browser workbench has the text guard only (it checks `CALL` names too): its data is the visitor's own copy in the tab.
- `ferrata mcp --http` binds 127.0.0.1 and rejects requests whose `Host` or `Origin` is not loopback.
- Scripts that start the relate CLI set `RELATE_TELEMETRY=0`.

## License and credits

- Code: MIT ([LICENSE](LICENSE)).
- Data: the [ICIJ Offshore Leaks Database](https://offshoreleaks.icij.org), licensed under the Open Database License (ODbL) v1.0, with contents under Creative Commons Attribution-ShareAlike (CC BY-SA). The store is a derived database shared under the same terms; see [stores/offshoreleaks/ATTRIBUTION.md](stores/offshoreleaks/ATTRIBUTION.md). ICIJ's disclaimer: *There are legitimate uses for offshore companies and trusts. We do not intend to suggest or imply that any persons, companies or other entities included in the ICIJ Offshore Leaks Database have broken the law or otherwise acted improperly.*
- Questions and gold Cypher: Neo4j's [text2cypher-2025v1](https://huggingface.co/datasets/neo4j/text2cypher-2025v1), Apache-2.0 ([LICENSES/Apache-2.0.txt](LICENSES/Apache-2.0.txt)).
- Embeddings: [all-MiniLM-L6-v2](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2) (ONNX build), Apache-2.0 ([LICENSES/Apache-2.0.txt](LICENSES/Apache-2.0.txt)); see [models/README.md](models/README.md).
- Fonts: Readex Pro and JetBrains Mono, SIL Open Font License.
- Built on [Relate](https://github.com/relatedb/relate) <!-- num:relate.version -->1.5.0<!-- /num -->.
