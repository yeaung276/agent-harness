CREATE TABLE "uhp_responses" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	"previous_response_id" text,
	"status" text NOT NULL,
	"model" text NOT NULL,
	"input" jsonb NOT NULL,
	"instructions" text,
	"output" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" jsonb,
	"incomplete_details" jsonb,
	"usage" jsonb,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"runner_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "uhp_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"harness_id" text NOT NULL,
	"runner_id" uuid,
	"native_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "uhp_responses" ADD CONSTRAINT "uhp_responses_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uhp_responses" ADD CONSTRAINT "uhp_responses_session_id_uhp_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "uhp_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uhp_responses" ADD CONSTRAINT "uhp_responses_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "runners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uhp_sessions" ADD CONSTRAINT "uhp_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uhp_sessions" ADD CONSTRAINT "uhp_sessions_harness_id_uhp_harnesses_id_fk" FOREIGN KEY ("harness_id") REFERENCES "uhp_harnesses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uhp_sessions" ADD CONSTRAINT "uhp_sessions_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "runners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "uhp_responses_session_created_idx" ON "uhp_responses" USING btree ("session_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uhp_responses_running_session_idx" ON "uhp_responses" USING btree ("session_id") WHERE "uhp_responses"."status" = 'in_progress';