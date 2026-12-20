-- phase: migrate
-- 0100 as first shipped copied every relayed chat_messages row into relay_log, including rows
-- since deleted, archive-removed, self-expiring (auto_delete_at set) or not chat at all. A
-- historical relay copy must not resurrect what the archive's own public predicate keeps out,
-- so drop exactly those backfilled copies (source_ref 'c<id>'); legitimately public external
-- messages stay. On a fresh install 0103's 0100 already excludes them and this deletes nothing.
DELETE FROM relay_log rl USING chat_messages cm
WHERE rl.source_ref = 'c' || cm.id
  AND (COALESCE(cm.is_deleted, 0) <> 0 OR cm.deleted_at IS NOT NULL
       OR cm.archive_removed_at IS NOT NULL OR cm.auto_delete_at IS NOT NULL
       OR COALESCE(cm.message_type, 'chat') <> 'chat');
