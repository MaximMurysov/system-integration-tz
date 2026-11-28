-- CreateEnum
CREATE TYPE "ExecutionStatus" AS ENUM ('NOT_CONFIRMED');

-- CreateEnum
CREATE TYPE "DeliveryStatus" AS ENUM ('PENDING');

-- CreateEnum
CREATE TYPE "TaskEventType" AS ENUM ('TASK_CREATED');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING');

-- CreateTable
CREATE TABLE "tasks" (
    "id" UUID NOT NULL,
    "operation_id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "idempotency_key" UUID NOT NULL,
    "payload_hash" CHAR(64) NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "description" VARCHAR(2000) NOT NULL,
    "execution_status" "ExecutionStatus" NOT NULL DEFAULT 'NOT_CONFIRMED',
    "delivery_status" "DeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "task_history" (
    "id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "event_type" "TaskEventType" NOT NULL,
    "author_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "task_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox" (
    "id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tasks_operation_id_key" ON "tasks"("operation_id");

-- CreateIndex
CREATE INDEX "tasks_owner_id_created_at_id_idx" ON "tasks"("owner_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "tasks_created_at_id_idx" ON "tasks"("created_at" DESC, "id" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "tasks_owner_id_idempotency_key_key" ON "tasks"("owner_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "task_history_task_id_created_at_id_idx" ON "task_history"("task_id", "created_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "task_history_task_id_event_type_key" ON "task_history"("task_id", "event_type");

-- CreateIndex
CREATE UNIQUE INDEX "outbox_task_id_key" ON "outbox"("task_id");

-- CreateIndex
CREATE INDEX "outbox_status_created_at_id_idx" ON "outbox"("status", "created_at", "id");

-- AddForeignKey
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_history" ADD CONSTRAINT "task_history_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_history" ADD CONSTRAINT "task_history_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE tasks ADD CONSTRAINT tasks_title_nonempty CHECK (char_length(title) > 0), ADD CONSTRAINT tasks_description_nonempty CHECK (char_length(description) > 0), ADD CONSTRAINT tasks_payload_hash_format CHECK (payload_hash ~ '^[0-9a-f]{64}$');
