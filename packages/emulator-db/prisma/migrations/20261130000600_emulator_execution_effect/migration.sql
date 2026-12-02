ALTER TABLE "execution_records" ADD COLUMN "effect" JSONB;
UPDATE "execution_records" r SET "effect"=jsonb_build_object('title', o."title", 'description', o."description") FROM "external_operations" o WHERE o."operation_id"=r."operation_id";
ALTER TABLE "execution_records" ALTER COLUMN "effect" SET NOT NULL;
