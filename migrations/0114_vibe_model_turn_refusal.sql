-- phase: expand
-- What OpenVibe AI said when it refused an explicit model turn (/vibe?models=openvibe/auto, vibe-compare.js): its words,
-- code, HTTP status and the run or request to trace it ({ status, code, words, request_id, run_id }, ai/client.js
-- refusalOf), the receipt under the failed answer. Only the chat's owner reads it, with the turn.
ALTER TABLE vibe_model_turns ADD COLUMN IF NOT EXISTS refusal jsonb;
