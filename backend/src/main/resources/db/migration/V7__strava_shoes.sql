CREATE TABLE strava_shoes (
    id varchar(64) PRIMARY KEY,
    name varchar(255) NOT NULL,
    distance_meters double precision NOT NULL CHECK (distance_meters >= 0 AND distance_meters < 'Infinity'::double precision),
    primary_shoe boolean NOT NULL,
    synced_at timestamptz NOT NULL
);
ALTER TABLE strava_sync_state ADD COLUMN last_shoe_sync_at timestamptz;
ALTER TABLE strava_sync_state ADD COLUMN shoe_sync_error varchar(64);
COMMENT ON TABLE strava_shoes IS 'Latest complete active-shoe list from the authorized Strava athlete; retirement is managed in Strava';
