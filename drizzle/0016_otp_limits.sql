CREATE TABLE "otp_limits" (
	"key" text PRIMARY KEY NOT NULL,
	"hits" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "otp_limits" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "otp_limits_expiry_idx" ON "otp_limits" USING btree ("expires_at");
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE POLICY no_data_api ON public.otp_limits AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
    REVOKE ALL ON TABLE public.otp_limits FROM anon, authenticated;
  END IF;
END $$;
