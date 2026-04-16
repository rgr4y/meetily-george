-- Create dailies table for storing daily rollup summaries
CREATE TABLE IF NOT EXISTS dailies (
    id TEXT PRIMARY KEY,
    date TEXT NOT NULL UNIQUE,
    summary TEXT NOT NULL,
    key_themes TEXT,          -- JSON array
    action_items TEXT,        -- JSON array (aggregated across meetings)
    decisions TEXT,           -- JSON array (aggregated across meetings)
    meeting_count INTEGER NOT NULL DEFAULT 0,
    total_duration_seconds REAL DEFAULT 0.0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- Create index on date for faster lookups
CREATE INDEX IF NOT EXISTS idx_dailies_date ON dailies(date DESC);
