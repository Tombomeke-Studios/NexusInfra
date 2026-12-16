-- Container groups: servers on one node that share a network, start in order and are stopped
-- together; a server's run options (command, entrypoint, user, working directory, healthcheck)
-- and its last reported health. Additive: every existing server is ungrouped and runs as before.

-- AlterTable
ALTER TABLE "ServerConfig" ADD COLUMN     "groupId" TEXT,
ADD COLUMN     "runOptions" TEXT NOT NULL DEFAULT '{}',
ADD COLUMN     "serviceName" TEXT,
ADD COLUMN     "startAfter" TEXT NOT NULL DEFAULT '[]';

-- AlterTable
ALTER TABLE "Deployment" ADD COLUMN     "health" TEXT;

-- CreateTable
CREATE TABLE "ServerGroup" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ServerGroup_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ServerConfig_groupId_serviceName_key" ON "ServerConfig"("groupId", "serviceName");

-- AddForeignKey
ALTER TABLE "ServerConfig" ADD CONSTRAINT "ServerConfig_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "ServerGroup"("id") ON DELETE SET NULL ON UPDATE CASCADE;

