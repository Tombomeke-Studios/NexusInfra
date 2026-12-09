-- AlterTable: the registry login a server's image is pulled with, if any.
ALTER TABLE "ServerConfig" ADD COLUMN "registryCredentialId" TEXT;
