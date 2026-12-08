import { jsonSafe, openStore } from './common';

export interface RoutesOptions {
  store?: string;
  top?: number;
  json?: boolean;
}

/** `ferrata routes`: the routes in the ledger, most confirmed wins first. */
export async function routes(o: RoutesOptions): Promise<number> {
  const store = await openStore({ store: o.store, readOnly: true });
  try {
    const top = Math.max(1, Math.floor(o.top ?? 20));
    let rows: Record<string, unknown>[] = [];
    try {
      const r = await store.engine.query(
        'MATCH (r:Route) RETURN r.id AS id, r.template AS template, r.goal AS goal, r.uses AS uses, r.wins AS wins ORDER BY r.wins DESC, r.uses DESC LIMIT $top',
        { top },
      );
      rows = r.rows;
    } catch {
      /* no ledger schema yet: same as no routes */
    }
    if (o.json) {
      console.log(JSON.stringify(rows, jsonSafe, 2));
      return 0;
    }
    if (!rows.length) {
      console.log('no routes yet: record walks with `ferrata mcp --record` or `ferrata ask --record`, then confirm the wins.');
      return 0;
    }
    for (const r of rows) {
      console.log(`${Number(r.wins ?? 0)} wins / ${Number(r.uses ?? 0)} uses  ${String(r.template ?? '')}`);
      console.log(`    e.g. ${String(r.goal ?? '')}`);
    }
    return 0;
  } finally {
    await store.close();
  }
}
