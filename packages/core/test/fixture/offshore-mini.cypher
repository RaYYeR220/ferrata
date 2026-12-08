// Ferrata offshore-mini fixture: a ~60 node slice shaped like the ICIJ Offshore Leaks graph.
// Load order: nodes, relationships, then the fulltext index (the last statement).
// Statements end with ';' at end of line.
//
// FACTS other tasks rely on (do not change without updating them):
//  * Intermediary 'MOSSACK FONSECA & CO.' with countries:'Panama' (node_id 3001) has exactly 6
//    intermediary_of edges to Entities:
//      3 x (jurisdiction 'BVI', status 'Shelf company')   node_id 1001, 1002, 1003
//      1 x ('BVI', 'Active')                              node_id 1004
//      1 x ('SAM', 'Active')                              node_id 1005
//      1 x ('PMA', 'Shelf company')                       node_id 1006
//    The namesake 'MOSSACK FONSECA & CO.' with no countries (node_id 3002) has 1 edge (to 1008).
//  * Entity totals across the fixture: BVI 5, SAM 3, PMA 2 (10 entities). The extras hang off a second,
//    differently named Intermediary (node_id 3003, 'ALPHA TRUST SERVICES').
//    No entity is both 'Active' and 'Shelf company'.
//  * Officer "O'BRIEN HOLDINGS" (node_id 2001) is officer_of {link:'shareholder of'} of entity 1001, so the
//    path officer -> entity <- Mossack(Panama) exists. Other officers carry 'director of' / 'shareholder of'.
//  * Canonical walk: Mossack(Panama) -intermediary_of-> Entity WHERE jurisdiction='BVI' AND
//    status='Shelf company' answers count = 3.
//  * Rel types present: officer_of, intermediary_of, registered_address, same_name_as, similar,
//    connected_to, same_as, underlying, same_company_as.
//  * node_id ranges: Entity 1001-1010, Officer 2001-2026, Intermediary 3001-3003, Address 4001-4014,
//    Other 5001-5005. node_id is unique per node.

