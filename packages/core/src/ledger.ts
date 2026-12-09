import { EXCLUDED_LABELS } from './catalog';
import type { Engine } from './engine';
import type { Paged } from './execute';
import type { Pattern } from './pattern';
import type { StepRecord } from './cursor';
import { compile } from './compile';
import { routeSignature } from './routes';

export { routeSignature, recallRoutes, type RouteHit } from './routes';

export interface WalkRecord {
  goal: string;
  method: 'ferrata' | 'human';
  model?: string;
  runId?: string;
  questionId?: string;
  steps: StepRecord[];
  pattern: Pattern | null;
  outcome: 'answered' | 'gave_up' | 'step_cap' | 'error';
  cypher?: string;
  params?: Record<string, unknown>;
  /** The answer was over the engine's value limit and was read in pages (AnswerResult.paged). */
  paged?: Paged;
  answerNodeIds?: number[];
  tokensIn?: number;
  tokensOut?: number;
  usd?: number;
  ms: number;
  win?: boolean;
}

// A step's focus node plus up to 5 sampled frontier nodes.
const MAX_SAW = 6;
const MAX_ANSWER = 25;

const DDL = [
  'CREATE CONSTRAINT walk_id IF NOT EXISTS FOR (w:Walk) REQUIRE w.id IS UNIQUE',
  'CREATE CONSTRAINT route_signature IF NOT EXISTS FOR (r:Route) REQUIRE r.signature IS UNIQUE',
  // wins is declared so recall can pre-filter on it.
  `CREATE VECTOR INDEX route_goal IF NOT EXISTS FOR (r:Route) ON (r.goalEmbedding) WITH [r.wins]
   OPTIONS {indexConfig: {\`vector.dimensions\`: 384, \`vector.similarity_function\`: 'cosine'}}`,
];

/** Idempotent. Needs a writable engine. */
export async function ensureLedgerSchema(engine: Engine): Promise<void> {
  if (engine.readOnly) throw new Error('cannot create the ledger schema on a read-only engine');
  for (const stmt of DDL) await engine.query(stmt);
}

function json(v: unknown): string {
  const s = JSON.stringify(v ?? null);
  if (s === undefined) throw new Error('ledger value is not JSON-serializable');
  return s;
}

function randomHex(bytes: number): string {
  const b = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}
const newWalkId = () => `w_${Date.now().toString(36)}_${randomHex(5)}`;

