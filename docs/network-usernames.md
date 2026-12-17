# Chat and immutable Network identities

A Live user ID still owns conversations, server roles, blocks and room memberships.
An authenticated Network user subject (`usr_…`) links that owner across products.
A username is a mutable label, **not** an account join. Chat does not claim,
rename or expose arbitrary display names. Use https://openvibe.my/profile#username.

## Deploy and roll back

1. Ensure Live supplies verified, non-conflicting subjects; deploy Network's current
   identity batch endpoint (grant Chat `identity.subject.resolve`) and its
   /u/:subject_id HTTP route. Check these counts in a read-only preflight:

```sql
SELECT count(*) FROM ctx_users WHERE subject_id IS NULL;
SELECT count(*) FROM (SELECT subject_id FROM ctx_users WHERE subject_id IS NOT NULL
  GROUP BY 1 HAVING count(*) > 1) collisions;
SELECT count(*) FROM (SELECT lower(username) FROM ctx_users
  GROUP BY 1 HAVING count(*) > 1) ambiguous;
SELECT count(*) FROM ctx_users WHERE lower(display_name) <> lower(username);
```

   Reconcile via verified provider IDs and the existing Live context sync only.
   Never merge collisions by name, backfill mentions from text or assign a
   historical account based on the new owner. Review conflicting members
   individually. The name-based nickname command and public nickname rendering
   are removed; legacy data is not rewritten.
2. Apply additive migration 0091 before deploying Chat. Three nullable JSONB
   fields, no default, no index build or message backfill. Schedule a short lock
   window and lock timeout as for other ALTER TABLEs. Old writers leave NULL;
   old readers ignore the additional fields. To roll back Chat, retain the
   columns and data and disable public handle recycling first.
3. Roll out Chat before SDK, Dock and Fun clients. Verify current subject/name
   resolution and Live push invalidation; check subject mismatch counts,
   unavailable-recipient rates and Network batch latency. Exercise all clients
   with a stale handle, changed capitalization, an unavailable registry and
   subsequent reassignment before enabling recycling.

## Wire contract

- `POST /api/dm/conversations` accepts exactly one of `subject_ids` (preferred),
  local numeric `user_ids` or current-only `usernames`; `name` labels groups only.
  A missing, conflicting or ambiguous selector fails the whole operation. Group
  membership, blocks, privacy and invitations still apply. Subject IDs must
  already have a unique Chat ↔ Live link. Local IDs are not Network IDs.
- `GET /api/chat/channel/by-subject/:subject_id/history?after_id=…` echoes
  `channel_subject_id` and uses the existing channel cursor and block filters.
  An unknown/ambiguous link returns 404. Public senders carry `subject`; DM
  participants and user search return `subject_id`. Absence means **unknown**.
- A new native line may include `mentions: [{username, subject_id}]`. The
  username stores the lowercase spelling at write time; original casing stays
  in the text. Only server-verified, in-scope people qualify. URLs, email,
  unverified names, self and blocked targets do not produce a link. We send
  at most ten candidate subjects, never the text, in a single bounded Network
  call; ordinary messages perform none. An unavailable or stale lookup leaves
  text plain, never a delayed link or notification. Roster decisions and
  history use IDs. Edits can keep or remove an existing reference but do not
  silently substitute a newly registered person or infer links on old text.
  Absent/null/empty metadata stays plain on older and newer clients.
- Render references with `https://openvibe.network/u/<subject_id>`, never a
  search for the spelling. A reassigned username does not inherit old cosmetics,
  links or rights. Legacy external relay text is not a structured mention.

## Checks

Run `npm test -- identity-references`, `npm test -- name-items`, the DM,
activity, room, WebSocket, N-1, migration and history-latency suites. Test
with an independently renamed source account and a different account that
takes the old name. Check both SSR and JS-enabled clients, query plans and
real PostgreSQL latency under mixed traffic before rollout.
