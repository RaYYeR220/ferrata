import type { StatementPlan } from '@ferrata/core';

// Two gates keep a read-only engine read-only. The primary one is Relate's own reading of a statement (planRefusal
// over EXPLAIN: nothing runs), where the engine offers it (native: the UI server's /query). The text guard
// (writeRefusal) runs before it everywhere, and alone where there is no plan (the browser engine).
// Whitespace below is JavaScript's \s plus U+0085 (NEL), which Relate's lexer also skips between tokens.

/**
 * A statement that starts with a write clause (the UI server's first check). INSERT is GQL's CREATE and ALTER
 * changes the graph type (ALTER CURRENT GRAPH TYPE ADD …); Relate 1.5 runs both.
 */
export const WRITE_CLASS = /^[\s\u0085]*(CREATE|MERGE|INSERT|DELETE|SET|REMOVE|DROP|ALTER|LOAD)/i;

/** String literals, quoted names and comments, matched together so that one never starts inside another. */
// A // comment ends at any line terminator Cypher's lexer knows (\n, \r, U+2028, U+2029), not only \n: the
// terminator is left in place, so what follows it is still read. A backslash escapes any character in a string,
// a line break included, as in Relate's lexer. Every token runs to its closer or to the end of the text and never
// backtracks, so the scan is linear in the text's length; the closer's capture group is empty when it is unclosed.
const TOKENS = /'(?:[^'\\]|\\[\s\S]?)*(')?|"(?:[^"\\]|\\[\s\S]?)*(")?|`(?:[^`]|``)*(`)?|\/\/[^\n\r\u2028\u2029]*|\/\*[\s\S]*?(?:(\*\/)|$)/g;
const LOAD_CSV = /(^|[^.\w$])LOAD[^\w$]*CSV(?![\w$])/i;
const WRITE_CLAUSE = /(^|[^.\w$])(CREATE|MERGE|INSERT|DELETE|DETACH|SET|REMOVE|DROP|ALTER|LOAD|FOREACH)(?![\w$])/i;
/** A procedure call: CALL, then the name (CALL { … } and CALL (…) { … } are subqueries, not calls). */
const PROC_CALL = /(?:^|[^.\w$])CALL[\s\u0085]+((?:[A-Za-z_$][\w$]*[\s\u0085]*\.[\s\u0085]*)*[A-Za-z_$][\w$]*)/gi;
/**
 * Statements that administer rather than read (SHOW TRANSACTIONS, SHOW SETTINGS, TERMINATE TRANSACTIONS …), wherever
 * they stand. SHOW [kind] INDEXES and CONSTRAINTS (schema introspection) pass the text; the plan gate refuses every
 * SHOW on a planned engine.
 */
const ADMIN = /(^|[^.:\w$])(TERMINATE|SHOW(?![\s\u0085]+(?:[A-Za-z]+[\s\u0085]+)?(?:INDEX|INDEXES|CONSTRAINT|CONSTRAINTS)(?![\w$])))(?![\w$])/i;
/** USE and the graph it names; only the store's own graph, neo4j, is read. */
const USE_GRAPH = /(?:^|[^.:\w$])USE[\s\u0085]+([\w$]+)/gi;
/** The name after CALL: a procedure, with or without parentheses. */
const CALL_NAME = /(?:^|[^.\w$])CALL[^\w$]*((?:[A-Za-z_$][\w$]*[\s\u0085]*\.[\s\u0085]*)*[A-Za-z_$][\w$]*)/gi;
/** Every maximal dotted name a.b.c; one match per chain, so the scan is linear (a.b.c(…) calls are picked after). */
const CHAIN = /[A-Za-z_$][\w$]*(?:[\s\u0085]*\.[\s\u0085]*[A-Za-z_$][\w$]*)*/g;
const OPEN_PAREN = /[\s\u0085]*\(/y;
const WRITE_WORD = /^(create|drop|set|delete|remove|merge|add|load|import|write)/i;
/** A name segment that starts with a write word, as a whole word (create, createNodeIndex) and not a longer one (address). */
function writeWord(segment: string): boolean {
  const seg = segment.trim();
  const m = WRITE_WORD.exec(seg);
  return !!m && !/[a-z]/.test(seg.charAt(m[0].length));
}
/** Procedure families that write, run Cypher or administer, whatever their last name segment says. */
const WRITE_FAMILIES = /^(apoc\.(refactor|periodic|cypher|do|export|trigger|atomic|lock|schema|create|merge)|dbms)(\.|$)/;
/** Dotted function or procedure calls a.b.c(…). */
function dottedCalls(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(CHAIN)) {
    if (!m[0].includes('.')) continue;
    OPEN_PAREN.lastIndex = m.index + m[0].length;
    if (OPEN_PAREN.test(text)) out.push(m[0]);
  }
  return out;
}
const writesByName = (bare: string) =>
  [...[...bare.matchAll(CALL_NAME)].map((m) => m[1]!), ...dottedCalls(bare)].some((raw) => {
    const name = raw.replace(/[\s\u0085]+/g, '');
    return WRITE_FAMILIES.test(name.toLowerCase()) || name.split('.').some(writeWord);
  });

const WORD_CHAR = /[\w$]/;

/**
 * The statement with what is never a clause neutralised. A string literal becomes '' and a comment a space (it
 * separates tokens: CALL, an empty block comment, then db.create.x is still a call). A quoted name becomes, for
 * `names`, its bare text with its dots kept, so CALL `db`.`create`.x and CALL `db.create.x` still read as a call
 * to db.create.x; otherwise a placeholder, so a quoted label, key or alias that is a write word (n:`Set`,
 * n.`delete`, AS `set`) is never read as a clause. Either way it is padded with a space where it touches a word
 * character, because Cypher reads DELETE`n` as two tokens: the keyword keeps its word boundary. An unclosed string,
 * quoted name or block comment (Relate rejects the statement) is kept as it is, so it hides nothing.
 */
function normalise(cypher: string, names: boolean): string {
  type Closer = string | undefined;
  return cypher.replace(TOKENS, (t: string, q: Closer, dq: Closer, bq: Closer, bc: Closer, at: number, all: string) => {
    if (!(q ?? dq ?? bq ?? bc) && !t.startsWith('//')) return t;
    if (t.startsWith('/')) return ' ';
    if (!t.startsWith('`')) return "''";
    const text = names ? t.slice(1, -1).replace(/``/g, '`').replace(/[^\w$.]/g, '_') : '_q_';
    const before = WORD_CHAR.test(all.charAt(at - 1)) ? ' ' : '';
    const after = WORD_CHAR.test(all.charAt(at + t.length)) ? ' ' : '';
    return before + text + after;
  });
}

/**
 * Why a statement is refused, or null when its text shows no write: a backslash outside a string (Relate decodes
 * \uXXXX escapes in keywords and names, so `SET` is SET), LOAD CSV (it reads local files), a write clause
 * anywhere outside literals, quoted names and comments, or a write-named procedure or function.
 * The only guard for handles that are neither read-only themselves nor planned (the browser engine), and the first
 * one before planRefusal for those that are.
 */
export function writeRefusal(cypher: string): string | null {
  const clauses = normalise(cypher, false);
  if (clauses.includes('\\')) return 'a backslash outside a string is refused: Relate reads \\u escapes in keywords and names';
  if (LOAD_CSV.test(clauses)) return 'LOAD CSV is refused: it reads files';
  if (WRITE_CLASS.test(clauses) || WRITE_CLAUSE.test(clauses)) return 'write statements are refused: this engine is read-only';
  if (ADMIN.test(clauses)) return 'SHOW and TERMINATE are refused: this engine runs reads of the graph only';
  const graph = [...clauses.matchAll(USE_GRAPH)].find((m) => m[1]!.toLowerCase() !== 'neo4j');
  if (graph) return `USE ${graph[1]} is refused: this engine reads the store's own graph only`;
  const names = normalise(cypher, true);
  if (writesByName(names)) return 'write procedures are refused: this engine is read-only';
  // Every CALLed procedure is checked by name too: a call inside COUNT {}, COLLECT {} or EXISTS {} is not in the plan.
  const off = [...names.matchAll(PROC_CALL)].map((m) => m[1]!.replace(/[\s\u0085]+/g, '')).find((p) => !READ_PROCEDURES.has(p));
  if (off !== undefined) return `procedure ${off} is refused: only read-only procedures run here`;
  return null;
}

/**
 * The procedures a planned read may call, by the name Relate resolves (its plan's ProcedureCall). Read-only and
 * side-effect free; left out are the write ones, the waits (db.awaitIndex…), maintenance (db.checkpoint, caches)
 * and the dbms. and tx. ones.
 */
export const READ_PROCEDURES: ReadonlySet<string> = new Set([
  'db.labels',
  'db.propertyKeys',
  'db.relationshipTypes',
  'db.schema.nodeTypeProperties',
  'db.schema.relTypeProperties',
  'db.schema.visualization',
  'db.index.fulltext.queryNodes',
  'db.index.fulltext.queryRelationships',
  'db.index.fulltext.listAvailableAnalyzers',
  'db.index.vector.queryNodes',
  'db.index.vector.queryRelationships',
  'db.info',
  'db.ping',
  'db.stats.retrieve',
]);

const PLAN_CLASS: Record<string, string> = { w: 'a write', rw: 'a read and write', s: 'a schema change' };

/**
 * Why a statement is refused on its plan (EXPLAIN: Relate plans it and runs nothing), or null when the plan only
 * reads the store's graph: Relate classes it 'r', it runs on the neo4j graph, it has no Catalog operator (SHOW,
 * TERMINATE) and every procedure in its tree is in READ_PROCEDURES. A write, a schema or graph-type change, LOAD CSV
 * and CALL subqueries (both classed read and write) are refused. Procedures inside COUNT/COLLECT/EXISTS {} are not in
 * the tree; writeRefusal, which runs first, checks them by name.
 */
export function planRefusal(plan: StatementPlan): string | null {
  if (plan.namespace !== 'neo4j') return `refused: the statement runs on the ${JSON.stringify(plan.namespace)} graph, and this engine reads the store's own graph only`;
  if (plan.operators.includes('Catalog')) return 'refused: Relate plans this statement as an administration or catalog command (SHOW, TERMINATE), and this engine runs reads of the graph only';
  if (plan.queryType !== 'r') {
    return `write statements are refused: Relate plans this statement as ${PLAN_CLASS[plan.queryType] ?? `class ${JSON.stringify(plan.queryType)}`}, and this engine runs reads only`;
  }
  const other = plan.procedures.find((p) => !READ_PROCEDURES.has(p));
  if (other !== undefined) return `procedure ${other} is refused: only read-only procedures run here`;
  return null;
}
