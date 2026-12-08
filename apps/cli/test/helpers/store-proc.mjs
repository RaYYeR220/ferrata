// Test helper, run as its own process so the store handle is really released (one process = one writer).
//   node store-proc.mjs make <dir> <fixture.cypher>   load the fixture and build the store, then exit
//   node store-proc.mjs hold <dir>                    open it writable, print READY, hold until stdin closes
import { readFileSync } from 'node:fs';
import { buildStore } from '@ferrata/core';
import { openNative } from '@ferrata/engine-native';

process.env.RELATE_TELEMETRY = '0';
const [mode, dir, fixture] = process.argv.slice(2);
const engine = openNative(dir);
if (mode === 'make') {
  const stmts = readFileSync(fixture, 'utf8')
    .replace(/\r\n/g, '\n')
    .split(/;[ \t]*(?:\n|$)/)
    .map((c) => c.split('\n').filter((l) => !l.trimStart().startsWith('//')).join('\n').trim())
    .filter(Boolean);
  for (const s of stmts) await engine.query(s);
  await buildStore(engine);
  await engine.close();
  process.exit(0);
}
await engine.query('RETURN 1');
console.log('READY');
process.stdin.resume();
process.stdin.on('end', async () => {
  await engine.close();
  process.exit(0);
});
