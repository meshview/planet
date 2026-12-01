-- The instances, the nodes each one sees, and how many it saw each day.

CREATE TABLE instance (
    id INTEGER PRIMARY KEY,
    -- Normalised: scheme and host in lower case, no trailing slash, no query.
    url TEXT NOT NULL UNIQUE,
    -- ISO 3166-1 alpha-2, and optionally a top level ISO 3166-2 subdivision of
    -- it. Never free text: the names shown are looked up from these.
    country TEXT NOT NULL,
    region TEXT,
    -- From its /version, as of the latest collection that read it.
    version TEXT,
    git_revision TEXT,
    git_revision_short TEXT,
    -- Which Meshview it is, as its /version says: `rust`, or null when it
    -- does not say, as the Python one.
    flavor TEXT,
    -- The mesh network it reads, `meshtastic` or `meshcore`, as its flavor
    -- said at the latest collection: Meshview Core reads MeshCore. Null until
    -- it is first collected.
    network TEXT,
    -- Unix seconds.
    added_at INTEGER NOT NULL,
    last_attempt_at INTEGER,
    last_success_at INTEGER,
    -- Why the latest collection failed; null once one succeeds.
    last_error TEXT,
    -- Set when it has not answered for long enough; null while it answers.
    offline_since INTEGER,
    -- Set by the admin to keep it off the site: not shown, not read, not
    -- cleaned up, and not to be submitted again. Null while enabled.
    disabled_at INTEGER
);

CREATE TABLE node (
    instance_id INTEGER NOT NULL REFERENCES instance (id) ON DELETE CASCADE,
    -- `meshtastic` or `meshcore`, its instance's.
    network TEXT NOT NULL,
    -- What tells it apart within its instance: `!` and its number in eight
    -- hexadecimal digits for a Meshtastic node, its public key in hexadecimal
    -- for a MeshCore one.
    node_key TEXT NOT NULL,
    -- A Meshtastic node's number; null for a MeshCore one.
    node_id INTEGER,
    -- A MeshCore node's type: chat, repeater, room or sensor.
    node_type TEXT,
    long_name TEXT,
    short_name TEXT,
    hw_model TEXT,
    firmware TEXT,
    role TEXT,
    channel TEXT,
    -- Degrees; null when the instance knows no position for it.
    lat REAL,
    lon REAL,
    is_mqtt_gateway INTEGER,
    first_seen_us INTEGER,
    last_seen_us INTEGER,
    PRIMARY KEY (instance_id, node_key)
);

CREATE INDEX node_last_seen ON node (last_seen_us);

CREATE TABLE instance_daily (
    instance_id INTEGER NOT NULL REFERENCES instance (id) ON DELETE CASCADE,
    -- YYYY-MM-DD, in UTC.
    date TEXT NOT NULL,
    -- The nodes of the latest good collection of that day.
    node_count INTEGER NOT NULL,
    -- Unix seconds.
    recorded_at INTEGER NOT NULL,
    PRIMARY KEY (instance_id, date)
);
