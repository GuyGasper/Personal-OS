CREATE TABLE net_worth_accounts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    environment text NOT NULL CHECK (environment IN ('sandbox', 'production')),
    source text NOT NULL CHECK (source IN ('PLAID', 'TASTYTRADE', 'MANUAL')),
    source_key text,
    name text NOT NULL,
    mask text,
    liability boolean NOT NULL,
    included boolean NOT NULL DEFAULT true,
    UNIQUE (environment, source, source_key),
    CHECK ((source = 'MANUAL') = (source_key IS NULL))
);
CREATE UNIQUE INDEX net_worth_manual_names ON net_worth_accounts (environment, lower(name)) WHERE source = 'MANUAL';

CREATE TABLE net_worth_balances (
    account_id uuid NOT NULL REFERENCES net_worth_accounts(id) ON DELETE CASCADE,
    balance_date date NOT NULL,
    signed_value numeric(19,4) NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    note text,
    PRIMARY KEY (account_id, balance_date)
);

-- Plaid reports positive credit and loan balances as amounts owed.
WITH cached AS (
    SELECT a.id, a.name, a.mask, a.current_balance, a.type IN ('credit', 'loan') AS liability,
           i.environment, i.last_success_at
    FROM budget_accounts a JOIN plaid_items i ON i.id = a.item_id
    WHERE a.currency = 'USD' AND a.current_balance IS NOT NULL AND i.last_success_at IS NOT NULL
), imported AS (
    INSERT INTO net_worth_accounts (environment, source, source_key, name, mask, liability)
    SELECT environment, 'PLAID', id, name, mask, liability FROM cached
    RETURNING id, environment, source_key
)
INSERT INTO net_worth_balances (account_id, balance_date, signed_value, recorded_at)
SELECT i.id, (c.last_success_at AT TIME ZONE 'UTC')::date,
       CASE WHEN c.liability THEN -c.current_balance ELSE c.current_balance END, c.last_success_at
FROM cached c JOIN imported i ON i.environment = c.environment AND i.source_key = c.id;
