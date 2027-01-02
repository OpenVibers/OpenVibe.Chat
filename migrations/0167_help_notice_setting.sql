-- phase: expand
-- The room's owner hears it when somebody in the chat may need help (server/chat/help-notice.js). On from the start; the
-- old writer omits it.
ALTER TABLE channel_moderation_settings ADD COLUMN IF NOT EXISTS help_notice_enabled bigint NOT NULL DEFAULT 1;
