CREATE TABLE plaid_items (
    id text PRIMARY KEY,
    environment text NOT NULL CHECK (environment IN ('sandbox', 'production')),
    access_token text NOT NULL,
    cursor text,
    last_success_at timestamptz
);
COMMENT ON COLUMN plaid_items.access_token IS 'AES-256-GCM ciphertext; key held outside the database';

CREATE TABLE budget_accounts (
    id text PRIMARY KEY,
    item_id text NOT NULL REFERENCES plaid_items(id) ON DELETE CASCADE,
    name text NOT NULL,
    mask text,
    type text NOT NULL,
    subtype text,
    current_balance numeric(19,4),
    available_balance numeric(19,4),
    currency text,
    unofficial_currency text
);
CREATE TABLE budget_transactions (
    id text PRIMARY KEY,
    item_id text NOT NULL REFERENCES plaid_items(id) ON DELETE CASCADE,
    account_id text NOT NULL,
    date date NOT NULL,
    name text NOT NULL,
    merchant_name text,
    merchant_key text NOT NULL,
    amount numeric(19,4) NOT NULL,
    currency text,
    unofficial_currency text,
    pending boolean NOT NULL,
    category text NOT NULL,
    removed boolean NOT NULL DEFAULT false
);
COMMENT ON COLUMN budget_transactions.amount IS 'Plaid sign convention: positive outflow, negative inflow; never floating point';
CREATE INDEX budget_transactions_date ON budget_transactions (date DESC, id);
CREATE INDEX budget_transactions_item ON budget_transactions (item_id);

CREATE TABLE budget_categories (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    environment text NOT NULL,
    name text NOT NULL,
    archived boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX budget_categories_name ON budget_categories (environment, lower(name));

CREATE TABLE budget_rules (
    environment text NOT NULL,
    merchant_key text NOT NULL,
    category_id uuid NOT NULL REFERENCES budget_categories(id),
    PRIMARY KEY (environment, merchant_key)
);

CREATE TABLE budget_ledger_entries (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    environment text NOT NULL,
    plaid_id text UNIQUE REFERENCES budget_transactions(id) ON DELETE CASCADE,
    manual_date date,
    manual_name text,
    manual_amount numeric(19,4),
    manual_currency varchar(3),
    note text,
    category_id uuid REFERENCES budget_categories(id),
    category_explicit boolean NOT NULL DEFAULT false,
    hidden boolean NOT NULL DEFAULT false,
    treatment text NOT NULL DEFAULT 'DEFAULT' CHECK (treatment IN ('DEFAULT', 'PERSONAL', 'SETTLEMENT', 'TRANSFER', 'INCOME')),
    split_amount numeric(19,4),
    split_currency text,
    matched_bank_id uuid UNIQUE REFERENCES budget_ledger_entries(id) ON DELETE SET NULL,
    CHECK ((plaid_id IS NULL AND manual_date IS NOT NULL AND manual_name IS NOT NULL
        AND manual_amount IS NOT NULL AND manual_currency IS NOT NULL)
        OR (plaid_id IS NOT NULL AND manual_date IS NULL AND manual_name IS NULL
        AND manual_amount IS NULL AND manual_currency IS NULL AND matched_bank_id IS NULL))
);
CREATE INDEX budget_ledger_manual_date ON budget_ledger_entries (environment, manual_date) WHERE plaid_id IS NULL;

CREATE TABLE budget_splits (
    entry_id uuid NOT NULL REFERENCES budget_ledger_entries(id) ON DELETE CASCADE,
    position integer NOT NULL,
    amount numeric(19,4) NOT NULL CHECK (amount <> 0),
    category_id uuid REFERENCES budget_categories(id),
    excluded boolean NOT NULL,
    CHECK (NOT excluded OR category_id IS NULL),
    PRIMARY KEY (entry_id, position)
);

CREATE VIEW budget_ledger AS
SELECT e.*, coalesce(t.date,e.manual_date) AS date, coalesce(t.name,e.manual_name) AS name,
    coalesce(t.amount,e.manual_amount) AS amount, coalesce(t.currency,e.manual_currency) AS currency,
    t.account_id, t.merchant_name, t.merchant_key, t.unofficial_currency, t.category AS plaid_category,
    coalesce(t.pending,false) AS pending, coalesce(t.removed,false) AS removed,
    CASE WHEN e.treatment <> 'DEFAULT' THEN e.treatment
         WHEN e.split_amount IS NOT NULL OR e.category_id IS NOT NULL OR e.category_explicit THEN 'PERSONAL'
         WHEN t.category = 'INCOME' THEN 'INCOME'
         WHEN t.category IN ('TRANSFER_IN','TRANSFER_OUT','LOAN_PAYMENTS_CREDIT_CARD_PAYMENT') THEN 'TRANSFER'
         ELSE 'PERSONAL' END AS effective_treatment,
    (e.split_amount IS NOT NULL AND (e.split_amount <> t.amount OR e.split_currency IS DISTINCT FROM t.currency))
        AND e.plaid_id IS NOT NULL AS split_needs_review
FROM budget_ledger_entries e LEFT JOIN budget_transactions t ON t.id=e.plaid_id;
