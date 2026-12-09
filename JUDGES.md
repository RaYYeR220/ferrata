# Review Ferrata in 5 minutes

Ferrata lets an agent answer questions over a Relate graph by walking it: the store serves a menu of what exists, the agent picks, guesses are refused with the real alternative, and the walk compiles to one Cypher query. The graph is the ICIJ Offshore Leaks Database (<!-- num:store.nodes -->1,969,309<!-- /num --> nodes), committed as a Relate directory store. No API key is needed for anything on this page except re-running the eval with a model.

## 0. No install (1 minute)

Open <!-- num:links.pagesApp.link -->[https://rayyer220.github.io/ferrata/app/](https://rayyer220.github.io/ferrata/app/)<!-- /num -->. The workbench boots Relate WASM in your tab over the story-centred slice (<!-- num:slice.nodes -->111,099<!-- /num --> nodes; boot <!-- num:measured.wasmBoot -->≈12–18 s<!-- /num -->) and the banner says so. Then follow the clicks in step 2; the Eval tab shows the committed results.

## 1. Set up (a few minutes)

Node 22.12+ and git; macOS, Linux or Windows. Setup is the npm install, the build and a 37 MB download.

```sh
git clone https://github.com/RaYYeR220/ferrata
cd ferrata
npm run setup    # npm ci, build, link the ferrata command, fetch the relate CLI v1.5.0 into .tools/ (sha256-checked)
```

## 2. Walk the graph (2 minutes)

**Fast path, any machine:**

```sh
npx ferrata ui --store stores/offshoreleaks-slice
```

It is ready in <!-- num:measured.uiSlice -->≈2 s<!-- /num --> and prints a URL; open `http://127.0.0.1:7400/app/`. Then:

1. Type `MOSSACK FONSECA & CO.` in the search box and press Enter. Two intermediaries carry that exact name, each listed with its degree: the Panama one is the intermediary of <!-- num:story.panamaEdges -->4,364<!-- /num --> companies; the other has <!-- num:story.otherEdgesSlice -->0<!-- /num --> edges in the slice (<!-- num:story.otherEdges -->1<!-- /num --> in the full graph). The walker has to choose; nothing picks for it.
2. Click the Panama hit. The walk pins it by `name` and `countries`, and the frontier is <!-- num:story.sizes.1 -->1<!-- /num --> node.
3. In the menu, click the `intermediary_of` row (out, to Entity). The frontier is <!-- num:story.sizes.2 -->4,364<!-- /num --> companies.
4. In the jurisdiction facet, click `BVI`: <!-- num:story.sizes.3 -->1,372<!-- /num -->. In the status facet, click `Shelf company`: <!-- num:story.sizes.4 -->612<!-- /num -->.
5. Look at the **Compiled query** panel: one statement, four `$p` parameters, rebuilt at every click. Press **Run** (its label says where it runs: the slice, the whole graph, or this tab): <!-- num:story.sizes.4 -->612<!-- /num -->, with PROFILE numbers.
6. Guess a value: in the value box pick `jurisdiction`, type `British Virgin Islands`, press Enter. The step is refused in place, the fix-it offers `BVI` with its count, and the walk does not move.
7. Invent a relationship: type `INCORPORATED_IN` in the hop box and press Enter. Refused, with the hops that do exist.
8. Click the `officer_of` row (in, from Officer). The frontier becomes the <!-- num:story.sizes.5 -->3<!-- /num --> officers recorded as shareholders of those shelf companies, with how many each: <!-- num:story.officers -->FIRST SHAREHOLDERS LIMITED (363), CUSTODIAN LTD. (5) and CONSTANT LTD. (1)<!-- /num -->.
9. **Connect** tab: pick `WINTRIS INC.` as one end and `NORTHERN LIGHT FINANCE LTD.` as the other, and run it. The shortest path goes through their common intermediary; **Walk this path** turns it into a walk with its own compiled query.
10. **Eval** tab: every benchmark question, each method's verdict, and Ferrata's walks step by step.

**Full graph** (a 16 GB machine; it peaks at <!-- num:measured.ramFull -->≈8.3 GB<!-- /num -->):

```sh
npx ferrata ui
```

It opens <!-- num:store.nodes -->1,969,309<!-- /num --> nodes and <!-- num:store.rels -->3,273,524<!-- /num --> relationships in <!-- num:measured.openFull -->≈30–40 s<!-- /num -->, builds its name index in <!-- num:measured.nameIndexFull -->≈13–17 s<!-- /num -->, and the banner reads "full graph". There the search finds <!-- num:counted.exactAllFull -->5<!-- /num --> nodes named exactly `MOSSACK FONSECA & CO.`: the two intermediaries and <!-- num:counted.exactOfficersFull -->3<!-- /num --> officers. The same clicks give the same counts, and **Run over the whole graph** runs the statement on all of it. On the full graph the jurisdiction refusal suggests `BVI` with its count across every Entity (<!-- num:story.bviAll -->165,428<!-- /num -->).

## 3. Let your agent walk it (MCP)

From the repo root, after `npm run setup`:

```sh
claude mcp add ferrata -- npx ferrata mcp --store ./stores/offshoreleaks-slice
# or the full graph, on a 16 GB machine:
claude mcp add ferrata -- npx ferrata mcp --store ./stores/offshoreleaks
```

The server answers at once and opens the store in the background, so the first tool call waits for it: <!-- num:measured.mcpFirstCallSlice -->≈3 s<!-- /num --> on the slice, <!-- num:measured.mcpFirstCallFull -->≈70 s<!-- /num --> on the full graph (open plus name index, once per process). If your client gives up on the full graph, raise its timeouts (`MCP_TIMEOUT=120000 MCP_TOOL_TIMEOUT=180000 claude`) or use the slice.

Ask: *How many BVI shelf companies did the Panama Mossack Fonseca intermediary register?* The agent calls `find`, picks between the namesakes, hops and filters from the menus, and `answer` returns the rows with the compiled Cypher; the right answer is <!-- num:story.sizes.4 -->612<!-- /num -->. The server has no tool that takes Cypher. Other MCP clients: stdio, command `node`, args `["<repo>/apps/cli/dist/bin.js", "mcp", "--store", "<repo>/stores/offshoreleaks-slice"]`.

**Headless (`claude -p`, scripts, CI).** Save this as `ferrata.json` in the repo root:

```json
{ "mcpServers": { "ferrata": { "command": "npx", "args": ["ferrata", "mcp", "--store", "./stores/offshoreleaks-slice"] } } }
```

```sh
claude -p "How many BVI shelf companies did the Panama Mossack Fonseca intermediary register?" \
  --mcp-config ferrata.json --strict-mcp-config --allowedTools "mcp__ferrata"
```

Headless mode cannot ask for permission, so without the `--allowedTools` allow-list every Ferrata call is denied; `mcp__ferrata` allows all of that server's tools, and `--strict-mcp-config` keeps any other configured MCP server out of the run. With `--store ./stores/offshoreleaks` (the full graph) in `ferrata.json`, this exact command answered <!-- num:measured.headlessJudge -->612 in 3 runs of 3<!-- /num --> (<!-- num:measured.headlessJudgeWhere -->stock Claude Code, 2026-12-09<!-- /num -->).

On Windows, if the client cannot start `npx` directly, use `"command": "cmd", "args": ["/c", "npx", "ferrata", "mcp", "--store", "./stores/offshoreleaks-slice"]` (or `"command": "node"` with `apps/cli/dist/bin.js` as the first argument).

## 4. Where the ledger is

In the store, next to the data. A walk recorded with `--record` is a `Walk` node whose `STEP`s point (`SAW`) at the data nodes it passed through, with `ANSWERED_WITH` edges to its answer and a `FOLLOWED` edge to its `Route`. To record your own without touching the committed store, copy the slice first:

The ledger holds <!-- num:counted.ledger.walks -->968<!-- /num --> walks, <!-- num:counted.ledger.steps -->6,671<!-- /num --> steps and <!-- num:counted.ledger.routes -->256<!-- /num --> routes (<!-- num:counted.ledger.routesWon -->27<!-- /num --> with a confirmed win): the eval's small-tier F walks (v1 <!-- num:counted.ledger.smallF -->115<!-- /num -->, v2 <!-- num:counted.ledger.smallFv2 -->115<!-- /num -->, v3 <!-- num:counted.ledger.smallFv3 -->115<!-- /num -->), FR (<!-- num:counted.ledger.smallFRv2 -->115<!-- /num --> test, <!-- num:counted.ledger.smallFRv2train -->150<!-- /num --> train) and strong-tier F walks (v1 <!-- num:counted.ledger.strongF -->117<!-- /num -->, v2 <!-- num:counted.ledger.strongFv2 -->118<!-- /num -->, v3 <!-- num:counted.ledger.strongFv3 -->123<!-- /num -->; a resumed run records a question twice). The strong tier records through MCP, where `goal` is optional: <!-- num:counted.ledger.backfilledV1 -->4<!-- /num --> first-run, <!-- num:counted.ledger.backfilledV2 -->114<!-- /num --> v2 and <!-- num:counted.ledger.backfilledV3 -->119<!-- /num --> v3 walks came in without one, and `scripts/ledger-backfill.mjs` filled in their goal and question id from the question set and re-goaled and re-embedded their routes. The other strong-tier walks keep the goals the agent wrote, without a question id. The counts and the query that produced them are in `scripts/facts.json` (`counted.ledger`).

```sh
node -e "require('fs').cpSync('stores/offshoreleaks-slice','../slice-copy',{recursive:true})"
npx ferrata ui --store ../slice-copy --record
```

Walk, press **Save walk to the ledger**, then open **Replays** to step through it from the store and **Routes** to see the route it became. While that process holds the store as its writer, Relate itself can read it next to it (`.tools/relate.exe` on Windows):

```sh
.tools/relate query -d ../slice-copy --read-only=live "MATCH (w:Walk)-[st:STEP]->(s:Step) RETURN w.goal, st.i, s.op, s.args ORDER BY w.startedAt, st.i"
.tools/relate query -d ../slice-copy --read-only "MATCH (w:Walk)-[:STEP]->(:Step)-[:SAW]->(i:Intermediary) RETURN i.name, count(DISTINCT w) AS walks ORDER BY walks DESC"
```

`npx ferrata routes --store ../slice-copy` lists the routes, most confirmed wins first.

## 5. Check the eval from its cache (1 minute, no key)

```sh
npx ferrata eval report                          # rebuilds eval/results/summary.json from the committed JSONL
git diff --exit-code eval/results/summary.json   # byte-identical: the summary is dated by its newest result line
node scripts/render-docs.mjs --check             # every number in README, CLAIMS and this page matches it
```

The README's [Results](README.md#results) put the walk next to one-shot and agentic text2cypher on <!-- num:headline.size -->95<!-- /num --> of Neo4j's <!-- num:gold.questions -->115<!-- /num --> `text2cypher-2025v1` questions for this database. In short: on the strong tier Ferrata is <!-- num:strong.verdictShort -->on par with one-shot text2cypher<!-- /num --> (<!-- num:strong.F.correct -->34 / 95<!-- /num --> vs <!-- num:strong.T1.correct -->32 / 95<!-- /num -->, within run-to-run noise); on the small tier it scored <!-- num:small.verdictShort -->lower than one-shot text2cypher<!-- /num --> (<!-- num:small.F.correct -->24 / 95<!-- /num --> vs <!-- num:small.T1.correct -->34 / 95<!-- /num -->). The latest Ferrata runs (v3) follow a fix that a clean-clone check of this very path found: menus listed at most 12 property keys and hid low-fill ones such as `status`, so a stock agent answered <!-- num:story.sizes.3 -->1,372<!-- /num --> instead of <!-- num:story.sizes.4 -->612<!-- /num -->; the fix changed the menus only, and every earlier version stays in the tables. The pre-registered rules are in [eval/questions/SOURCE.md](eval/questions/SOURCE.md); every claim and the command that checks it are in [CLAIMS.md](CLAIMS.md).

Re-running a method calls a model, costs money and opens the full graph (peak <!-- num:measured.ramFull -->≈8.3 GB<!-- /num -->) for all <!-- num:gold.questions -->115<!-- /num --> questions. Send it to a scratch file so the committed run stays as it is: `npx ferrata eval run --tier small --method F --out eval/.cache/F-rerun.jsonl` with `VENICE_API_KEY` set (v1's F run cost <!-- num:v1.F.usd -->$0.104<!-- /num --> on the headline questions).
