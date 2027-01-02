-- phase: expand
-- "Show chat in my language" (server/chat/reader-translate.js): a public line in a reader's language is kept once for
-- each language, so the next reader of it pays nothing; `said` is a hash of the words it translated, so an edited line is
-- asked again. It goes with its line. Each stream (a channel off stream, Global: a UTC day) has a budget of model
-- translations; a streamer turns model translation on for their chat (reader_translation, off by default).
CREATE TABLE IF NOT EXISTS chat_line_translations (
    message_id bigint NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
    lang       text COLLATE "C" NOT NULL,
    said       text COLLATE "C" NOT NULL,
    text       text NOT NULL,
    created_at text COLLATE "C" NOT NULL DEFAULT ov_now(),
    PRIMARY KEY (message_id, lang)
);
CREATE TABLE IF NOT EXISTS chat_translation_budgets (
    budget_key text COLLATE "C" PRIMARY KEY,
    used       integer NOT NULL DEFAULT 0
);
ALTER TABLE channel_moderation_settings ADD COLUMN IF NOT EXISTS reader_translation bigint NOT NULL DEFAULT 0;
