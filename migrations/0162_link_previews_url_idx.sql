-- phase: expand
-- no-transaction
-- GET /api/chat/link-details answers only for an address that has a card somewhere public (link-previews.js shownPublicly),
-- found by its address. CONCURRENTLY: reads and writes of link_previews go on while it builds.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_link_previews_url ON link_previews (url);
