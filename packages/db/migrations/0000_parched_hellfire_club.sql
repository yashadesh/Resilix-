CREATE TYPE "public"."ingestion_status" AS ENUM('QUEUED', 'VALIDATING', 'PROCESSING', 'HEALING', 'SUCCEEDED', 'DLQ_EXHAUSTED', 'QUARANTINED');--> statement-breakpoint
CREATE TABLE "dead_letter_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_id" uuid NOT NULL,
	"failure_category" text NOT NULL,
	"diagnostic_report" jsonb NOT NULL,
	"replayed_at" timestamp with time zone,
	"resolved_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "event_audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_id" uuid NOT NULL,
	"from_state" text,
	"to_state" text NOT NULL,
	"worker_id" text NOT NULL,
	"latency_ms" integer DEFAULT 0 NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ingestion_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"idempotency_key" text NOT NULL,
	"source_system" text NOT NULL,
	"event_type" text NOT NULL,
	"payload_hash" text NOT NULL,
	"sanitized_payload" jsonb NOT NULL,
	"raw_payload_encrypted" text NOT NULL,
	"status" "ingestion_status" DEFAULT 'QUEUED' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"last_error_code" text,
	"last_error_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" serial PRIMARY KEY NOT NULL,
	"uid" text NOT NULL,
	"email" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_uid_unique" UNIQUE("uid")
);
--> statement-breakpoint
ALTER TABLE "dead_letter_events" ADD CONSTRAINT "dead_letter_events_event_id_ingestion_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."ingestion_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_audit_logs" ADD CONSTRAINT "event_audit_logs_event_id_ingestion_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."ingestion_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dead_letter_events_event_id_idx" ON "dead_letter_events" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "dead_letter_events_failure_category_idx" ON "dead_letter_events" USING btree ("failure_category");--> statement-breakpoint
CREATE INDEX "event_audit_logs_event_id_created_at_idx" ON "event_audit_logs" USING btree ("event_id","created_at");--> statement-breakpoint
CREATE INDEX "event_audit_logs_to_state_idx" ON "event_audit_logs" USING btree ("to_state");--> statement-breakpoint
CREATE UNIQUE INDEX "ingestion_events_idempotency_key_uidx" ON "ingestion_events" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "ingestion_events_status_created_at_idx" ON "ingestion_events" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "ingestion_events_source_system_idx" ON "ingestion_events" USING btree ("source_system");--> statement-breakpoint
CREATE INDEX "ingestion_events_payload_hash_idx" ON "ingestion_events" USING btree ("payload_hash");