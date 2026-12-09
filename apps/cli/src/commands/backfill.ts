// Backfills the goals of eval walks recorded through the MCP walker, where `goal` is optional: those Walks carry
// goal '(unspecified)' and no questionId, and their Routes the same goal (embedded from that text). The runner
// names them `<run>.<question id>`, so the question text comes from the question set. Idempotent; walks that
// already have a real goal are never touched, and neither are won routes: recall (wins >= 1) matches routes by
// goal, so a won route keeps the goal of the walk that won it (relabelWonRoutes), never a test question's.
import { embed, type Engine } from '@ferrata/core';

export const UNSPECIFIED = '(unspecified)';
/** `<run>.<question id>` of the MCP-recorded strong tiers (first run and every -vN). */
export const BACKFILL_RUN = /^(eval-strong-F(?:-v\d+)?)\.(.+)$/;

export interface BackfillReport {
  walks: number;
  routes: number;
  missingQuestions: string[];
}

export async function backfillGoals(
  engine: Engine,
  questions: { id: string; question: string }[],
  o: { dryRun?: boolean; embedText?: (s: string) => Promise<Float32Array> } = {},
): Promise<BackfillReport> {
  const text = new Map(questions.map((q) => [q.id, q.question]));
  const embedText = o.embedText ?? embed;
  const rows = (await engine.query('MATCH (w:Walk) WHERE w.goal = $u AND w.runId IS NOT NULL RETURN w.id AS id, w.runId AS run', { u: UNSPECIFIED })).rows;
  const todo: { id: string; qid: string; goal: string }[] = [];
  const missing = new Set<string>();
  for (const r of rows) {
    const m = BACKFILL_RUN.exec(String(r.run));
    if (!m) continue;
    const goal = text.get(m[2]!);
    if (goal === undefined) missing.add(m[2]!);
    else todo.push({ id: String(r.id), qid: m[2]!, goal });
  }
  todo.sort((a, b) => (a.id < b.id ? -1 : 1));
  if (!o.dryRun) {
    for (const w of todo) await engine.query('MATCH (w:Walk {id: $id}) SET w.goal = $goal, w.questionId = $qid', w);
  }
  // Routes with the placeholder goal that a backfilled-run walk followed: the goal of the smallest question id among
  // their walks (all real by now), embedded the way the ledger embeds a goal.
  const routes = (
    await engine.query(
      `MATCH (w:Walk)-[:FOLLOWED]->(r:Route) WHERE r.goal = $u AND coalesce(r.wins, 0) = 0 AND w.runId IS NOT NULL
       RETURN r.id AS rid, w.runId AS run`,
      { u: UNSPECIFIED },
    )
  ).rows;
  const byRoute = new Map<string, string>();
  for (const r of routes) {
    const m = BACKFILL_RUN.exec(String(r.run));
    const qid = m?.[2];
    if (!qid || !text.has(qid)) continue;
    const cur = byRoute.get(String(r.rid));
    if (cur === undefined || qid < cur) byRoute.set(String(r.rid), qid);
  }
  if (!o.dryRun) {
    for (const [rid, qid] of [...byRoute].sort()) {
      const goal = text.get(qid)!;
      await engine.query('MATCH (r:Route {id: $rid}) SET r.goal = $goal, r.goalEmbedding = vector($emb, 384, FLOAT32)', {
        rid, goal, emb: Array.from(await embedText(goal)),
      });
    }
  }
  return { walks: todo.length, routes: byRoute.size, missingQuestions: [...missing].sort() };
}

/**
 * Gives every won route (wins >= 1) the goal, and its embedding, of its first winning walk (confirmed, earliest
 * startedAt, then id) when it carries another: a route keeps the goal of the walk that created it, which can be a
 * test question's while the win came from a train walk. Idempotent. Returns the routes changed.
 */
export async function relabelWonRoutes(
  engine: Engine,
  o: { dryRun?: boolean; embedText?: (s: string) => Promise<Float32Array> } = {},
): Promise<{ routes: string[] }> {
  const embedText = o.embedText ?? embed;
  const rows = (
    await engine.query(
      `MATCH (w:Walk)-[:FOLLOWED]->(r:Route) WHERE r.wins >= 1 AND w.confirmed = true AND w.goal IS NOT NULL AND w.goal <> $u
       RETURN r.id AS rid, r.goal AS goal, w.goal AS won, w.startedAt AS at, w.id AS wid`,
      { u: UNSPECIFIED },
    )
  ).rows;
  const first = new Map<string, { goal: string; won: string; key: string }>();
  for (const r of rows) {
    const key = `${String(r.at ?? '')}\u0000${String(r.wid)}`;
    const cur = first.get(String(r.rid));
    if (!cur || key < cur.key) first.set(String(r.rid), { goal: String(r.goal ?? ''), won: String(r.won), key });
  }
  const change = [...first].filter(([, v]) => v.goal !== v.won).sort(([a], [b]) => (a < b ? -1 : 1));
  if (!o.dryRun) {
    for (const [rid, v] of change) {
      await engine.query('MATCH (r:Route {id: $rid}) SET r.goal = $goal, r.goalEmbedding = vector($emb, 384, FLOAT32)', {
        rid, goal: v.won, emb: Array.from(await embedText(v.won)),
      });
    }
  }
  return { routes: change.map(([rid]) => rid) };
}
