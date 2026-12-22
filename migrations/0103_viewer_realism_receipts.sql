-- phase: expand
-- no-transaction
-- Cohort snapshots verify each AI row against its delivered Live ingress receipt.
-- The existing key index has no message ID; a recent stream must not search all historical receipts.
-- Keep unrelated services/operations out of the index and tolerate an invalid historical result.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_realism_delivered_live_message
ON chat_ingress_applied ((CASE WHEN result IS JSON OBJECT THEN result::jsonb ->> 'id' END))
WHERE principal = 'svc:live' AND family = 'messages' AND delivered = 1;