/** Pure-JS 53-bit string hash (cyrb53); no node: imports so the core barrel stays browser-safe. */
function routeIdOf(str: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 'r_' + (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

const ident = (n: string) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(n) ? n : '`' + n.replace(/`/g, '``') + '`');

/** Every label but Ferrata's own (catalog and ledger), so SAW never links a catalog or ledger node. */
async function dataLabels(engine: Engine): Promise<string[]> {
  const r = await engine.query('CALL db.labels() YIELD label RETURN label');
  return r.rows.map((x) => String(x.label)).filter((l) => !EXCLUDED_LABELS.has(l));
}

const uniqueInts = (xs: unknown[], max: number): number[] => {
  const out: number[] = [];
  for (const x of xs) {
    if (typeof x === 'number' && Number.isInteger(x) && !out.includes(x)) out.push(x);
    if (out.length >= max) break;
  }
  return out;
};

/**
 * Writes the whole walk (Walk, Steps, SAW, ANSWERED_WITH, Route, FOLLOWED) in one transaction.
 * A Route is only recorded for an answered walk with a pattern and a goal embedding.
 */
export async function recordWalk(
  engine: Engine,
  w: WalkRecord,
  embedding?: Float32Array,
  /** `id` and `startedAt` fix what is otherwise random and clock-based (a seed built twice must be the same bytes). */
  opts?: { labels?: string[]; id?: string; startedAt?: string },
): Promise<{ walkId: string; routeId: string | null }> {
  if (engine.readOnly) throw new Error('recordWalk needs a writable engine; this one is read-only');
  if (!engine.transaction) throw new Error('recordWalk needs an engine with transactions (native)');
  if (embedding && embedding.length !== 384) throw new Error(`goal embedding must have 384 dimensions, got ${embedding.length}`);

  const walkId = opts?.id ?? newWalkId();
  const startedAt = opts?.startedAt ?? new Date(Date.now() - Math.max(0, w.ms)).toISOString();
  const compiled = w.pattern && !w.cypher ? compile(w.pattern) : null;
  const cypher = w.cypher ?? compiled?.cypher ?? null;
  const params = w.params ?? compiled?.params ?? null;
  const withRoute = !!(w.pattern && embedding && w.outcome === 'answered');
  const win = w.win === true;

  return engine.transaction(async (tx) => {
    await tx.query(
      `CREATE (w:Walk {id: $id, goal: $goal, method: $method, model: $model, runId: $runId, questionId: $questionId,
                       startedAt: $startedAt, ms: $ms, steps: $steps, tokensIn: $tokensIn, tokensOut: $tokensOut,
                       usd: $usd, outcome: $outcome, cypher: $cypher, params: $params, paged: $paged, confirmed: $win})`,
      {
        id: walkId, goal: w.goal, method: w.method, model: w.model ?? null, runId: w.runId ?? null,
        questionId: w.questionId ?? null, startedAt, ms: Math.round(w.ms), steps: w.steps.length,
        tokensIn: w.tokensIn ?? null, tokensOut: w.tokensOut ?? null, usd: w.usd ?? null, outcome: w.outcome,
        cypher, params: params === null ? null : json(params), paged: w.paged ? json(w.paged) : null, win,
      },
    );

    const pairs: { i: number; id: number }[] = [];
    for (const s of w.steps) {
      await tx.query(
        `MATCH (w:Walk {id: $wid})
         CREATE (w)-[:STEP {i: $i}]->(:Step {op: $op, args: $args, ok: $ok, refused: $refused,
                                             menuSize: $menuSize, frontier: $frontier, frontierCapped: $capped, ms: $ms,
                                             engineError: $engineError})`,
        {
          wid: walkId, i: s.i, op: s.op, args: json(s.args), ok: s.ok, refused: s.refusal ?? null,
          menuSize: s.menuSize, frontier: s.frontier ?? null, capped: s.frontierCapped ?? null, ms: Math.round(s.ms),
          engineError: s.engineError ? json(s.engineError) : null,
        },
      );
      for (const id of uniqueInts(s.sawNodeIds ?? [], MAX_SAW)) pairs.push({ i: s.i, id });
    }

    const answers = uniqueInts(w.answerNodeIds ?? [], MAX_ANSWER);
    if (pairs.length > 0 || answers.length > 0) {
      // Per catalog label, so a node_id index on that label can serve each lookup (no all-node scan).
      const labels = opts?.labels ?? (await dataLabels(tx));
      for (const l of labels) {
        if (pairs.length > 0) {
          await tx.query(
            `UNWIND $pairs AS p
             MATCH (:Walk {id: $wid})-[:STEP {i: p.i}]->(s:Step)
             MATCH (n:${ident(l)}) WHERE n.node_id = p.id
             CREATE (s)-[:SAW]->(n)`,
            { wid: walkId, pairs },
          );
        }
        if (answers.length > 0) {
          await tx.query(
            `MATCH (w:Walk {id: $wid})
             MATCH (n:${ident(l)}) WHERE n.node_id IN $ids
             CREATE (w)-[:ANSWERED_WITH]->(n)`,
            { wid: walkId, ids: answers },
          );
        }
      }
    }

    let routeId: string | null = null;
    if (withRoute && w.pattern && embedding) {
      const signature = routeSignature(w.pattern);
      const template = cypher ?? compile(w.pattern).cypher;
      routeId = routeIdOf(signature);
      await tx.query(
        `MATCH (w:Walk {id: $wid})
         MERGE (r:Route {signature: $sig})
         ON CREATE SET r.id = $rid, r.template = $template, r.goal = $goal, r.goalEmbedding = vector($emb, 384, FLOAT32),
                       r.steps = $steps, r.uses = 0, r.wins = 0
         SET r.uses = r.uses + 1, r.wins = r.wins + $winInc
         CREATE (w)-[:FOLLOWED]->(r)`,
        {
          wid: walkId, sig: signature, rid: routeId, template, goal: w.goal, emb: Array.from(embedding),
          steps: json(w.steps.filter((s) => s.ok).map((s) => ({ op: s.op, args: s.args }))), winInc: win ? 1 : 0,
        },
      );
      if (win) {
        // A route's first win names it: recall matches routes by goal, so a won route carries the goal it won on,
        // not the goal of whichever walk created it.
        await tx.query('MATCH (r:Route {signature: $sig}) WHERE r.wins = 1 SET r.goal = $goal, r.goalEmbedding = vector($emb, 384, FLOAT32)', {
          sig: signature, goal: w.goal, emb: Array.from(embedding),
        });
      }
    }
    return { walkId, routeId };
  });
}

/** A confirmed walk counts once: Walk.confirmed = true and Route.wins += 1. Returns false for an unknown walk id. */
export async function confirmWalk(engine: Engine, walkId: string): Promise<boolean> {
  if (engine.readOnly) throw new Error('confirmWalk needs a writable engine; this one is read-only');
  const run = async (tx: Engine): Promise<boolean> => {
    const found = await tx.query('MATCH (w:Walk {id: $id}) RETURN coalesce(w.confirmed, false) AS c', { id: walkId });
    if (found.rows.length === 0) return false;
    if (found.rows[0]!.c === true) return true;
    await tx.query(
      `MATCH (w:Walk {id: $id})
       SET w.confirmed = true
       WITH w
       OPTIONAL MATCH (w)-[:FOLLOWED]->(r:Route)
       SET r.wins = r.wins + 1`,
      { id: walkId },
    );
    return true;
  };
  return engine.transaction ? engine.transaction(run) : run(engine);
}
