-- Entry ports for the reverse proxy: a route is now a domain on one entry port
-- (80, 443 or any other), HTTP or HTTPS, and one domain may go to different
-- servers on different ports. The unique domain becomes a unique (domain,
-- entry port). Every existing route keeps answering on 80 and 443: it becomes
-- the route on 80, and a copy goes on 443 — except a Minecraft route, which the
-- game router carries on no entry port.

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_ProxyRoute" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deploymentId" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "entryPort" INTEGER NOT NULL DEFAULT 80,
    "tls" BOOLEAN NOT NULL DEFAULT false,
    "containerPort" INTEGER NOT NULL,
    "lanOnly" BOOLEAN NOT NULL DEFAULT true,
    "createdBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProxyRoute_deploymentId_fkey" FOREIGN KEY ("deploymentId") REFERENCES "Deployment" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_ProxyRoute" ("containerPort", "createdAt", "createdBy", "deploymentId", "domain", "id", "lanOnly") SELECT "containerPort", "createdAt", "createdBy", "deploymentId", "domain", "id", "lanOnly" FROM "ProxyRoute";
DROP TABLE "ProxyRoute";
ALTER TABLE "new_ProxyRoute" RENAME TO "ProxyRoute";
CREATE INDEX "ProxyRoute_deploymentId_idx" ON "ProxyRoute"("deploymentId");
CREATE UNIQUE INDEX "ProxyRoute_domain_entryPort_key" ON "ProxyRoute"("domain", "entryPort");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- Existing routes: the copy on 443, HTTPS. A Minecraft route is a Minecraft
-- Java server's own port (25565); it stays one route.
INSERT INTO "ProxyRoute" ("id", "deploymentId", "domain", "entryPort", "tls", "containerPort", "lanOnly", "createdBy", "createdAt")
SELECT r."id" || '-443', r."deploymentId", r."domain", 443, true, r."containerPort", r."lanOnly", r."createdBy", r."createdAt"
FROM "ProxyRoute" r
JOIN "Deployment" d ON d."id" = r."deploymentId"
JOIN "ServerConfig" c ON c."id" = d."serverConfigId"
WHERE NOT (c."type" = 'minecraft-java' AND r."containerPort" = 25565);
