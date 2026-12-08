/** A statement that starts with a write clause (the UI server's first check). */
export const WRITE_CLASS = /^\s*(CREATE|MERGE|DELETE|SET|REMOVE|DROP|LOAD)/i;

const LITERALS = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`]|``)*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const WRITE_CLAUSE = /(^|[^.\w$])(CREATE|MERGE|DELETE|DETACH|SET|REMOVE|DROP|LOAD|FOREACH)(?![\w$])/i;
const WRITE_PROCEDURE = /\.(create|drop|set|delete|remove|merge|add)\w*\s*\(/i;

/**
 * Whether a statement writes, as far as its text shows: a write clause anywhere outside string literals,
 * comments and quoted names, or a call to a write-named procedure. For handles that are not read-only
 * themselves (the browser engine, a recording UI server), where the regex is the only guard.
 */
export function isWriteStatement(cypher: string): boolean {
  if (WRITE_CLASS.test(cypher)) return true;
  const bare = cypher.replace(LITERALS, "''");
  return WRITE_CLAUSE.test(bare) || WRITE_PROCEDURE.test(bare);
}
