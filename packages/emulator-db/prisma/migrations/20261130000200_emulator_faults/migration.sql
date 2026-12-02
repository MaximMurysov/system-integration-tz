ALTER TABLE "external_operations" ADD COLUMN "scenario" TEXT NOT NULL DEFAULT 'NORMAL', ADD COLUMN "scenario_params" JSONB;
CREATE TABLE "fault_scenarios" (
  "id" UUID PRIMARY KEY,
  "mode" TEXT NOT NULL,
  "remaining" INTEGER NOT NULL CHECK ("remaining" >= 0),
  "params" JSONB NOT NULL DEFAULT '{}',
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
