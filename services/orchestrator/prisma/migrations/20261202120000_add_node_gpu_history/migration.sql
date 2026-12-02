-- GPU history: each node's GPUs summed up per minute (nodeGpus.ts). Nullable:
-- a node without a GPU, and every row from before this, has none.
-- AlterTable
ALTER TABLE "NodeSample" ADD COLUMN "gpuMemTotalMb" REAL;
ALTER TABLE "NodeSample" ADD COLUMN "gpuMemUsedMb" REAL;
ALTER TABLE "NodeSample" ADD COLUMN "gpuPercent" REAL;
