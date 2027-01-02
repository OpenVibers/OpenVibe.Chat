-- phase: expand
-- One person, known everywhere (server/chat/linked-acts.js, off unless CHAT_LINKED_PEOPLE): a chat log row of a Twitch,
-- Kick or YouTube line whose writer linked that account on OpenVibe and shows it in chats. The log row itself stays as the
-- line came (the platform's name); this row only links it to the person, and only while Network shows the link: a
-- switch-off, a lapsed link or an account deletion takes the row away, so the log's pages stop naming them. account_hash
-- is the hex SHA-256 of '<platform>:<id>', as network.identity.linked_person.changed names the account. An old process
-- never reads it.
CREATE TABLE IF NOT EXISTS relay_log_people (
    log_id       bigint PRIMARY KEY REFERENCES relay_log (id) ON DELETE CASCADE,
    platform     text COLLATE "C" NOT NULL,
    account_id   text COLLATE "C" NOT NULL,       -- the platform's own id of the writer
    account_hash text COLLATE "C" NOT NULL,
    subject_id   text COLLATE "C" NOT NULL,       -- the person, usr_…
    username     text COLLATE "C" NOT NULL,       -- their OpenVibe name as Network last answered it
    linked_at    bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_relay_log_people_account ON relay_log_people (platform, account_id);
CREATE INDEX IF NOT EXISTS idx_relay_log_people_hash ON relay_log_people (account_hash);
CREATE INDEX IF NOT EXISTS idx_relay_log_people_subject ON relay_log_people (subject_id);
-- The lines on a page that loads are found by their chat line (linked-people.js forRows).
CREATE INDEX IF NOT EXISTS idx_openre_lines_message ON openre_lines (message_id);
