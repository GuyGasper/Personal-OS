ALTER TABLE net_worth_accounts ADD COLUMN display_name text;

-- Manual accounts use their own names, which retain the existing uniqueness constraint.
ALTER TABLE net_worth_accounts ADD CHECK (source <> 'MANUAL' OR display_name IS NULL);
