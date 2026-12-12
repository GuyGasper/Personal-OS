CREATE TABLE budget_people (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    environment text NOT NULL,
    name text NOT NULL,
    archived boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX budget_people_name ON budget_people (environment, lower(name));

ALTER TABLE budget_ledger_entries ADD COLUMN pay_to_id uuid REFERENCES budget_people(id);
ALTER TABLE budget_ledger_entries ADD CHECK (pay_to_id IS NULL OR plaid_id IS NULL);
ALTER TABLE budget_splits ADD COLUMN person_id uuid REFERENCES budget_people(id);
ALTER TABLE budget_splits ADD CHECK (person_id IS NULL OR excluded);
CREATE INDEX budget_ledger_pay_to ON budget_ledger_entries (pay_to_id) WHERE pay_to_id IS NOT NULL;
CREATE INDEX budget_splits_person ON budget_splits (person_id) WHERE person_id IS NOT NULL;

CREATE TABLE budget_settlements (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    environment text NOT NULL,
    person_id uuid NOT NULL REFERENCES budget_people(id),
    person_name text NOT NULL,
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PAID', 'CANCELED')),
    net_amount numeric NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    paid_at timestamptz,
    bank_entry_id uuid UNIQUE REFERENCES budget_ledger_entries(id) ON DELETE SET NULL,
    CHECK ((paid_at IS NOT NULL) = (status = 'PAID'))
);
CREATE INDEX budget_settlements_history ON budget_settlements (environment, created_at DESC, id);

CREATE TABLE budget_settlement_lines (
    settlement_id uuid NOT NULL REFERENCES budget_settlements(id),
    entry_id uuid NOT NULL,
    person_id uuid NOT NULL REFERENCES budget_people(id),
    entry_date date NOT NULL,
    name text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('SHARED', 'MANUAL')),
    amount numeric(19,4) NOT NULL,
    released boolean NOT NULL DEFAULT false,
    PRIMARY KEY (settlement_id, entry_id)
);
CREATE UNIQUE INDEX budget_settlement_active_line ON budget_settlement_lines (entry_id, person_id) WHERE NOT released;
