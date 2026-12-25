-- phase: expand
-- Old summaries cannot prove which messages their prose was written from.
ALTER TABLE chat_ai_summaries ADD COLUMN global_sources_json text;
