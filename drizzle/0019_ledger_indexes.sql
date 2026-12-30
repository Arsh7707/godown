CREATE INDEX "dispatch_revisions_company_dispatch_rev_idx" ON "dispatch_revisions" USING btree ("company_id","dispatch_id","rev" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "dispatch_revisions_company_date_idx" ON "dispatch_revisions" USING btree ("company_id","dispatch_date");--> statement-breakpoint
CREATE INDEX "order_line_versions_order_line_idx" ON "order_line_versions" USING btree ("order_line_id");--> statement-breakpoint
CREATE INDEX "order_revisions_company_order_rev_idx" ON "order_revisions" USING btree ("company_id","order_id","rev" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "order_revisions_company_date_idx" ON "order_revisions" USING btree ("company_id","order_date");