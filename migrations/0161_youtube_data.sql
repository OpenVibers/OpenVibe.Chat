-- phase: expand
-- A YouTube video's numbers on its link card (server/chat/youtube-data.js, on only with YOUTUBE_API_KEY):
--   youtube_videos     what videos.list answered for one video (title, channel, length, when it came out, views, likes,
--                      comments), as JSON text; read again after an hour and deleted after 30 days (YouTube's developer
--                      policies III.E.4). Nothing about a person: no account, no address, no comment.
--   youtube_api_units  the Data API units spent per Pacific day (when YouTube's quota starts again), so the daily budget
--                      (YOUTUBE_DAILY_UNITS) holds across restarts and processes.
CREATE TABLE IF NOT EXISTS youtube_videos (
    video_id   text COLLATE "C" PRIMARY KEY,
    data       text COLLATE "C" NOT NULL,
    fetched_at bigint NOT NULL                        -- epoch milliseconds
);
CREATE INDEX IF NOT EXISTS idx_youtube_videos_fetched ON youtube_videos (fetched_at);
CREATE TABLE IF NOT EXISTS youtube_api_units (
    day   text COLLATE "C" PRIMARY KEY,               -- YYYY-MM-DD in America/Los_Angeles
    units integer NOT NULL DEFAULT 0
);
