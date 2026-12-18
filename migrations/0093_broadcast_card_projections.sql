-- phase: expand
-- Local Chat projection only. No subscriptions, legacy message mutation or delivery hooks.
CREATE TABLE broadcast_card_projections (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    object_id text COLLATE "C" NOT NULL CHECK (object_id ~ '^med_[0-9A-HJKMNP-TV-Z]{26}$'),
    phase text COLLATE "C" NOT NULL CHECK (phase IN ('live', 'saved')),
    destination_kind text COLLATE "C" NOT NULL CHECK (destination_kind IN ('global', 'channel')),
    destination_subject text COLLATE "C" NOT NULL,
    revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    privacy_revision bigint NOT NULL CHECK (privacy_revision BETWEEN 1 AND 9007199254740991),
    state text COLLATE "C" NOT NULL,
    terminal boolean NOT NULL,
    body text COLLATE "C" NOT NULL,
    body_hash text COLLATE "C" NOT NULL CHECK (body_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT broadcast_card_destination CHECK (
        (destination_kind = 'global' AND destination_subject = '') OR
        (destination_kind = 'channel' AND destination_subject ~ '^usr_[0-9A-HJKMNP-TV-Z]{26}$')
    ),
    CONSTRAINT broadcast_card_phase_state CHECK (
        (phase = 'live' AND state IN ('live', 'interrupted', 'ended', 'hidden')) OR
        (phase = 'saved' AND state IN ('ready', 'hidden'))
    ),
    CONSTRAINT broadcast_card_terminal_state CHECK (
        (state NOT IN ('ended', 'ready') OR terminal) AND
        (state NOT IN ('live', 'interrupted') OR NOT terminal)
    ),
    UNIQUE (object_id, phase, destination_kind, destination_subject)
);

CREATE TABLE broadcast_card_receipts (
    projection_id bigint NOT NULL REFERENCES broadcast_card_projections(id) ON DELETE CASCADE,
    event_id text COLLATE "C" NOT NULL CHECK (event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$'),
    revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    input_hash text COLLATE "C" NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
    conflict_reason text COLLATE "C" CHECK (conflict_reason IN ('revision', 'privacy', 'terminal')),
    PRIMARY KEY (projection_id, event_id)
);
