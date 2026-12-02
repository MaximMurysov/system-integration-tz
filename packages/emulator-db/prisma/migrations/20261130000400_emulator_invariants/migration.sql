ALTER TABLE "external_operations" ADD COLUMN "execute_after" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "external_operations" ADD CONSTRAINT "external_operations_status_check" CHECK ("status" IN ('ACCEPTED','PROCESSING','SUCCEEDED','REJECTED'));
ALTER TABLE "external_operations" ADD CONSTRAINT "external_operations_scenario_check" CHECK ("scenario" IN ('NORMAL','UNAVAILABLE','DROP_RESPONSE','DUPLICATE_EVENT','DELAYED_EVENT','OUT_OF_ORDER','REJECT_OPERATION'));
ALTER TABLE "fault_scenarios" ADD CONSTRAINT "fault_scenarios_mode_check" CHECK ("mode" IN ('NORMAL','UNAVAILABLE','DROP_RESPONSE','DUPLICATE_EVENT','DELAYED_EVENT','OUT_OF_ORDER','REJECT_OPERATION'));
ALTER TABLE "external_events" ADD CONSTRAINT "external_events_version_status_check" CHECK (("version"=1 AND "status"='ACCEPTED') OR ("version"=2 AND "status" IN ('SUCCEEDED','REJECTED')));
ALTER TABLE "event_deliveries" ADD CONSTRAINT "event_deliveries_status_check" CHECK ("status" IN ('PENDING','SENDING','RETRY_WAIT','DELIVERED','FAILED'));
ALTER TABLE "event_deliveries" ADD CONSTRAINT "event_deliveries_attempts_check" CHECK ("attempts" BETWEEN 0 AND 8);
CREATE INDEX "external_operations_status_execute_after_created_at_idx" ON "external_operations"("status", "execute_after", "created_at");
