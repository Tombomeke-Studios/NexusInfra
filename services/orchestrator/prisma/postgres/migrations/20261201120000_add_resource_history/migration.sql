-- Resource history: per-minute node and server samples, kept for seven days
-- (resourceHistory.ts). No foreign keys: deleting a node or server deletes its rows.
-- CreateTable
CREATE TABLE "NodeSample" (
    "nodeId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "cpuPercent" DOUBLE PRECISION NOT NULL,
    "cpuCores" INTEGER,
    "ramUsedMb" DOUBLE PRECISION NOT NULL,
    "ramTotalMb" DOUBLE PRECISION,
    "diskUsedGb" DOUBLE PRECISION,
    "diskTotalGb" DOUBLE PRECISION,

    CONSTRAINT "NodeSample_pkey" PRIMARY KEY ("nodeId","at")
);

-- CreateTable
CREATE TABLE "ServerSample" (
    "deploymentId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "cpuPercent" DOUBLE PRECISION NOT NULL,
    "cpuCores" DOUBLE PRECISION NOT NULL,
    "memUsedMb" DOUBLE PRECISION NOT NULL,
    "memLimitMb" DOUBLE PRECISION NOT NULL,
    "rxKb" DOUBLE PRECISION NOT NULL,
    "txKb" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "ServerSample_pkey" PRIMARY KEY ("deploymentId","at")
);

-- CreateIndex
CREATE INDEX "NodeSample_at_idx" ON "NodeSample"("at");

-- CreateIndex
CREATE INDEX "ServerSample_at_idx" ON "ServerSample"("at");

