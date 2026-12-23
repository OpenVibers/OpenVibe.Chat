-- phase: expand
-- Relay name claims (plan-public-chat-1218 piece 6, step 1): a relayed person proves they control a
-- platform name by posting a one-time code in their own chat there; the verified link then gives them
-- the same archive controls as an account holder (opt-out, removal). One claim per (platform, name):
-- a second person cannot claim over the first. Only the code HASH is stored — the code itself exists
-- only in the claimant's chat message, in whose hands it is the proof.
CREATE TABLE IF NOT EXISTS relay_name_claims (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    platform    text COLLATE "C" NOT NULL,        -- twitch | kick | youtube | rs (the archive's platform words)
    name_key    text COLLATE "C" NOT NULL,        -- lower(trimmed handle as shown in chat)
    subject_id  text COLLATE "C" NOT NULL,        -- the claimant's OpenVibe.Network subject
    code_hash   text COLLATE "C" NOT NULL,        -- sha256 hex of the one-time code
    created_at  text COLLATE "C" NOT NULL DEFAULT ov_now(),
    expires_at  text COLLATE "C" NOT NULL,        -- ISO instant; codes live 30 minutes
    verified_at text COLLATE "C",                 -- set when the owner posts the code in their own chat
    UNIQUE (platform, name_key)
);
