-- Container groups: servers on one node that share a network, start in order and are stopped
-- together; a server's run options (command, entrypoint, user, working directory, healthcheck)
-- and its last reported health. Additive: every existing server is ungrouped and runs as before.

-- AlterTable
ALTER TABLE "Deployment" ADD COLUMN "health" TEXT;

-- CreateTable
CREATE TABLE "ServerGroup" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_ServerConfig" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "teamId" TEXT,
    "name" TEXT NOT NULL,
    "dockerImage" TEXT NOT NULL,
    "ports" TEXT NOT NULL DEFAULT '{}',
    "environmentVars" TEXT NOT NULL DEFAULT '{}',
    "resourceLimits" TEXT NOT NULL DEFAULT '{}',
    "autoRestart" BOOLEAN NOT NULL DEFAULT false,
    "dataPath" TEXT,
    "persistPaths" TEXT NOT NULL DEFAULT '[]',
    "secretEnvKeys" TEXT NOT NULL DEFAULT '[]',
    "stopTimeoutSec" INTEGER,
    "backupRetention" TEXT NOT NULL DEFAULT '{}',
    "type" TEXT NOT NULL DEFAULT 'generic',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "registryCredentialId" TEXT,
    "runOptions" TEXT NOT NULL DEFAULT '{}',
    "groupId" TEXT,
    "serviceName" TEXT,
    "startAfter" TEXT NOT NULL DEFAULT '[]',
    CONSTRAINT "ServerConfig_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ServerConfig_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "ServerGroup" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_ServerConfig" ("autoRestart", "backupRetention", "createdAt", "dataPath", "dockerImage", "environmentVars", "id", "name", "persistPaths", "ports", "registryCredentialId", "resourceLimits", "secretEnvKeys", "stopTimeoutSec", "teamId", "type", "userId") SELECT "autoRestart", "backupRetention", "createdAt", "dataPath", "dockerImage", "environmentVars", "id", "name", "persistPaths", "ports", "registryCredentialId", "resourceLimits", "secretEnvKeys", "stopTimeoutSec", "teamId", "type", "userId" FROM "ServerConfig";
DROP TABLE "ServerConfig";
ALTER TABLE "new_ServerConfig" RENAME TO "ServerConfig";
CREATE UNIQUE INDEX "ServerConfig_groupId_serviceName_key" ON "ServerConfig"("groupId", "serviceName");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

