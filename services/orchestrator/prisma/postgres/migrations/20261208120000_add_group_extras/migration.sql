-- Group extras: variables shared by a group's members, backups of a whole group (one server
-- backup per member, linked to it) and schedules for a whole group. Additive: existing groups
-- get no variables, backups or schedules, and every server backup stays its own.

-- AlterTable
ALTER TABLE "ServerGroup" ADD COLUMN     "env" TEXT NOT NULL DEFAULT '{}',
ADD COLUMN     "secretEnvKeys" TEXT NOT NULL DEFAULT '[]';

-- AlterTable
ALTER TABLE "ServerBackup" ADD COLUMN     "groupBackupId" TEXT;

-- CreateTable
CREATE TABLE "GroupBackup" (
    "id" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "createdBy" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GroupBackup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GroupSchedule" (
    "id" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "cron" TEXT NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'UTC',
    "action" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "lastRunAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GroupSchedule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "GroupBackup_groupId_idx" ON "GroupBackup"("groupId");

-- CreateIndex
CREATE INDEX "GroupSchedule_groupId_idx" ON "GroupSchedule"("groupId");

-- AddForeignKey
ALTER TABLE "GroupBackup" ADD CONSTRAINT "GroupBackup_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "ServerGroup"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupSchedule" ADD CONSTRAINT "GroupSchedule_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "ServerGroup"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServerBackup" ADD CONSTRAINT "ServerBackup_groupBackupId_fkey" FOREIGN KEY ("groupBackupId") REFERENCES "GroupBackup"("id") ON DELETE SET NULL ON UPDATE CASCADE;

