CREATE TABLE budget_sessions (
    token_hash bytea PRIMARY KEY,
    expires_at timestamptz NOT NULL
);

CREATE INDEX budget_sessions_expiry ON budget_sessions (expires_at);
