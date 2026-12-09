-- Seconds a server gets to shut down when stopped; null is Docker's default.
ALTER TABLE "ServerConfig" ADD COLUMN "stopTimeoutSec" INTEGER;
