# Attribution: Offshore Leaks slice

This directory store holds a slice of the **ICIJ Offshore Leaks Database**: 111,255 nodes and
94,780 relationships, cut by `ferrata seed` from `stores/offshoreleaks/`
(1,969,309 nodes, 3,273,524 relationships).
It is story-centred: every Intermediary and Other, the walk ledger, Mossack Fonseca (Panama) with its companies
and their officers, the Wintris path, then the intermediaries with the most companies, while a 120,000-node slice
holds them. The rule is in `slice` of the seed's manifest.json; it also names the companies' registered addresses,
but the cut holds no Address nodes.

- Data: International Consortium of Investigative Journalists (ICIJ), Offshore Leaks Database,
  <https://offshoreleaks.icij.org>, as pulled from the Neo4j Labs public demo server (see
  `stores/offshoreleaks/ATTRIBUTION.md`).
- License: [Open Database License (ODbL) v1.0](https://opendatacommons.org/licenses/odbl/1-0/) for the database,
  [CC BY-SA](https://creativecommons.org/licenses/by-sa/4.0/) for its contents. This slice is a derived database
  shared under the same terms. Credit: ICIJ Offshore Leaks Database.

There are legitimate uses for offshore companies and trusts. We do not intend to suggest or imply that any
persons, companies or other entities included in the ICIJ Offshore Leaks Database have broken the law or
otherwise acted improperly.
