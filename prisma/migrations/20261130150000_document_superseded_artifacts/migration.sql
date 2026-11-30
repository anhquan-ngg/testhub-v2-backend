-- Retain replaced checkpoint identities until explicit, successful object purge.
-- Down: ALTER TABLE "learning_document_versions" DROP COLUMN "superseded_artifact_keys";
ALTER TABLE "learning_document_versions"
ADD COLUMN "superseded_artifact_keys" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
