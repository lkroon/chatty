ALTER TABLE "messages" ADD COLUMN "image_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_image_count_check" CHECK ("messages"."image_count" between 0 and 3);
