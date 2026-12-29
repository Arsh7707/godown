CREATE TYPE "public"."whatsapp_draft_kind" AS ENUM('order', 'dispatch', 'unclear');--> statement-breakpoint
CREATE TYPE "public"."whatsapp_draft_state" AS ENUM('pending', 'approved', 'edited', 'rejected', 'expired');--> statement-breakpoint
CREATE TYPE "public"."whatsapp_event_state" AS ENUM('pending', 'processing', 'done', 'failed', 'unrouted', 'needs_manual');--> statement-breakpoint
CREATE TYPE "public"."whatsapp_event_type" AS ENUM('message', 'status', 'group_lifecycle', 'group_participants', 'group_settings', 'group_status');--> statement-breakpoint
CREATE TYPE "public"."whatsapp_group_status" AS ENUM('active', 'suspended', 'deleted');--> statement-breakpoint
CREATE TYPE "public"."whatsapp_outbound_state" AS ENUM('queued', 'sent', 'delivered', 'read', 'failed', 'merged');--> statement-breakpoint
CREATE TABLE "whatsapp_drafts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"wa_message_id" text NOT NULL,
	"entry_index" integer DEFAULT 0 NOT NULL,
	"kind" "whatsapp_draft_kind" NOT NULL,
	"input_method" "input_method" NOT NULL,
	"sender_user_id" uuid,
	"sender_phone" text,
	"state" "whatsapp_draft_state" DEFAULT 'pending' NOT NULL,
	"flag" text,
	"result" jsonb NOT NULL,
	"confidence" jsonb NOT NULL,
	"source_text" text,
	"image_attachment_id" uuid,
	"audio_attachment_id" uuid,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decided_via" text,
	"reason" text,
	"entity_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "whatsapp_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"webhook_id" uuid NOT NULL,
	"dedupe_key" text NOT NULL,
	"type" "whatsapp_event_type" NOT NULL,
	"wa_group_id" text,
	"company_id" uuid,
	"wa_message_id" text,
	"sender_phone" text,
	"sender_wa_user_id" text,
	"payload" jsonb NOT NULL,
	"state" "whatsapp_event_state" DEFAULT 'pending' NOT NULL,
	"outcome" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "whatsapp_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"wa_group_id" text,
	"request_id" text,
	"subject" text,
	"invite_link" text,
	"language" "language" DEFAULT 'hi' NOT NULL,
	"status" "whatsapp_group_status" DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "whatsapp_outbound" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"cause_key" text NOT NULL,
	"text" text NOT NULL,
	"reply_to" text,
	"state" "whatsapp_outbound_state" DEFAULT 'queued' NOT NULL,
	"wa_message_id" text,
	"meta" jsonb,
	"error" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "whatsapp_webhooks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"body" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "whatsapp_drafts" ADD CONSTRAINT "whatsapp_drafts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_drafts" ADD CONSTRAINT "whatsapp_drafts_group_id_whatsapp_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."whatsapp_groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_drafts" ADD CONSTRAINT "whatsapp_drafts_event_id_whatsapp_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."whatsapp_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_drafts" ADD CONSTRAINT "whatsapp_drafts_sender_user_id_users_id_fk" FOREIGN KEY ("sender_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_drafts" ADD CONSTRAINT "whatsapp_drafts_image_attachment_id_attachments_id_fk" FOREIGN KEY ("image_attachment_id") REFERENCES "public"."attachments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_drafts" ADD CONSTRAINT "whatsapp_drafts_audio_attachment_id_attachments_id_fk" FOREIGN KEY ("audio_attachment_id") REFERENCES "public"."attachments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_drafts" ADD CONSTRAINT "whatsapp_drafts_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_events" ADD CONSTRAINT "whatsapp_events_webhook_id_whatsapp_webhooks_id_fk" FOREIGN KEY ("webhook_id") REFERENCES "public"."whatsapp_webhooks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_events" ADD CONSTRAINT "whatsapp_events_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_groups" ADD CONSTRAINT "whatsapp_groups_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_outbound" ADD CONSTRAINT "whatsapp_outbound_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_outbound" ADD CONSTRAINT "whatsapp_outbound_group_id_whatsapp_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."whatsapp_groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_drafts_event_entry_uq" ON "whatsapp_drafts" USING btree ("event_id","entry_index");--> statement-breakpoint
CREATE INDEX "whatsapp_drafts_company_state_idx" ON "whatsapp_drafts" USING btree ("company_id","state","created_at");--> statement-breakpoint
CREATE INDEX "whatsapp_drafts_message_idx" ON "whatsapp_drafts" USING btree ("wa_message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_events_dedupe_uq" ON "whatsapp_events" USING btree ("dedupe_key");--> statement-breakpoint
CREATE INDEX "whatsapp_events_state_idx" ON "whatsapp_events" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "whatsapp_events_company_idx" ON "whatsapp_events" USING btree ("company_id","created_at");--> statement-breakpoint
CREATE INDEX "whatsapp_events_message_idx" ON "whatsapp_events" USING btree ("wa_message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_groups_wa_group_uq" ON "whatsapp_groups" USING btree ("wa_group_id");--> statement-breakpoint
CREATE INDEX "whatsapp_groups_company_idx" ON "whatsapp_groups" USING btree ("company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_outbound_cause_uq" ON "whatsapp_outbound" USING btree ("cause_key");--> statement-breakpoint
CREATE INDEX "whatsapp_outbound_group_state_idx" ON "whatsapp_outbound" USING btree ("group_id","state");--> statement-breakpoint
CREATE INDEX "whatsapp_outbound_message_idx" ON "whatsapp_outbound" USING btree ("wa_message_id");--> statement-breakpoint
-- Webhook bodies are kept exactly as received: no UPDATE, DELETE or TRUNCATE.
CREATE TRIGGER "whatsapp_webhooks_append_only" BEFORE UPDATE OR DELETE ON "whatsapp_webhooks" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();--> statement-breakpoint
CREATE TRIGGER "whatsapp_webhooks_no_truncate" BEFORE TRUNCATE ON "whatsapp_webhooks" FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();
