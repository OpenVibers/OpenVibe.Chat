-- phase: migrate
-- Chats with Vibe that an account deletion kept before this release (server/chat/account-data.js erase()): a staff
-- member had joined one (staff may join any private room), so erase() kept it without an owner, with her canvases and
-- their versions (created_by her subject) and Vibe's answers to her. A chat with Vibe is its person's alone and now goes
-- with them; these go now. Such a chat is the one with no owner subject and no owner row: every chat with Vibe gets its
-- owner's row when it is made (server/rooms/vibe.js createRoom), nothing takes that row away while the person has an
-- account (an owner cannot leave, and a chat with Vibe has no roles), and the deletion removed it. A chat whose person has
-- no subject keeps its owner row and stays. Canvases, their versions and the room's AI members go with the room
-- (ON DELETE CASCADE); its messages and member rows have no foreign key and go first.
DELETE FROM room_messages WHERE room_id IN (SELECT r.id FROM rooms r WHERE r.assistant = 1 AND r.server_id IS NULL AND r.owner_subject IS NULL
    AND NOT EXISTS (SELECT 1 FROM room_members m WHERE m.room_id = r.id AND m.role = 'owner'));
DELETE FROM room_members WHERE room_id IN (SELECT r.id FROM rooms r WHERE r.assistant = 1 AND r.server_id IS NULL AND r.owner_subject IS NULL
    AND NOT EXISTS (SELECT 1 FROM room_members m WHERE m.room_id = r.id AND m.role = 'owner'));
DELETE FROM rooms r WHERE r.assistant = 1 AND r.server_id IS NULL AND r.owner_subject IS NULL
    AND NOT EXISTS (SELECT 1 FROM room_members m WHERE m.room_id = r.id AND m.role = 'owner');
