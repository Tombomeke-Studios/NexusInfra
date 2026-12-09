-- nodes.view was split three ways: nodes.view, nodes.stats (resource history,
-- disk by server) and nodes.network (addresses, agent URLs, connections).
-- Every stored role that held nodes.view keeps seeing what it saw, so it gets
-- the two new permissions too. Permissions are stored space-separated.
UPDATE "PlatformRole"
SET "permissions" = TRIM(REPLACE(' ' || "permissions" || ' ', ' nodes.view ', ' nodes.view nodes.stats nodes.network '))
WHERE ' ' || "permissions" || ' ' LIKE '% nodes.view %'
  AND ' ' || "permissions" || ' ' NOT LIKE '% nodes.stats %'
  AND ' ' || "permissions" || ' ' NOT LIKE '% nodes.network %';
