ALTER TABLE "learning_documents"
  ADD COLUMN "purge_started_at" TIMESTAMP(3),
  ADD COLUMN "purge_pending_keys" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- Rollback (only after completing in-progress purges and stopping old writers):
-- ALTER TABLE "learning_documents" DROP COLUMN "purge_pending_keys", DROP COLUMN "purge_started_at";
