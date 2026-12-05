-- Seconds a server gets to shut down when stopped; null is Docker's default.
-- AlterTable
ALTER TABLE "ServerConfig" ADD COLUMN     "stopTimeoutSec" INTEGER;
