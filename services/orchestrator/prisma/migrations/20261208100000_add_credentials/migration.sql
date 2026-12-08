-- CreateTable: a login the panel holds for something outside it (a private
-- registry today). The secret is sealed with SECRETS_KEY, never stored plain.
CREATE TABLE "Credential" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "label" TEXT NOT NULL,
    "kinds" TEXT NOT NULL DEFAULT 'registry',
    "host" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "secret" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "updatedBy" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastTestedAt" DATETIME,
    "lastTestResult" TEXT,
    "lastTestMessage" TEXT,
    "lastUsedAt" DATETIME
);

-- CreateIndex
CREATE INDEX "Credential_host_idx" ON "Credential"("host");
