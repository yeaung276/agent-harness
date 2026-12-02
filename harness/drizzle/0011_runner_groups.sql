ALTER TABLE "runners" DROP CONSTRAINT "runners_name_unique";--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "group" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "runners" ALTER COLUMN "group" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_group_name_unique" UNIQUE("group","name");
