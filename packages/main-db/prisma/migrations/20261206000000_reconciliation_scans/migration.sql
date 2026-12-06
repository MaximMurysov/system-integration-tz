
CREATE TABLE reconciliation_scans (
    id UUID PRIMARY KEY,
    actor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
    page_size INTEGER NOT NULL CHECK (page_size BETWEEN 1 AND 50),
    through_at TIMESTAMPTZ(3),
    through_id UUID,
    cursor_at TIMESTAMPTZ(3),
    cursor_id UUID,
    lease_token UUID,
    lease_until TIMESTAMPTZ(3),
    available_at TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    started_at TIMESTAMPTZ(3),
    completed_at TIMESTAMPTZ(3),
    checked_count INTEGER NOT NULL DEFAULT 0,
    restored_count INTEGER NOT NULL DEFAULT 0,
    synced_count INTEGER NOT NULL DEFAULT 0,
    unchanged_count INTEGER NOT NULL DEFAULT 0,
    conflict_count INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0,
    CHECK ((through_at IS NULL) = (through_id IS NULL)),
    CHECK ((cursor_at IS NULL) = (cursor_id IS NULL)),
    CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);

CREATE INDEX reconciliation_scans_actor_id_created_at_id_idx
    ON reconciliation_scans (actor_id, created_at DESC, id DESC);
CREATE INDEX reconciliation_scans_pending_idx
    ON reconciliation_scans (COALESCE(lease_until, available_at), created_at, id) WHERE completed_at IS NULL;
CREATE INDEX tasks_execution_status_created_at_id_idx ON tasks (execution_status, created_at, id);

CREATE TABLE reconciliation_scan_items (
    scan_id UUID NOT NULL REFERENCES reconciliation_scans(id) ON DELETE CASCADE ON UPDATE CASCADE,
    task_id UUID NOT NULL,
    record_id UUID,
    error_code VARCHAR(32),
    PRIMARY KEY (scan_id, task_id),
    CHECK ((record_id IS NULL) <> (error_code IS NULL))
);
CREATE INDEX reconciliation_scan_items_scan_id_error_code_idx
    ON reconciliation_scan_items (scan_id, error_code);
CREATE UNIQUE INDEX reconciliation_scans_one_active_per_actor_idx
    ON reconciliation_scans (actor_id) WHERE completed_at IS NULL;
