ALTER TABLE "ingestion_events" ADD COLUMN "trace_id" text;--> statement-breakpoint
CREATE INDEX "ingestion_events_trace_id_idx" ON "ingestion_events" USING btree ("trace_id");