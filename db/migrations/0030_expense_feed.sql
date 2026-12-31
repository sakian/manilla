CREATE TABLE "expense_feed" (
	"id" text PRIMARY KEY NOT NULL,
	"ledger" text NOT NULL,
	"data" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "expense_feed_updated_idx" ON "expense_feed" USING btree ("updated_at");