ALTER TABLE "uhp_responses" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
ALTER TABLE "uhp_responses" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "uhp_responses_user_idempotency_key_idx" ON "uhp_responses" USING btree ("user_id","idempotency_key");