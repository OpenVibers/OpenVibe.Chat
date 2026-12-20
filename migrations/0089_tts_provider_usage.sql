-- phase: expand
-- Paid voices count their characters each month (12-10, the owner's $10 cap on Google Cloud). Chat calls Google Cloud
-- Text-to-Speech directly, outside OpenVibe.AI's provider spend caps, so it keeps its own count and stops at the owner's
-- cap (chat.voices google_tts_monthly_chars); past it a Google voice speaks with the free local voice until the month
-- turns. One row per provider and UTC month; nothing about who spoke.
CREATE TABLE IF NOT EXISTS tts_provider_usage (
    provider   text COLLATE "C" NOT NULL CHECK (provider IN ('google-cloud', 'amazon-polly')),
    month      text COLLATE "C" NOT NULL CHECK (month ~ '^[0-9]{4}-[0-9]{2}$'),
    chars      bigint NOT NULL DEFAULT 0 CHECK (chars >= 0),
    updated_at text COLLATE "C" NOT NULL DEFAULT ov_now(),
    PRIMARY KEY (provider, month)
);
