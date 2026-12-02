-- Lecturer style options on a batch, and read-only share links for generated question sets.
-- Down: DROP TABLE "question_generation_shares"; ALTER TABLE "question_generation_batches" DROP COLUMN "generation_options";
ALTER TABLE "question_generation_batches" ADD COLUMN "generation_options" JSONB;

CREATE TABLE "question_generation_shares" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "batch_id" UUID NOT NULL,
    "created_by" UUID NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "include_answers" BOOLEAN NOT NULL DEFAULT false,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    CONSTRAINT "question_generation_shares_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "question_generation_shares_token_hash_key" ON "question_generation_shares"("token_hash");
CREATE INDEX "question_generation_shares_batch_id_idx" ON "question_generation_shares"("batch_id");

ALTER TABLE "question_generation_shares" ADD CONSTRAINT "question_generation_shares_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "question_generation_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "question_generation_shares" ADD CONSTRAINT "question_generation_shares_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;