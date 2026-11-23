-- AlterTable (non-destructive backfill of 24h TTL for any existing IdempotencyRecord rows)
ALTER TABLE "IdempotencyRecord"
ADD COLUMN "expiresAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP + INTERVAL '24 hours');

ALTER TABLE "IdempotencyRecord"
ALTER COLUMN "expiresAt" DROP DEFAULT;

-- CreateIndex
CREATE INDEX "IdempotencyRecord_expiresAt_idx" ON "IdempotencyRecord"("expiresAt");
