-- phase: migrate
-- 0100 copies every relayed chat_messages row into relay_log, including rows since deleted,
-- archive-removed, self-expiring (auto_delete_at set) or not chat at all. A historical relay copy
-- must not resurrect what the archive's own public predicate (CHAT_PUBLIC in
-- server/archive/archive.js) keeps out, so drop exactly those backfilled copies (source_ref
-- 'c<id>'); legitimately public external messages (message_type 'chat', live, not removed) stay.
-- 0100 itself is applied in production and is never edited (the migrator refuses a changed
-- checksum), so the exclusion lives here, after 0102 brought archive_removed_at; approving a
-- removal later deletes the copy too (server/archive/removal.js).
DELETE FROM relay_log rl USING chat_messages cm
WHERE rl.source_ref = 'c' || cm.id
  AND (COALESCE(cm.is_deleted, 0) <> 0 OR cm.deleted_at IS NOT NULL
       OR cm.archive_removed_at IS NOT NULL OR cm.auto_delete_at IS NOT NULL
       OR COALESCE(cm.message_type, 'chat') <> 'chat');
