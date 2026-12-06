-- A route says what it speaks on its entry port: http, https, minecraft, tcp or
-- udp, instead of only whether it is HTTPS. A Minecraft route was stored on 80
-- and took the whole name; it moves to 25565, the game router's own entry port,
-- so the same name can carry a website and other ports beside it. The unique
-- (domain, entry port) becomes a unique (domain, entry port, protocol): TCP and
-- UDP on one number are two routes.

-- DropIndex
DROP INDEX "ProxyRoute_domain_entryPort_key";

-- AlterTable
ALTER TABLE "ProxyRoute" ADD COLUMN     "protocol" TEXT NOT NULL DEFAULT 'http';

UPDATE "ProxyRoute" SET "protocol" = 'https' WHERE "tls" = true;

-- A Minecraft route is a Minecraft Java server's own port (25565), as when it was made.
UPDATE "ProxyRoute" r SET "protocol" = 'minecraft', "entryPort" = 25565
FROM "Deployment" d JOIN "ServerConfig" c ON c."id" = d."serverConfigId"
WHERE d."id" = r."deploymentId" AND c."type" = 'minecraft-java' AND r."containerPort" = 25565;

ALTER TABLE "ProxyRoute" DROP COLUMN "tls";

-- CreateIndex
CREATE UNIQUE INDEX "ProxyRoute_domain_entryPort_protocol_key" ON "ProxyRoute"("domain", "entryPort", "protocol");
