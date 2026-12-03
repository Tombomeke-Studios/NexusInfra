-- The built-in reverse proxy: a node setting to run it, what counts as the LAN
-- for LAN-only routes, and the routes themselves (a domain to a server's port).
-- AlterTable
ALTER TABLE "Node" ADD COLUMN "proxyEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Node" ADD COLUMN "proxyLanRanges" TEXT;

-- CreateTable
CREATE TABLE "ProxyRoute" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deploymentId" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "containerPort" INTEGER NOT NULL,
    "lanOnly" BOOLEAN NOT NULL DEFAULT true,
    "createdBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProxyRoute_deploymentId_fkey" FOREIGN KEY ("deploymentId") REFERENCES "Deployment" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "ProxyRoute_domain_key" ON "ProxyRoute"("domain");

-- CreateIndex
CREATE INDEX "ProxyRoute_deploymentId_idx" ON "ProxyRoute"("deploymentId");
