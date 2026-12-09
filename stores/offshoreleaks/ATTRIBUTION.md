# Attribution: Offshore Leaks store

This directory is a [Relate](https://github.com/relatedb/relate) directory store holding the
**ICIJ Offshore Leaks Database** (Panama Papers, Paradise Papers, Pandora Papers, Bahamas Leaks and
Offshore Leaks): 1,969,309 nodes and 3,273,524 relationships.

## Source

- Data: International Consortium of Investigative Journalists (ICIJ), Offshore Leaks Database,
  <https://offshoreleaks.icij.org>.
- Copied from the Neo4j Labs public demo server (`https://demo.neo4jlabs.com:7473`, database
  `offshoreleaks`, with the read-only credentials Neo4j Labs publishes), pulled on 2026-12-08 with
  `relate pull` (Relate v1.5.0) using the statements in `scripts/pull.cypher`.
- Ferrata added indexes (fulltext `ferrata_names`, range indexes on `node_id` and `name`), its catalog
  nodes (`FerrataCatalog`, `FLabel`, `FRelType`, `FProp`), the walk-ledger schema, and the ledger itself:
  the walks recorded during the evaluation (`Walk`, `Step` and `Route` nodes, linked to the data nodes they
  passed through and answered with). The ICIJ nodes, relationships and properties are unchanged.

## License

The ICIJ Offshore Leaks Database is licensed under the
[Open Database License (ODbL) v1.0](https://opendatacommons.org/licenses/odbl/1-0/), and its contents
under [Creative Commons Attribution-ShareAlike (CC BY-SA)](https://creativecommons.org/licenses/by-sa/4.0/).
This store is a derived database and is shared under the same terms. Credit: ICIJ Offshore Leaks Database.

The evaluation questions elsewhere in this repository derive from Neo4j's `text2cypher-2025v1` dataset,
licensed under Apache-2.0 (full text: `LICENSES/Apache-2.0.txt`).

## ICIJ disclaimer

There are legitimate uses for offshore companies and trusts. We do not intend to suggest or imply that
any persons, companies or other entities included in the ICIJ Offshore Leaks Database have broken the law
or otherwise acted improperly.
