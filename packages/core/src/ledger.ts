import { createHash, randomBytes } from 'node:crypto';
import type { Engine } from './engine';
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
  answerNodeIds?: number[];
  tokensIn?: number;
  tokensOut?: number;
  usd?: number;
  ms: number;
  win?: boolean;
}

const MAX_SAW = 5;
const MAX_ANSWER = 25;
const NOT_LEDGER = 'NOT d:Walk AND NOT d:Step AND NOT d:Route';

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

const newWalkId = () => `w_${Date.now().toString(36)}_${randomBytes(5).toString('hex')}`;
const routeIdOf = (signature: string) => 'r_' + createHash('sha1').update(signature).digest('hex').slice(0, 16);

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
): Promise<{ walkId: string; routeId: string | null }> {
  if (engine.readOnly) throw new Error('recordWalk needs a writable engine; this one is read-only');
  if (!engine.transaction) throw new Error('recordWalk needs an engine with transactions (native)');
  if (embedding && embedding.length !== 384) throw new Error(`goal embedding must have 384 dimensions, got ${embedding.length}`);

  const walkId = newWalkId();
  const startedAt = new Date(Date.now() - Math.max(0, w.ms)).toISOString();
  const compiled = w.pattern && !w.cypher ? compile(w.pattern) : null;
  const cypher = w.cypher ?? compiled?.cypher ?? null;
  const params = w.params ?? compiled?.params ?? null;
  const withRoute = !!(w.pattern && embedding && w.outcome === 'answered');
  const win = w.win === true;

  return engine.transaction(async (tx) => {
    await tx.query(
      `CREATE (w:Walk {id: $id, goal: $goal, method: $method, model: $model, runId: $runId, questionId: $questionId,
                       startedAt: $startedAt, ms: $ms, steps: $steps, tokensIn: $tokensIn, tokensOut: $tokensOut,
                       usd: $usd, outcome: $outcome, cypher: $cypher, params: $params, confirmed: $win})`,
      {
        id: walkId, goal: w.goal, method: w.method, model: w.model ?? null, runId: w.runId ?? null,
        questionId: w.questionId ?? null, startedAt, ms: Math.round(w.ms), steps: w.steps.length,
        tokensIn: w.tokensIn ?? null, tokensOut: w.tokensOut ?? null, usd: w.usd ?? null, outcome: w.outcome,
        cypher, params: params === null ? null : json(params), win,
      },
    );

    for (const s of w.steps) {
      const saw = uniqueInts(s.sawNodeIds ?? [], MAX_SAW);
      await tx.query(
        `MATCH (w:Walk {id: $wid})
         CREATE (w)-[:STEP {i: $i}]->(s:Step {op: $op, args: $args, ok: $ok, refused: $refused,
                                              menuSize: $menuSize, frontier: $frontier, ms: $ms})
         WITH s
         MATCH (d) WHERE d.node_id IN $ids AND ${NOT_LEDGER}
         CREATE (s)-[:SAW]->(d)`,
        {
          wid: walkId, i: s.i, op: s.op, args: json(s.args), ok: s.ok, refused: s.refusal ?? null,
          menuSize: s.menuSize, frontier: s.frontier ?? null, ms: Math.round(s.ms), ids: saw,
        },
      );
    }

    const answers = uniqueInts(w.answerNodeIds ?? [], MAX_ANSWER);
    if (answers.length > 0) {
      await tx.query(
        `MATCH (w:Walk {id: $wid})
         MATCH (d) WHERE d.node_id IN $ids AND ${NOT_LEDGER}
         CREATE (w)-[:ANSWERED_WITH]->(d)`,
        { wid: walkId, ids: answers },
      );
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
    }
    return { walkId, routeId };
  });
}

/** A confirmed walk counts once: Walk.confirmed = true and Route.wins += 1 (a no-op if already confirmed). */
export async function confirmWalk(engine: Engine, walkId: string): Promise<void> {
  if (engine.readOnly) throw new Error('confirmWalk needs a writable engine; this one is read-only');
  const run = async (tx: Engine) => {
    await tx.query(
      `MATCH (w:Walk {id: $id}) WHERE coalesce(w.confirmed, false) = false
       SET w.confirmed = true
       WITH w
       OPTIONAL MATCH (w)-[:FOLLOWED]->(r:Route)
       SET r.wins = r.wins + 1`,
      { id: walkId },
    );
  };
  if (engine.transaction) await engine.transaction(run);
  else await run(engine);
}
