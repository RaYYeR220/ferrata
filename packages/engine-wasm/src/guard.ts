/** A statement that starts with a write clause (the UI server's first check). */
export const WRITE_CLASS = /^\s*(CREATE|MERGE|DELETE|SET|REMOVE|DROP|LOAD)/i;

/** String literals, quoted names and comments, matched together so that one never starts inside another. */
// A // comment ends at any line terminator Cypher's lexer knows (\n, \r, U+2028, U+2029), not only \n: the
// terminator is left in place, so what follows it is still read.
const TOKENS = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`]|``)*`|\/\/[^\n\r\u2028\u2029]*|\/\*[\s\S]*?\*\//g;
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
/** Procedure families that write, run Cypher or administer, whatever their last name segment says. */
const WRITE_FAMILIES = /^(apoc\.(refactor|periodic|cypher|do|export|trigger|atomic|lock|schema|create|merge)|dbms)(\.|$)/;
const writesByName = (bare: string) =>
  [...bare.matchAll(CALL_NAME), ...bare.matchAll(DOTTED_CALL)].some((m) => {
    const name = m[1]!.replace(/\s+/g, '');
    return WRITE_FAMILIES.test(name.toLowerCase()) || name.split('.').some(writeWord);
  });

const WORD_CHAR = /[\w$]/;

/**
 * The statement with what is never a clause neutralised. A string literal becomes '' and a comment a space (it
 * separates tokens: CALL, an empty block comment, then db.create.x is still a call). A quoted name becomes, for
 * `names`, its bare text, so CALL `db`.`create`.x still reads as a call to db.create.x; otherwise a placeholder, so
 * a quoted label, key or alias that is a write word (n:`Set`, n.`delete`, AS `set`) is never read as a clause.
 * Either way it is padded with a space where it touches a word character, because Cypher reads DELETE`n` as two
 * tokens: the keyword keeps its word boundary.
 */
function normalise(cypher: string, names: boolean): string {
  return cypher.replace(TOKENS, (t, at: number, all: string) => {
    if (t.startsWith('/')) return ' ';
    if (!t.startsWith('`')) return "''";
    const text = names ? t.slice(1, -1).replace(/``/g, '`').replace(/[^\w$]/g, '_') : '_q_';
    const before = WORD_CHAR.test(all.charAt(at - 1)) ? ' ' : '';
    const after = WORD_CHAR.test(all.charAt(at + t.length)) ? ' ' : '';
    return before + text + after;
  });
}

/**
 * Why a statement is refused, or null when its text shows no write: LOAD CSV (it reads local files), a write
 * clause anywhere outside literals, quoted names and comments, or a write-named procedure or function.
 * The only guard for handles that are not read-only themselves (the browser engine, a recording UI server)
 * and a second one for those that are.
 */
export function writeRefusal(cypher: string): string | null {
  const clauses = normalise(cypher, false);
  if (LOAD_CSV.test(clauses)) return 'LOAD CSV is refused: it reads files';
  if (WRITE_CLASS.test(clauses) || WRITE_CLAUSE.test(clauses)) return 'write statements are refused: this engine is read-only';
  if (writesByName(normalise(cypher, true))) return 'write procedures are refused: this engine is read-only';
  return null;
}

export const isWriteStatement = (cypher: string): boolean => writeRefusal(cypher) !== null;
