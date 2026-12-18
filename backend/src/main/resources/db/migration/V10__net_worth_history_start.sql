CREATE TABLE net_worth_preferences (
    environment text PRIMARY KEY CHECK (environment IN ('sandbox', 'production')),
    history_start date NOT NULL
);
