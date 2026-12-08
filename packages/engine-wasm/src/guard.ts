/** A statement that starts with a write clause (the UI server's first check). */
export const WRITE_CLASS = /^\s*(CREATE|MERGE|DELETE|SET|REMOVE|DROP|LOAD)/i;

/** String literals, quoted names and comments: their text is never a clause. */
const LITERALS = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`]|``)*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const LOAD_CSV = /(^|[^.\w$])LOAD\s+CSV(?![\w$])/i;
const WRITE_CLAUSE = /(^|[^.\w$])(CREATE|MERGE|DELETE|DETACH|SET|REMOVE|DROP|LOAD|FOREACH)(?![\w$])/i;
/** A procedure (CALL x.y.z, with or without parentheses) or function (x.y(…)) whose name says it writes. */
const WRITE_PROCEDURE = /(^|[^.\w$])CALL\s+(?:[A-Za-z_$][\w$]*\.)*(create|drop|set|delete|remove|merge|add|load|import|write)\w*/i;
const WRITE_FUNCTION = /\.(create|drop|set|delete|remove|merge|add|load|import|write)\w*\s*\(/i;

/**
 * Why a statement is refused, or null when its text shows no write: LOAD CSV (it reads local files), a write
 * clause anywhere outside literals, quoted names and comments, or a write-named procedure or function.
 * The only guard for handles that are not read-only themselves (the browser engine, a recording UI server)
 * and a second one for those that are.
 */
export function writeRefusal(cypher: string): string | null {
  const bare = cypher.replace(LITERALS, "''");
  if (LOAD_CSV.test(bare)) return 'LOAD CSV is refused: it reads files';
  if (WRITE_CLASS.test(bare) || WRITE_CLAUSE.test(bare)) return 'write statements are refused: this engine is read-only';
  if (WRITE_PROCEDURE.test(bare) || WRITE_FUNCTION.test(bare)) return 'write procedures are refused: this engine is read-only';
  return null;
}

export const isWriteStatement = (cypher: string): boolean => writeRefusal(cypher) !== null;
