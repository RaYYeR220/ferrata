import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Engine } from '../../src/engine';
// Test-only: reaches the native engine through the workspace alias, never as a package dependency.
import { openNative } from '@ferrata/engine-native';

const FIXTURE = fileURLToPath(new URL('./offshore-mini.cypher', import.meta.url));

/** Split a script on `;` at end of line, dropping `//` comment lines and blanks. */
export function splitStatements(script: string): string[] {
  return script
    .replace(/\r\n/g, '\n')
    .split(/;[ \t]*(?:\n|$)/)
    .map((chunk) =>
      chunk
        .split('\n')
        .filter((l) => !l.trimStart().startsWith('//'))
        .join('\n')
        .trim(),
    )
    .filter((s) => s.length > 0);
}

const STRING_LITERAL = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g;
const WRITE_CLAUSE = /(CREATE|MERGE|DELETE|DETACH|SET|REMOVE|DROP|LOAD)/i;

/**
 * Opens `:memory:` and loads the fixture. A memory store cannot be reopened read-only after loading,
 * so `readOnly` returns a guard that rejects write statements. `fulltext: false` skips the fixture's
 * fulltext index, as on a freshly pulled store.
 */
export async function openFixture(opts: { readOnly?: boolean; fulltext?: boolean } = {}): Promise<Engine> {
  const engine = openNative(':memory:');
  for (const stmt of splitStatements(readFileSync(FIXTURE, 'utf8'))) {
    if (opts.fulltext === false && /^CREATE FULLTEXT INDEX/i.test(stmt)) continue;
    await engine.query(stmt);
  }
  if (!opts.readOnly) return engine;
  return {
    ...engine,
    readOnly: true,
    query: (cypher, params) =>
      WRITE_CLAUSE.test(cypher.replace(STRING_LITERAL, "''"))
        ? Promise.reject(new Error('write refused: read-only fixture'))
        : engine.query(cypher, params),
  };
}
