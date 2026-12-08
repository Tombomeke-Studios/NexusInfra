-- Group extras: variables shared by a group's members, backups of a whole group (one server
-- backup per member, linked to it) and schedules for a whole group. Additive: existing groups
-- get no variables, backups or schedules, and every server backup stays its own.

-- CreateTable
CREATE TABLE "GroupBackup" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "groupId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "createdBy" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GroupBackup_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "ServerGroup" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "GroupSchedule" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "groupId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "cron" TEXT NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'UTC',
    "action" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "lastRunAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GroupSchedule_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "ServerGroup" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_ServerBackup" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deploymentId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'ready',
    "offsite" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "groupBackupId" TEXT,
    CONSTRAINT "ServerBackup_deploymentId_fkey" FOREIGN KEY ("deploymentId") REFERENCES "Deployment" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ServerBackup_groupBackupId_fkey" FOREIGN KEY ("groupBackupId") REFERENCES "GroupBackup" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_ServerBackup" ("createdAt", "deploymentId", "id", "name", "offsite", "path", "ref", "sizeBytes", "status") SELECT "createdAt", "deploymentId", "id", "name", "offsite", "path", "ref", "sizeBytes", "status" FROM "ServerBackup";
DROP TABLE "ServerBackup";
ALTER TABLE "new_ServerBackup" RENAME TO "ServerBackup";
CREATE TABLE "new_ServerGroup" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "env" TEXT NOT NULL DEFAULT '{}',
    "secretEnvKeys" TEXT NOT NULL DEFAULT '[]'
);
INSERT INTO "new_ServerGroup" ("createdAt", "id", "name", "nodeId", "userId") SELECT "createdAt", "id", "name", "nodeId", "userId" FROM "ServerGroup";
DROP TABLE "ServerGroup";
ALTER TABLE "new_ServerGroup" RENAME TO "ServerGroup";
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "GroupBackup_groupId_idx" ON "GroupBackup"("groupId");

-- CreateIndex
CREATE INDEX "GroupSchedule_groupId_idx" ON "GroupSchedule"("groupId");

