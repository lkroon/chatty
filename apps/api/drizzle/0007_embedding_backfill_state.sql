CREATE TABLE "embedding_backfill_state" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "embedding_backfill_state_singleton_check" CHECK ("id" = 1),
	CONSTRAINT "embedding_backfill_state_status_check" CHECK ("status" IN ('pending','running','completed','failed'))
);--> statement-breakpoint
INSERT INTO "embedding_backfill_state" ("id", "status") VALUES (1, 'pending');
