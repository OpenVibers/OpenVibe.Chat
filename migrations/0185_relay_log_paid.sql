-- phase: expand
-- A logged line keeps what its platform said was paid, gifted or a membership's months (openre.chat.message `paid`, `gift`,
-- `member_months`, openvibe-contracts PR #665), in the contract's shapes only (public/web/paid-lines.js shape), so the
-- public log draws it as the room does and can be read for its paid lines. NULL for every other line; an old process
-- never reads or writes it. Nothing is granted for it and no amount is ever summed.
ALTER TABLE relay_log ADD COLUMN IF NOT EXISTS paid jsonb;
CREATE INDEX IF NOT EXISTS idx_relay_log_paid_sent ON relay_log (sent_at) WHERE (paid -> 'paid') IS NOT NULL;
