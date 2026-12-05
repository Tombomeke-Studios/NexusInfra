-- Which environment variables the panel masks, by name.
ALTER TABLE "ServerConfig" ADD COLUMN "secretEnvKeys" TEXT NOT NULL DEFAULT '[]';
