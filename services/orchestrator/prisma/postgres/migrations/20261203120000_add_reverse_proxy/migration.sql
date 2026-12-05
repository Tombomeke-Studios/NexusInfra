-- The built-in reverse proxy: a node's role in it (off, entry, internal), the
-- LAN address the other nodes' proxies reach it on, what counts as the LAN for
-- LAN-only routes, and the routes themselves (a domain to a server's port).
-- AlterTable
ALTER TABLE "Node" ADD COLUMN     "proxyRole" TEXT NOT NULL DEFAULT 'off',
ADD COLUMN     "proxyAddress" TEXT,
ADD COLUMN     "proxyLanRanges" TEXT;

-- CreateTable
CREATE TABLE "ProxyRoute" (
    "id" TEXT NOT NULL,
    "deploymentId" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "containerPort" INTEGER NOT NULL,
    "lanOnly" BOOLEAN NOT NULL DEFAULT true,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProxyRoute_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProxyRoute_domain_key" ON "ProxyRoute"("domain");

-- CreateIndex
CREATE INDEX "ProxyRoute_deploymentId_idx" ON "ProxyRoute"("deploymentId");

-- AddForeignKey
ALTER TABLE "ProxyRoute" ADD CONSTRAINT "ProxyRoute_deploymentId_fkey" FOREIGN KEY ("deploymentId") REFERENCES "Deployment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
