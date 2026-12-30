-- phase: expand
-- A chatter the profile job read up to a line and found nothing it may use (no line of theirs allowed for AI on Network):
-- the discovery (getUsersNeedingChatAi) leaves them out until they say a newer line or a day has passed, so people who did
-- not allow it never hold up the profiles of the people who did, however many of them there are. Exported and erased with
-- the account (server/chat/account-data.js).
CREATE TABLE IF NOT EXISTS chat_ai_user_checks (
    user_id bigint PRIMARY KEY,
    checked_upto_id bigint NOT NULL,
    checked_at text COLLATE "C" NOT NULL
);
