-- phase: expand
-- An admin's voice for a person can be any voice of the catalog, slower or faster and higher or lower (12-02, the owner:
-- "the admin feature for changing voices needs to be more customizable and work properly"; Maticus tried to slow a voice
-- down). voice_id is a catalog voice (VOICE_CATALOG; NULL = the espeak voice in `voice`), rate its tempo (0.5 to 2, 1 as
-- made) and semitones its pitch (-12 to 12). Nullable: an older release reads the four columns it knows.
ALTER TABLE tts_voice_overrides ADD COLUMN IF NOT EXISTS voice_id text COLLATE "C";
ALTER TABLE tts_voice_overrides ADD COLUMN IF NOT EXISTS rate real;
ALTER TABLE tts_voice_overrides ADD COLUMN IF NOT EXISTS semitones real;
