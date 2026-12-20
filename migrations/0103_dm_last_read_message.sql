-- phase: expand
-- Item 36 (K-D2 cross-site unread): DM unread counts by last-read message id instead of the
-- second-precision last_read_at text. ov_now() is 'YYYY-MM-DD HH24:MI:SS', so a reply sent in the
-- same second as the recipient's last read (for example their own send auto-mark) compared equal and
-- never counted as unread — the dock's cross-site unread badge missed fast replies. The backfill
-- approximates the old reading (messages at or before last_read_at count as read); from here the
-- id marker markRead advances is exact. last_read_at still updates for display and ordering.
ALTER TABLE dm_participants ADD COLUMN IF NOT EXISTS last_read_message_id bigint NOT NULL DEFAULT 0;
UPDATE dm_participants p SET last_read_message_id = COALESCE((SELECT MAX(m.id) FROM dm_messages m WHERE m.conversation_id = p.conversation_id AND m.created_at <= p.last_read_at), 0);
