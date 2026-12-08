/** A statement that starts with a write clause (the UI server's first check). */
export const WRITE_CLASS = /^\s*(CREATE|MERGE|DELETE|SET|REMOVE|DROP|LOAD)/i;

/** String literals, quoted names and comments, matched together so that one never starts inside another. */
const TOKENS = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`]|``)*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const LOAD_CSV = /(^|[^.\w$])LOAD[^\w$]*CSV(?![\w$])/i;
const WRITE_CLAUSE = /(^|[^.\w$])(CREATE|MERGE|DELETE|DETACH|SET|REMOVE|DROP|LOAD|FOREACH)(?![\w$])/i;
/** The name after CALL (a procedure, with or without parentheses), and dotted function calls a.b.c(…). */
const CALL_NAME = /(?:^|[^.\w$])CALL[^\w$]*((?:[A-Za-z_$][\w$]*\s*\.\s*)*[A-Za-z_$][\w$]*)/gi;
const DOTTED_CALL = /(?:^|[^\w$.])((?:[A-Za-z_$][\w$]*\s*\.\s*)+[A-Za-z_$][\w$]*)\s*\(/g;
const WRITE_WORD = /^(create|drop|set|delete|remove|merge|add|load|import|write)/i;
/** A name segment that starts with a write word, as a whole word (create, createNodeIndex) and not a longer one (address). */
function writeWord(segment: string): boolean {
  const seg = segment.trim();
  const m = WRITE_WORD.exec(seg);
  return !!m && !/[a-z]/.test(seg.charAt(m[0].length));
}
const writesByName = (bare: string) =>
  [...bare.matchAll(CALL_NAME), ...bare.matchAll(DOTTED_CALL)].some((m) => m[1]!.split('.').some(writeWord));

/**
 * The statement with what is never a clause neutralised: a string literal becomes '', a comment a space (it
 * separates tokens: CALL, an empty block comment, then db.create.x is still a call), and a quoted name its bare
 * text (so CALL `db`.`create`.x still reads as a call to db.create.x).
 */
function bareText(cypher: string): string {
  return cypher.replace(TOKENS, (t) => {
    if (t.startsWith('`')) return t.slice(1, -1).replace(/``/g, '`').replace(/[^\w$]/g, '_');
    if (t.startsWith('/')) return ' ';
    return "''";
  });
}

/**
 * Why a statement is refused, or null when its text shows no write: LOAD CSV (it reads local files), a write
 * clause anywhere outside literals and comments, or a write-named procedure or function.
 * The only guard for handles that are not read-only themselves (the browser engine, a recording UI server)
 * and a second one for those that are.
 */
export function writeRefusal(cypher: string): string | null {
  const bare = bareText(cypher);
  if (LOAD_CSV.test(bare)) return 'LOAD CSV is refused: it reads files';
  if (WRITE_CLASS.test(bare) || WRITE_CLAUSE.test(bare)) return 'write statements are refused: this engine is read-only';
  if (writesByName(bare)) return 'write procedures are refused: this engine is read-only';
  return null;
}

export const isWriteStatement = (cypher: string): boolean => writeRefusal(cypher) !== null;
