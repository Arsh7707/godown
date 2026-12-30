CREATE INDEX "bill_revisions_company_number_idx" ON "bill_revisions" USING btree ("company_id","number");--> statement-breakpoint
-- Bills are append-only, like the order/dispatch ledger (0001): a change is a new revision.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['bills','bill_revisions','bill_lines']
  LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation()',
                   t || '_append_only', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation()',
                   t || '_no_truncate', t);
  END LOOP;
END $$;
--> statement-breakpoint
-- A counter counts up with UPDATE, but losing its row would reuse bill numbers.
CREATE TRIGGER bill_counters_no_delete BEFORE DELETE ON bill_counters FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint
CREATE TRIGGER bill_counters_no_truncate BEFORE TRUNCATE ON bill_counters FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint
-- A bill number belongs to one bill in a firm. A plain unique index can't say
-- that, because every revision of a bill repeats its number.
CREATE OR REPLACE FUNCTION reject_reused_bill_number() RETURNS trigger AS $$
BEGIN
  -- The same lock the app takes to write a bill (lockCompany), so two inserts can't both pass the check.
  PERFORM pg_advisory_xact_lock(hashtext(NEW.company_id::text));
  IF EXISTS (SELECT 1 FROM bill_revisions WHERE company_id = NEW.company_id AND number = NEW.number AND bill_id <> NEW.bill_id) THEN
    RAISE EXCEPTION 'bill number % is already used by another bill', NEW.number
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'bill_revisions_company_number_one_bill';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER bill_revisions_number_one_bill BEFORE INSERT ON bill_revisions FOR EACH ROW EXECUTE FUNCTION reject_reused_bill_number();
