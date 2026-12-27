# Automod: held messages

Racist and hateful messages, "kill yourself" and the like are held back, in global chat and in every streamer's room.

- **The writer** sees the message as sent, and finds it again after a reload. Nothing says that it is held.
- **The streamer, their moderators and our staff** see it in red in the streamer's room; in global chat admins do. Each has
  **Show to everyone** and **Delete** (`POST /api/chat/held/:id` with `{ "do": "show" | "delete" }`).
- **Everybody else** does not get it: not live, not in the history, a replay or a search. It is not read aloud, earns nothing,
  notifies nobody, and no event about it reaches another service.

What is held is decided in `server/chat/moderation-utils.js` (`hateful`: the words, and the ways round them: spelled out,
run together, starred, look-alike letters) and `server/chat/global-standard.js` (a word spelled over several short lines; a
sender whose name says it; a sender held three times within ten minutes, for an hour). `server/chat/held-lines.js` decides who
sees what.

A streamer turns it off for their own room with `automod_enabled: false` in the channel's moderation settings; global chat
always has it. What the streamer and their moderators write in their own room is not held there.

In the database a held line has `chat_messages.held` = `word`, `name` or `sender` and `is_deleted = 1`, so any reader that
leaves out deleted lines leaves it out too, and `deleted_at` stays empty: a line somebody deleted (any release) is not held.
`ok` is a line an admin let through everywhere, `room` one let through in its room; a `sender` line let through in its room
keeps `sender` with `is_deleted = 0`, so Global still holds it. A line let through is announced (`chat.message.created`) then.
Purges, the delete of a relayed name's lines and the expiry sweep take held lines with them.
`scripts/hold-old-lines.js` does the same for lines said before 2026-12-26.