CREATE (:Entity {node_id: 1001, name: 'GOLDEN HARBOUR LTD.', jurisdiction: 'BVI', jurisdiction_description: 'British Virgin Islands', status: 'Shelf company', incorporation_date: '10-JAN-2006', sourceID: 'Panama Papers'});
CREATE (:Entity {node_id: 1002, name: 'SILVER REEF HOLDINGS INC.', jurisdiction: 'BVI', jurisdiction_description: 'British Virgin Islands', status: 'Shelf company', incorporation_date: '15-MAR-2006', sourceID: 'Panama Papers'});
CREATE (:Entity {node_id: 1003, name: 'BLUE LAGOON INVESTMENTS LIMITED', jurisdiction: 'BVI', jurisdiction_description: 'British Virgin Islands', status: 'Shelf company', incorporation_date: '02-JUL-2007', sourceID: 'Panama Papers'});
CREATE (:Entity {node_id: 1004, name: 'REDWOOD TRADING CORP.', jurisdiction: 'BVI', jurisdiction_description: 'British Virgin Islands', status: 'Active', incorporation_date: '21-NOV-2008', sourceID: 'Panama Papers'});
CREATE (:Entity {node_id: 1005, name: 'SAMOA PACIFIC VENTURES LIMITED', jurisdiction: 'SAM', jurisdiction_description: 'Samoa', status: 'Active', incorporation_date: '05-FEB-2009', sourceID: 'Panama Papers'});
CREATE (:Entity {node_id: 1006, name: 'PANAMA CANAL PARTNERS S.A.', jurisdiction: 'PMA', jurisdiction_description: 'Panama', status: 'Shelf company', incorporation_date: '30-SEP-2005', sourceID: 'Panama Papers'});
CREATE (:Entity {node_id: 1007, name: 'NORTHSTAR CAPITAL LTD.', jurisdiction: 'BVI', jurisdiction_description: 'British Virgin Islands', status: 'Active', incorporation_date: '12-APR-2010', sourceID: 'Panama Papers'});
CREATE (:Entity {node_id: 1008, name: 'ISLAND BREEZE ENTERPRISES LIMITED', jurisdiction: 'SAM', jurisdiction_description: 'Samoa', status: 'Active', incorporation_date: '18-AUG-2011', sourceID: 'Panama Papers'});
CREATE (:Entity {node_id: 1009, name: 'CORAL SEA MANAGEMENT LIMITED', jurisdiction: 'SAM', jurisdiction_description: 'Samoa', status: 'Shelf company', incorporation_date: '09-DEC-2007', sourceID: 'Panama Papers'});
CREATE (:Entity {node_id: 1010, name: 'EL DORADO SERVICES S.A.', jurisdiction: 'PMA', jurisdiction_description: 'Panama', status: 'Active', incorporation_date: '25-JUN-2012', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2001, name: 'O\'BRIEN HOLDINGS', countries: 'Ireland', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2002, name: 'JOHN SMITH', countries: 'United Kingdom', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2003, name: 'MARIA GARCIA', countries: 'Spain', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2004, name: 'LI WEI', countries: 'China', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2005, name: 'AHMED HASSAN', countries: 'Egypt', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2006, name: 'ANNA KOWALSKA', countries: 'Poland', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2007, name: 'SVEN ÅBERG', countries: 'Sweden', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2008, name: 'PIERRE DUBOIS', countries: 'France', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2009, name: 'KLAUS MÜLLER', countries: 'Germany', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2010, name: 'ELENA PETROVA', countries: 'Russia', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2011, name: 'CARLOS RUIZ', countries: 'Panama', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2012, name: 'NIKOS PAPADOPOULOS', countries: 'Greece', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2013, name: 'FATIMA AL-SAYED', countries: 'United Arab Emirates', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2014, name: 'TOMAS NOVAK', countries: 'Czech Republic', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2015, name: 'SATO HIROSHI', countries: 'Japan', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2016, name: 'JOHN SMITH', countries: 'United States', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2017, name: 'ROBERT BROWN', countries: 'Canada', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2018, name: 'IVAN HORVAT', countries: 'Croatia', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2019, name: 'NORTHERN NOMINEES LTD', countries: 'Samoa', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2020, name: 'CHEN MEI', countries: 'Taiwan', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2021, name: 'OLGA IVANOVA', countries: 'Ukraine', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2022, name: 'DAVID COHEN', countries: 'Israel', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2023, name: 'LUCIA FERNANDEZ', countries: 'Argentina', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2024, name: 'PETER JONES', countries: 'Australia', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2025, name: 'MOHAMMED KHAN', countries: 'Pakistan', sourceID: 'Panama Papers'});
CREATE (:Officer {node_id: 2026, name: 'SOFIA ROSSI', countries: 'Italy', sourceID: 'Panama Papers'});
CREATE (:Intermediary {node_id: 3001, name: 'MOSSACK FONSECA & CO.', countries: 'Panama', status: 'ACTIVE', sourceID: 'Panama Papers'});
CREATE (:Intermediary {node_id: 3002, name: 'MOSSACK FONSECA & CO.', status: 'ACTIVE', sourceID: 'Panama Papers'});
CREATE (:Intermediary {node_id: 3003, name: 'ALPHA TRUST SERVICES', countries: 'Samoa', status: 'ACTIVE', sourceID: 'Panama Papers'});
CREATE (:Address {node_id: 4001, address: 'Calle 50, Edificio Plaza 2000, Panama City, Panama', countries: 'Panama', sourceID: 'Panama Papers'});
CREATE (:Address {node_id: 4002, address: 'Road Town, Tortola, British Virgin Islands', countries: 'British Virgin Islands', sourceID: 'Panama Papers'});
CREATE (:Address {node_id: 4003, address: 'Beach Road, Apia, Samoa', countries: 'Samoa', sourceID: 'Panama Papers'});
CREATE (:Address {node_id: 4004, address: '12 Rue du Rhone, 1204 Geneva, Switzerland', countries: 'Switzerland', sourceID: 'Panama Papers'});
CREATE (:Address {node_id: 4005, address: 'Level 5, 88 Queen Street, Hong Kong', countries: 'Hong Kong', sourceID: 'Panama Papers'});
CREATE (:Address {node_id: 4006, address: 'Calle Aquilino de la Guardia, Panama City, Panama', countries: 'Panama', sourceID: 'Panama Papers'});
CREATE (:Address {node_id: 4007, address: 'PO Box 957, Offshore Incorporations Centre, Road Town, Tortola, BVI', countries: 'BVI', sourceID: 'Panama Papers'});
CREATE (:Address {node_id: 4008, address: 'Unit 3, 14 Marina Drive, Nassau, Bahamas', countries: 'Bahamas', sourceID: 'Panama Papers'});
CREATE (:Address {node_id: 4009, address: 'Vaea Street, Saleufi, Apia, Samoa', countries: 'Samoa', sourceID: 'Panama Papers'});
CREATE (:Address {node_id: 4010, address: '1 Raffles Place, Singapore', countries: 'Singapore', sourceID: 'Panama Papers'});
CREATE (:Address {node_id: 4011, address: 'Ul. Marszalkowska 10, Warsaw, Poland', countries: 'Poland', sourceID: 'Panama Papers'});
CREATE (:Address {node_id: 4012, address: 'Strandvagen 7, Stockholm, Sweden', countries: 'Sweden', sourceID: 'Panama Papers'});
CREATE (:Address {node_id: 4013, address: 'Paseo de la Castellana 50, Madrid, Spain', countries: 'Spain', sourceID: 'Panama Papers'});
CREATE (:Address {node_id: 4014, address: 'Zeughausstrasse 30, Zurich, Switzerland', countries: 'Switzerland', sourceID: 'Panama Papers'});
CREATE (:Other {node_id: 5001, name: 'TRUSTEE OF THE HARBOUR TRUST', sourceID: 'Panama Papers'});
CREATE (:Other {node_id: 5002, name: 'BEARER SHARES REGISTRY', sourceID: 'Panama Papers'});
CREATE (:Other {node_id: 5003, name: 'NOMINEE SHAREHOLDER SERVICES', sourceID: 'Panama Papers'});
CREATE (:Other {node_id: 5004, name: 'THE LAGOON FOUNDATION', sourceID: 'Panama Papers'});
CREATE (:Other {node_id: 5005, name: 'ATLAS FIDUCIARY', sourceID: 'Panama Papers'});
MATCH (a:Intermediary {node_id: 3001}), (b:Entity {node_id: 1001}) CREATE (a)-[:intermediary_of {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Intermediary {node_id: 3001}), (b:Entity {node_id: 1002}) CREATE (a)-[:intermediary_of {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Intermediary {node_id: 3001}), (b:Entity {node_id: 1003}) CREATE (a)-[:intermediary_of {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Intermediary {node_id: 3001}), (b:Entity {node_id: 1004}) CREATE (a)-[:intermediary_of {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Intermediary {node_id: 3001}), (b:Entity {node_id: 1005}) CREATE (a)-[:intermediary_of {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Intermediary {node_id: 3001}), (b:Entity {node_id: 1006}) CREATE (a)-[:intermediary_of {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Intermediary {node_id: 3002}), (b:Entity {node_id: 1008}) CREATE (a)-[:intermediary_of {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Intermediary {node_id: 3003}), (b:Entity {node_id: 1007}) CREATE (a)-[:intermediary_of {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Intermediary {node_id: 3003}), (b:Entity {node_id: 1009}) CREATE (a)-[:intermediary_of {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Intermediary {node_id: 3003}), (b:Entity {node_id: 1010}) CREATE (a)-[:intermediary_of {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Officer {node_id: 2001}), (b:Entity {node_id: 1001}) CREATE (a)-[:officer_of {link: 'shareholder of', start_date: '10-JAN-2005', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2002}), (b:Entity {node_id: 1002}) CREATE (a)-[:officer_of {link: 'director of', start_date: '11-JAN-2006', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2003}), (b:Entity {node_id: 1005}) CREATE (a)-[:officer_of {link: 'director of', start_date: '12-JAN-2007', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2004}), (b:Entity {node_id: 1003}) CREATE (a)-[:officer_of {link: 'shareholder of', start_date: '13-JAN-2008', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2005}), (b:Entity {node_id: 1004}) CREATE (a)-[:officer_of {link: 'director of', start_date: '14-JAN-2009', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2006}), (b:Entity {node_id: 1007}) CREATE (a)-[:officer_of {link: 'shareholder of', start_date: '15-JAN-2005', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2007}), (b:Entity {node_id: 1008}) CREATE (a)-[:officer_of {link: 'director of', start_date: '16-JAN-2006', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2008}), (b:Entity {node_id: 1009}) CREATE (a)-[:officer_of {link: 'director of', start_date: '17-JAN-2007', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2009}), (b:Entity {node_id: 1010}) CREATE (a)-[:officer_of {link: 'shareholder of', start_date: '18-JAN-2008', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2010}), (b:Entity {node_id: 1006}) CREATE (a)-[:officer_of {link: 'director of', start_date: '19-JAN-2009', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2011}), (b:Entity {node_id: 1006}) CREATE (a)-[:officer_of {link: 'shareholder of', start_date: '20-JAN-2005', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2012}), (b:Entity {node_id: 1001}) CREATE (a)-[:officer_of {link: 'director of', start_date: '21-JAN-2006', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2013}), (b:Entity {node_id: 1005}) CREATE (a)-[:officer_of {link: 'shareholder of', start_date: '22-JAN-2007', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2014}), (b:Entity {node_id: 1007}) CREATE (a)-[:officer_of {link: 'director of', start_date: '23-JAN-2008', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2015}), (b:Entity {node_id: 1002}) CREATE (a)-[:officer_of {link: 'shareholder of', start_date: '24-JAN-2009', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2016}), (b:Entity {node_id: 1003}) CREATE (a)-[:officer_of {link: 'director of', start_date: '25-JAN-2005', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2017}), (b:Entity {node_id: 1004}) CREATE (a)-[:officer_of {link: 'shareholder of', start_date: '26-JAN-2006', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2018}), (b:Entity {node_id: 1009}) CREATE (a)-[:officer_of {link: 'shareholder of', start_date: '27-JAN-2007', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2019}), (b:Entity {node_id: 1008}) CREATE (a)-[:officer_of {link: 'shareholder of', start_date: '10-JAN-2008', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2020}), (b:Entity {node_id: 1010}) CREATE (a)-[:officer_of {link: 'director of', start_date: '11-JAN-2009', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2021}), (b:Entity {node_id: 1001}) CREATE (a)-[:officer_of {link: 'secretary of', start_date: '12-JAN-2005', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2022}), (b:Entity {node_id: 1003}) CREATE (a)-[:officer_of {link: 'shareholder of', start_date: '13-JAN-2006', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2023}), (b:Entity {node_id: 1005}) CREATE (a)-[:officer_of {link: 'director of', start_date: '14-JAN-2007', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2024}), (b:Entity {node_id: 1002}) CREATE (a)-[:officer_of {link: 'director of', start_date: '15-JAN-2008', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Officer {node_id: 2019}), (b:Other {node_id: 5001}) CREATE (a)-[:officer_of {link: 'shareholder of', start_date: '', end_date: '', sourceID: 'Panama Papers', valid_until: 'The Panama Papers data is current through 2015'}]->(b);
MATCH (a:Entity {node_id: 1001}), (b:Address {node_id: 4002}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Entity {node_id: 1002}), (b:Address {node_id: 4002}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Entity {node_id: 1003}), (b:Address {node_id: 4007}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Entity {node_id: 1004}), (b:Address {node_id: 4007}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Entity {node_id: 1005}), (b:Address {node_id: 4003}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Entity {node_id: 1006}), (b:Address {node_id: 4001}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Entity {node_id: 1007}), (b:Address {node_id: 4002}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Entity {node_id: 1008}), (b:Address {node_id: 4009}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Entity {node_id: 1009}), (b:Address {node_id: 4003}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Entity {node_id: 1010}), (b:Address {node_id: 4006}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Officer {node_id: 2001}), (b:Address {node_id: 4004}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Officer {node_id: 2002}), (b:Address {node_id: 4005}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Officer {node_id: 2003}), (b:Address {node_id: 4013}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Officer {node_id: 2007}), (b:Address {node_id: 4012}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Officer {node_id: 2006}), (b:Address {node_id: 4011}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Officer {node_id: 2009}), (b:Address {node_id: 4014}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Officer {node_id: 2010}), (b:Address {node_id: 4010}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Officer {node_id: 2011}), (b:Address {node_id: 4001}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Officer {node_id: 2004}), (b:Address {node_id: 4005}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Intermediary {node_id: 3001}), (b:Address {node_id: 4001}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Intermediary {node_id: 3003}), (b:Address {node_id: 4003}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Other {node_id: 5001}), (b:Address {node_id: 4008}) CREATE (a)-[:registered_address {sourceID: 'Panama Papers'}]->(b);
MATCH (a:Officer {node_id: 2002}), (b:Officer {node_id: 2016}) CREATE (a)-[:same_name_as]->(b);
MATCH (a:Intermediary {node_id: 3001}), (b:Intermediary {node_id: 3002}) CREATE (a)-[:same_name_as]->(b);
MATCH (a:Entity {node_id: 1001}), (b:Entity {node_id: 1002}) CREATE (a)-[:similar]->(b);
MATCH (a:Entity {node_id: 1003}), (b:Entity {node_id: 1004}) CREATE (a)-[:similar]->(b);
MATCH (a:Officer {node_id: 2004}), (b:Officer {node_id: 2020}) CREATE (a)-[:connected_to]->(b);
MATCH (a:Officer {node_id: 2005}), (b:Other {node_id: 5003}) CREATE (a)-[:connected_to]->(b);
MATCH (a:Officer {node_id: 2010}), (b:Officer {node_id: 2021}) CREATE (a)-[:same_as]->(b);
MATCH (a:Officer {node_id: 2007}), (b:Officer {node_id: 2012}) CREATE (a)-[:same_as]->(b);
MATCH (a:Other {node_id: 5004}), (b:Entity {node_id: 1009}) CREATE (a)-[:underlying]->(b);
MATCH (a:Other {node_id: 5002}), (b:Entity {node_id: 1010}) CREATE (a)-[:underlying]->(b);
MATCH (a:Entity {node_id: 1008}), (b:Entity {node_id: 1005}) CREATE (a)-[:same_company_as]->(b);
CREATE FULLTEXT INDEX ferrata_names FOR (n:Entity|Officer|Intermediary|Other|Address) ON EACH [n.name, n.address];
