-- A route says what it speaks on its entry port: http, https, minecraft, tcp or
-- udp, instead of only whether it is HTTPS. A Minecraft route was stored on 80
-- and took the whole name; it moves to 25565, the game router's own entry port,
-- so the same name can carry a website and other ports beside it. The unique
-- (domain, entry port) becomes a unique (domain, entry port, protocol): TCP and
-- UDP on one number are two routes.

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_ProxyRoute" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deploymentId" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "entryPort" INTEGER NOT NULL DEFAULT 80,
    "protocol" TEXT NOT NULL DEFAULT 'http',
    "containerPort" INTEGER NOT NULL,
    "lanOnly" BOOLEAN NOT NULL DEFAULT true,
    "createdBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProxyRoute_deploymentId_fkey" FOREIGN KEY ("deploymentId") REFERENCES "Deployment" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
-- A Minecraft route is a Minecraft Java server's own port (25565), as when it was made.
INSERT INTO "new_ProxyRoute" ("id", "deploymentId", "domain", "entryPort", "protocol", "containerPort", "lanOnly", "createdBy", "createdAt")
SELECT r."id", r."deploymentId", r."domain",
    CASE WHEN c."type" = 'minecraft-java' AND r."containerPort" = 25565 THEN 25565 ELSE r."entryPort" END,
    CASE WHEN c."type" = 'minecraft-java' AND r."containerPort" = 25565 THEN 'minecraft' WHEN r."tls" THEN 'https' ELSE 'http' END,
    r."containerPort", r."lanOnly", r."createdBy", r."createdAt"
FROM "ProxyRoute" r
LEFT JOIN "Deployment" d ON d."id" = r."deploymentId"
LEFT JOIN "ServerConfig" c ON c."id" = d."serverConfigId";
DROP TABLE "ProxyRoute";
ALTER TABLE "new_ProxyRoute" RENAME TO "ProxyRoute";
CREATE INDEX "ProxyRoute_deploymentId_idx" ON "ProxyRoute"("deploymentId");
CREATE UNIQUE INDEX "ProxyRoute_domain_entryPort_protocol_key" ON "ProxyRoute"("domain", "entryPort", "protocol");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
