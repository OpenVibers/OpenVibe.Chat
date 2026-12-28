-- phase: expand
CREATE TABLE IF NOT EXISTS chat_speech_allowance (
    subject text COLLATE "C" PRIMARY KEY,
    retry_at bigint NOT NULL
);
