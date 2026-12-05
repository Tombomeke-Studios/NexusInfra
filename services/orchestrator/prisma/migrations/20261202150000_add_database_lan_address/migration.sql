-- Managed databases (#490): where an exposed database listens on the node's LAN.
-- Nullable: a database reachable from its own server only has none, and so does
-- every row from before this.
-- AlterTable
ALTER TABLE "ServerDatabase" ADD COLUMN "lanHost" TEXT;
ALTER TABLE "ServerDatabase" ADD COLUMN "lanPort" INTEGER;
