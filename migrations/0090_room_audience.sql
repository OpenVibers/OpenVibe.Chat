-- phase: expand
-- Room audience (views plan step 5, Task 20, 12-16): "lurkers vs chatters" lives in Chat itself, not Media.
-- One row per room, UTC day and person who opened it: a signed-in person keyed by their Chat user id ('u:<id>'),
-- or an anonymous visitor keyed by a daily HMAC of address and user agent ('a:<hash>'; nothing identifying is
-- stored). A person counts once per day; the 7-day figure is distinct people across those days. DMs never write
-- here: a DM is not a room.
CREATE TABLE IF NOT EXISTS room_audience_opens (
    room_key text COLLATE "C" NOT NULL,
    day text COLLATE "C" NOT NULL,
    person text COLLATE "C" NOT NULL,
    PRIMARY KEY (room_key, day, person)
);
CREATE INDEX IF NOT EXISTS idx_room_audience_opens_day ON room_audience_opens (day);
