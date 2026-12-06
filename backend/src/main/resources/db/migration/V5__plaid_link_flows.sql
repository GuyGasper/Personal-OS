ALTER TABLE plaid_items ADD COLUMN reconnect_required boolean NOT NULL DEFAULT false;

-- Personal OS has one owner. Allow one active bank authorization per Plaid environment.
CREATE TABLE budget_plaid_link_flows (
    environment text PRIMARY KEY CHECK (environment IN ('sandbox', 'production')),
    id uuid NOT NULL UNIQUE,
    session_hash bytea NOT NULL,
    link_token text NOT NULL,
    item_id text REFERENCES plaid_items(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL,
    claimed boolean NOT NULL DEFAULT false
);
COMMENT ON COLUMN budget_plaid_link_flows.link_token IS 'Temporary AES-256-GCM ciphertext bound to the flow ID';
