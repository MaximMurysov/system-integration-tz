ALTER TABLE "execution_records" DROP CONSTRAINT "execution_records_operation_id_fkey";
ALTER TABLE "execution_records" ADD CONSTRAINT "execution_records_operation_id_fkey" FOREIGN KEY ("operation_id") REFERENCES "external_operations"("operation_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "external_events" DROP CONSTRAINT "external_events_operation_id_fkey";
ALTER TABLE "external_events" ADD CONSTRAINT "external_events_operation_id_fkey" FOREIGN KEY ("operation_id") REFERENCES "external_operations"("operation_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "event_deliveries" DROP CONSTRAINT "event_deliveries_event_id_fkey";
ALTER TABLE "event_deliveries" ADD CONSTRAINT "event_deliveries_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "external_events"("event_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "event_delivery_attempts" DROP CONSTRAINT "event_delivery_attempts_delivery_id_fkey";
ALTER TABLE "event_delivery_attempts" ADD CONSTRAINT "event_delivery_attempts_delivery_id_fkey" FOREIGN KEY ("delivery_id") REFERENCES "event_deliveries"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
