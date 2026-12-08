# Attribution: Offshore Leaks slice

This directory store holds a slice of the **ICIJ Offshore Leaks Database**: 118,767 nodes and
89,697 relationships, cut by `ferrata seed` from `stores/offshoreleaks/`
(1,969,309 nodes, 3,273,524 relationships).
The slice holds every Intermediary and Other, the walk ledger and the nodes recorded walks reference, and the
1-hop neighbourhoods of the canonical walk's anchor and of the 6 intermediaries with the most
`intermediary_of` edges (as many as a 120,000-node slice holds).

- Data: International Consortium of Investigative Journalists (ICIJ), Offshore Leaks Database,
  <https://offshoreleaks.icij.org>, as pulled from the Neo4j Labs public demo server (see
  `stores/offshoreleaks/ATTRIBUTION.md`).
- License: [Open Database License (ODbL) v1.0](https://opendatacommons.org/licenses/odbl/1-0/) for the database,
  [CC BY-SA](https://creativecommons.org/licenses/by-sa/4.0/) for its contents. This slice is a derived database
  shared under the same terms. Credit: ICIJ Offshore Leaks Database.

There are legitimate uses for offshore companies and trusts. We do not intend to suggest or imply that any
persons, companies or other entities included in the ICIJ Offshore Leaks Database have broken the law or
otherwise acted improperly.
