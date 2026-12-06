CREATE TABLE reconciliation_scan_attempts (
    scan_id UUID NOT NULL REFERENCES reconciliation_scans(id) ON DELETE CASCADE ON UPDATE CASCADE,
    task_id UUID NOT NULL,
    attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 5),
    attempted_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (scan_id, task_id, attempt)
);
