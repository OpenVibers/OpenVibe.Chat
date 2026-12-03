-- phase: expand
-- TTS reads a whole message (the owner, 2026-12-03: "it doesnt read out their full tts message when its long it gets cut off"). A channel's TTS length defaulted to 200 characters while a chat
-- message may be 500 (600 on some channels), so a long line was read to the middle of a word and stopped, on the
-- stream and on a robot's speaker alike. The default is now 1000, the most the setting takes, and a channel still at
-- the old default of 200 moves to it; a channel that chose another length keeps it. An older release reads the number
-- as before.
ALTER TABLE channel_moderation_settings ALTER COLUMN tts_max_length SET DEFAULT 1000;
UPDATE channel_moderation_settings SET tts_max_length = 1000 WHERE tts_max_length = 200;
