# Chat-owned internal ingress (T3 J2 prerequisite)

These routes accept an RS256 service token for `openvibe.chat` on loopback only. They replaced the
`/internal/live/*` bridge, which is retired (T3 J3a; Live #20/#21). All POST bodies require a
stable `key` (1–160 letters, digits, `:._-`). A retry with the same principal, route and body
returns the first result. Reusing the key with another body returns 409. If delivery fails after
the database write, retry the same key: Chat retries the broadcast without writing another row.
While another Chat process holds the delivery claim for the key (or one crashed holding it), a
retry gets 503 "delivery in progress; retry with the same key", never a 200 for an undelivered
broadcast. A crashed claim expires after five minutes; the next retry then delivers it, so the
caller must keep retrying 503s past that lease. A crash between the broadcast and marking it
delivered can still repeat that broadcast once (at least once, never lost). Bad input is 400 and
a stream that does not exist is 404: do not retry a 4xx.

| Route | Capability | Body and result |
| --- | --- | --- |
| `POST /internal/chat/messages` | `chat.message.send` | Chat message fields (`stream_id`, `channel_user_id`, `user_id`, `anon_id`, `username`, `message`, `message_type`, `is_global`, `reply_to_id`, `source_platform`, `metadata`), optional `mirror`, `tts:{voice,identity_key,key}`, `auto_delete_at` (an ISO 8601 instant, no zone meaning UTC; any other shape is 400; Chat stores and broadcasts it as the UTC `…T…Z` instant), and typed chat-frame fields in `frame` (`role`: `admin`/`global_mod`/`streamer`/`user`/`anon`/`external`, `profile_color`: hex, `avatar_url`, `is_ai`/`is_bot`/`filtered`: booleans, `core_username`, `display_name`); the broadcast carries `reply_to_id`, `is_global`, `auto_delete_at` and `metadata` from the body. A line whose `auto_delete_at` has already passed answers and settles as usual (an id, its room, `first_chat: false`, and a retry gets the same answer), but Chat keeps none of what it said: its row is stored already retired, with only the id, the room, the type, the time and the expiry (no text, name, author, metadata, card or mentions). It is not broadcast, not spoken, takes no first-chat welcome and emits no `chat.message.created`. When the sweep retires a line whose expiry falls due, it clears the same fields and drops the line's Global files, keeping only that settlement metadata. Returns `{ok,id,stream_id,channel_user_id,first_chat}`: `first_chat` (`chat.send-result` 1.2.0) is true when this line recorded the chatter's first chat in the channel, so Live can welcome them. With no TTS key, Chat uses `m<real message id>`. `dm:{to_user_id}` with `user_id` persists and delivers a direct message (the same `dm` frame as `POST /api/dm`, with the sender looked up by id), returning `{ok,id,conversation_id,to_user_id}`; a blank message is 400. Chat records the first chat in the channel (the welcome check) under `first_chat_key` when given (`user:<user_id>`, `anon:<anonId>` or `ext:<prefixed username>`), otherwise for a `chat` line only: `ext:<username>` with `source_platform`, else `user:<user_id>`, else `anon:<anon_id>`. |
| `POST /internal/chat/events` | `chat.event.publish` | `{key,target:{kind,id?},frame:{type,...}}`, returns `{ok:true}`. Target kinds: `stream`, `channel`, `owner-streams` (positive `id`), `global`, `all` (no `id`). Only the event frame types allowlisted in `internal-ingress.js` are accepted; `dm` and delete frames are refused, and `chat` only as the news card. |
| `POST /internal/chat/moderation` | `chat.moderation.write` | `{key,action,...}`; actions: `delete-message`, `delete-user-messages`, `delete-anon-messages`, `delete-relay-messages`, `delete-by-range`, `review-pending-ip`, `approve-ip-messages`, `deny-ip-messages`, `relay-hide`, `relay-unhide`, `relay-record`, `tts-voice-override`, `disconnect`, `log`. Deletes return `ids` and broadcast `delete-messages` to every affected surface. |
| `POST /internal/chat/invalidate` | `chat.cache.invalidate` | `{key,user?,user_data?,approvals?,bans?,channel?}`; a cache hint, returns `{ok:true}`. Include a typed `user_data` object when Live edited the account, so Chat updates sockets and stored message names. |
| `GET /internal/chat/presence` | `chat.presence.read` | Who is connected where: counts, per-stream viewers, slow modes, users/anons with their addresses (`server/chat/presence.js`). |

A relayed name's claim proof (plan-public-chat piece 6) is suppressed on every surface of the same
provider message: a `/messages` line with `source_platform`, a relayed `channel-sound` event (its
`relay.username` and `relay.sourcePlatform`) and the `relay-log` moderation action (the raw name).
Whichever arrives first verifies the claim; every other arrival, in either order and however late
a retry, is matched against the code that verified it. A suppressed line or sound is neither saved,
broadcast, logged nor played and answers `{ok:true,suppressed:true}` (no `id`, no `first_chat`), the
same on a retry with the same key; a suppressed `relay-log` writes no row (`changes: 0`). A caller must treat `suppressed` as "not accepted": no follow-ups
(AI viewers, PowerChat, a welcome) for that message. Live's `[Label] ` prefix is taken off only when
it is that platform's own label (`Twitch`, `Kick`, `YT`), once; a raw name is never stripped.

A `relay-log` line may carry what its platform said was paid: `paid`, `gift` and `member_months`, in the shapes of
`openre.chat.message` (openvibe-contracts PR #665; all optional). Only those shapes are kept on the log row
(`relay_log.paid`); a line with any other shape there is logged without them, never refused for it. Nothing is granted for it.

A line, a relayed sound or a `relay-record`, `relay-log`, `relay-hide` or `relay-unhide` from a platform Chat no longer
relays (an older Live may still send one) is taken and dropped the same way: `{ok:true,suppressed:true}` for a line or a
sound, `changes: 0` for a relay action, nothing saved, shown, logged or played, and no error.

Live's reads of Chat's tables, in place of the read mirror retired on 2026-10-05 (`server/chat/internal-reads.js`, plan
T3 J4b N1–N5, contracts in `openvibe-contracts` 0.95.0). Unknown or malformed parameters are 400;
deleted, moderation-filtered and expired messages are never returned; `since`/`until` are epoch ms (`until`
exclusive). A failed database read is 503. Every answer is `{ok:true,...}` or `{ok:false,error}`.

| Route | Capability | Request and result |
| --- | --- | --- |
| `POST /internal/chat/stats` | `chat.stats.read` | `{kind:'site'\|'user'\|'stream'\|'channel-top'\|'site-daily', user_id?, stream_id?, channel_user_id?, since?, until?, limit?}`. `site`/`user`(`user_id`)/`stream`(`stream_id`) → `{messages,chatters}` (+ `sounds`, soundboard plays, for `stream`); `channel-top` (by `stream_id`, `channel_user_id` or all chat; `limit` ≤ 50, default 10) → `{top_chatters:[{user_id,username,display_name,avatar_url,profile_color,count}]}`; `site-daily` (`since` and `until` required, epoch ms, at most 400 UTC days) → `{days:[{day,messages,chatters}]}`, one row per UTC day in `[since,until)` with zero-filled gaps: every non-deleted message across all channels (Live's home `messages` series) and distinct chatters (Live's `active`: `COALESCE(user_id,anon_id,source_platform‖username)`). |
| `GET /internal/chat/messages` | `chat.messages.read` | Exactly one of `channel_user_id`, `stream_id`, `user_id`, `anon_id`, `username`, `id`; `after_id` (oldest first), `before_id` (newest first; the default), `limit` ≤ 500 (default 100), `types=chat,donation,…`, `tail=1` (no rows) → `{messages,max_id}`. `messages` omits deleted, filtered, expired and hidden relay rows; hidden relay identities are masked in SQL with `relay-visibility.js`'s exact normalization (trim + Unicode `toLowerCase` folding via the ICU root collation for both rules and row handles, platform aliases, bracket/colon prefixes, source-platform precedence) and channel/owner/Global scopes. Each page or point read evaluates the watermark, visibility predicates, hidden-rule lookup and page rows in one consistent snapshot statement (a tail read is one aggregate); the rule lookup is correlated in SQL to the row's Global/channel scope, so unrelated-channel rules are never loaded or bound into parameters and a concurrent first insert, hide/unhide or expiry cannot split `max_id` from the page. On a `hidden_relay_users` outage the read re-runs fail-closed with every relay identity masked while native chat still reads. For scoped filters (`channel_user_id`, `stream_id`, `user_id`, `anon_id`, `username`), `max_id` is an opaque raw high-water boundary: the highest matching id for that exact filter and `types`, ignoring visibility and relay masking (`null` only when no raw row matches). It is monotonic across cold starts, hide/unhide, expiry, filtering and soft deletion, and fully masked pages still answer a numeric continuation; only the numeric id is revealed, never hidden content or handles. A point read (`id=`) is not a continuation: `max_id` is the id only when that row is visible, else `null`. Reads stay within a constant, small number of SQL calls regardless of hidden history. Rows carry `metadata` as sanitized server-derived eligibility provenance only (`bot`/`source`/`opted_out`/`system`/`deleted`/`hidden`/`filtered`/`expired`/`owner`; raw stored metadata, IDs and tokens are never returned) plus `is_deleted`, `is_filtered` and `auto_delete_at`. |
| `GET /internal/chat/dm/block-state?a&b` | `chat.messages.read` | `{blocked}`: true when either user blocked the other, in Chat's `dm_blocks` or as a Network platform block (`server/chat/dm.js` `isBlockedEither`, the check the DM and call routes use). `a` and `b` are positive Live user ids and must differ; Live asks this before sending a call invite. |
| `POST /internal/chat/dm/peers` | `chat.dm.peers.read` | `{subject, candidates}` (subjects, at most 100) → `chat.dm-peers-result@1` `{subject, peers}`: the candidates that share a direct or group conversation with `subject`. Subjects only, never a message or a name. Network's presence privacy rule uses it ("people they follow or have a DM with"). This one route answers the contract shape, without the wrapper `ok`. |
| `GET /internal/chat/timeline` | `chat.analysis.read` | `channel_user_id` or `stream_id`, `since`, `until` (default now), `bucket_ms` ≥ 1000 (≤ 10 000 buckets) → `{buckets:[{t,count}],max_id}`; buckets start at `since`, oldest first, empty ones left out. |
| `GET /internal/chat/first-chat?channel_id&identity` | `chat.analysis.read` | `{first}`: true when `identity` (`user:<user_id>`, `anon:<anonId>`, `ext:<prefixed username>`; ≤ 160) has never chatted in the channel — Live's `isFirstChatInChannel`, from `stream_first_chats`. `channel_id` is the channel owner's Live user id (`stream_first_chats.channel_user_id`), not `ctx_channels.id`. A registered identity is `user:<user_id>`, the numeric Live user id and **never** the username: Live's own `user:${line.username}` key would read `first:true` forever, so its welcome check must pass `user:${line.user_id}`. |
| `GET /internal/chat/first-chats?since&until` | `chat.analysis.read` | `{firsts, channel_firsts}`: people whose **earliest** `stream_first_chats.first_chat_at` across every channel falls in `[since, until)` (epoch ms; `until` defaults to now; at most 400 days) — first-time chatters, network-wide (Live's Happening Now, 12-16). Someone who has chatted for months and finds a new channel in the window is not a first. `channel_firsts` is the raw row count in the window (first chats in a channel, new channels for old hands included). Banned signed-in chatters are left out via the `ctx_users` projection; Chat holds no test-account flag, so test accounts are counted. |
| `GET /internal/chat/moderation/pending-ip?channel_id` | `chat.moderation.queue.read` | `{pending_ip}`: the channel's pending rows, oldest first (`limit` ≤ 500, default 50). |
| `GET /internal/chat/moderation/relay-users?channel_id` | `chat.moderation.queue.read` | `{relay_users}`: hidden or banned relay names on the channel or everywhere, newest first, with `created_by_username` (`limit` ≤ 500, default 100). |
| `GET /internal/chat/moderation/relay-users/:id` | `chat.moderation.queue.read` | `{relay_user}`, null when unknown. |
| `GET /internal/chat/moderation/tts-override?identity_key` | `chat.moderation.queue.read` | `{tts_override}` (key trimmed and lowercased), null when none. |
| `GET /internal/chat/sounds?channel_owner_id` (also `/sounds/count`) | `chat.sounds.read` | `{count}` of the channel's sounds. |
| `GET /internal/chat/sounds?pending_asset=1` | `chat.sounds.read` | `{sounds}` not yet on Media (`media_asset_id` null), by id; optional `channel_owner_id`, `after_id`, `limit` ≤ 500 (default 100). |
| `GET /internal/chat/sounds/by-command?channel_id&command` | `chat.sounds.read` | `{sound}`: the approved (`is_approved=1`) channel sound `command` plays, one at random when several match, or 404 — Live's `getChannelSoundByCommand`. `command` is trimmed, lowercased and has leading `!` stripped (≤ 120); `channel_id` is the channel owner's Live user id (`channel_sounds.channel_owner_id`); same projection as `/sounds`. |
| `POST /internal/chat/sounds/asset` | `chat.sounds.write` | `{id,media_url,media_asset_id}` records Live's upload (`migrations/0004_channel_sound_media.sql`); repeating it is a 200 no-op; an unknown sound is 404. For a sound Chat has no Media asset for, Live's own asset columns stay as its asset sync left them (the read mirror that used to preserve them was retired on 2026-10-05). |
| `POST /internal/chat/translations` | `chat.translation.read` (proposed, `docs/capabilities-proposal/chat.translation.read.json`) | `{lang, ids}` (a language code, 1 to 50 message ids) → `{lang, translations: [{id, text}]}`: the same answer a reader's page gets from `POST /api/chat/translations` (`server/chat/reader-translate.js`), for OpenRestream sending a line on in the language the streamer picked for a platform. Only the lines whose words change; a line left out goes as it was said. Only lines everybody sees; a kept translation only while the streamer's `reader_translation` is on. 503 until `CHAT_READER_TRANSLATION=1`. |

### Per-ticket conversation (OpenVibe.Help)

OpenVibe.Help reads and answers a ticket through one conversation per (ticket id, calling
service), guarded by `chat.ticket.write` (`server/chat/internal-tickets.js`,
`chat.ticket-conversation@1`, openvibe-contracts 0.103.0; the tables are
`migrations/0007_ticket_conversations.sql`). The calling service is the service token's principal
(`svc:help` → `help`): two services on one ticket get two conversations and a service can only
ever read or write its own — an app, node or agent token is refused. Bodies are the author's plain
text (1–6000 characters, not blank), stored and answered as sent and never rendered as HTML. The
contract has no idempotency key, so a retried POST appends another message; `created_at` is the
author's clock and Chat orders by its own message id (newest first by default, `after_id` pages
oldest first).

| Route | Capability | Request and result |
| --- | --- | --- |
| `POST /internal/chat/tickets/:ticket_id/messages` | `chat.ticket.write` | `{author_kind:'person'\|'agent'\|'staff', author, body, created_at}` with `author` the author's subject (≤ 200) and `created_at` an RFC 3339 date-time; creates the (ticket, service) conversation on first use and appends the message. Returns `{ok:true, ticket_id, service, message:{author_kind, author, body, created_at}}` (the contract's conversation shape). |
| `GET /internal/chat/tickets/:ticket_id` | `chat.ticket.write` | The calling service's own conversation, paged: `{ok:true, ticket_id, service, created_at, messages:[{id, author_kind, author, body, created_at}], max_id}`; `after_id` (oldest first), `before_id` (newest first, the default), `limit` ≤ 500 (default 100); `max_id` is the conversation's newest message id. A service with no conversation for the ticket gets 404 — another service's is never readable. |

`/internal/chat/events` is a narrow transient event ingress, not a generic ChatServer call.
`live.release.deployed` continues through OpenVibe.Events; there is no deploy-notice endpoint.
An `alert` targets its `streamerId` channel; a `channel-sound` targets its `streamId` stream.
`media_queue_update` (`state` object) and `media_now_playing` (`request` object or null) target
`owner-streams` (the media owner's live streams). `redemption` (`username`, `reward_title`, numeric
`cost`) targets a `stream`. The retired types `voice-channels`, `vc-call-invite`,
`vc-call-response` and `vibe-coding` are refused (400), and so is a `user` target: Chat's own call
server pushes the call frames, and Chat's feeds (`server/feeds/`) send vibe-coding steps after their
own cleaning and delay, so Live sends none of them. The news card
(Live `news-service`) is a `chat` frame with `message_type: 'news'` and only `username`,
`message`, `timestamp`, and optional `url` (≤ 500 characters), `news_source`,
`source_platform: 'news'` and `system` (boolean); it targets a `stream` and is never
saved.

The `overlay-alert` frame is the overlay alert feed: the typed moment a streamer's OBS overlay
shows ("X followed", "X tipped 5 Vibes: message", "X subscribed", "X raided with 12 viewers",
"Goal reached"). Its shape is closed — `kind` (`follow`, `tip`, `sub`, `raid`, `goal`), `id`
(unique per moment, ≤ 160 characters of `A-Za-z0-9:._-`), `at` (a date-time), `who`
(`{name, avatar}` or null), `amount` (`{value, unit}` with the unit `vibes`, `usd` or `viewers`,
or null) and `text` (the tipper's words, ≤ 200 characters, or null) — and it targets the
`channel` the moment belongs to. Chat moderates those words the way a chat line is moderated
(the blocked-word filter censors them, the channel's own filters drop them) and broadcasts the
frame to that channel's room. Nothing is persisted, nothing reaches the global room, and the
frame carries no account, no email and no internals.

The `element-state` frame is an element's state after a press moved it (Live's Elements,
`server/elements/press.js`); the Viewer Deck on the channel page redraws the element's state line
from it. The frame is `type` plus exactly the public `live.element.state@1` payload
(openvibe-contracts): `channel` (`{username, display_name}`), `element_id`, `revision`, `values`
and `updated_at`, all required, nothing else. `values` is the element's own store as
`ui.element-state@1` bounds it: at most 32 lower-case keys, each a boolean, a number, a string of
200 characters or a list of 64 of those, never an object, so no account or other nested data can
ride along. That contract is the frame's bound instead of the 16 KB cap the other frames keep: an
ordinary store (a wheel of 64 long entries) is well over 16 KB, and the largest one the contract
admits is about 2.4 MB of JSON, so `POST /internal/chat/events` reads up to 2,500 KB, and only after
the caller's service token checked (every other internal chat route reads 64 KB). A larger body is
answered 413.

It targets the element's `channel`, and Chat checks that the channel the frame names is the target's
(letter case aside): another channel's name, or a channel Chat does not know, is refused. Chat
broadcasts it to that channel's room and saves nothing. The deck listens only while the channel is
live: it opens `/ws/chat?stream=<id>` with no token and joins with `{ type: 'join', streamId,
channel }`; offline it shows the state its element list answered.

A deck refresh replaces its whole element list, and a list read just before a press committed can
answer after that press's frame, an older revision over a newer one; the refresh then closes the deck's
socket and opens a new one. Chat hands that new socket the frames its channel's room had in the last
15 seconds, the newest revision of each element (`server/chat/element-states.js`), and the deck, which
takes a frame whose revision is not below its own, ends on the newer state. The replay goes out after
whatever the socket already has pending is written, one frame after another, so megabytes of other
elements' frames delay it instead of dropping it, and the socket never holds more than one of them
unwritten.

Chat cannot know whether the streamer has since turned an element off, removed it or closed the deck
(that is Live's), so the replay covers only the reconnect and keeps nothing that could outlive the
element's publication for long: past the 15 seconds the deck's own next list is the answer. A
channel's frames are also forgotten at once when Live invalidates the channel or its owner
(`POST /internal/chat/invalidate` with `user` or `channel`; the frame names the channel) and when the
owner's account is erased, and only a socket joining the channel's live stream gets them (the deck
listens only while the channel is live). Revisions only go up: the highest revision of each element is
kept (a number, no values) after its frame expired, so a late, lower revision is never handed over as
the newest. At most 2,000 frames and 32 MB, the least recently changed dropped first; nothing is saved
and a restart forgets it. A deck whose replay is empty (a restart, the window passed) keeps the list it
read until its next refresh; drawing the higher of the revision it holds and the list's is the deck's
own (Live `public/js/viewer-deck.js` `load()`).

Before Live repoints, the separate **OpenVibe.Contracts** repository must register
`chat.event.publish`, `chat.moderation.write`, and `chat.cache.invalidate` and add them to
`manifests/services/chat.json`. Network's `principal_grants` and `DEFAULT_GRANTS` must grant
`live chat.event.publish openvibe.chat`, `live chat.moderation.write openvibe.chat`, and
`live chat.cache.invalidate openvibe.chat`. Keep the Live grants for `chat.message.send`
(`messages`), `chat.presence.read` (`/internal/chat/presence`) and `chat.live_bridge.write` (the call
hooks at `/internal/calls/stream-channel`): the bridge is gone, but each still guards a route. For
the read API above, Network's `DEFAULT_GRANTS` must add `live chat.stats.read openvibe.chat`,
`live chat.messages.read openvibe.chat`, `live chat.analysis.read openvibe.chat`,
`live chat.moderation.queue.read openvibe.chat`, `live chat.sounds.read openvibe.chat` and
`live chat.sounds.write openvibe.chat`. The
`GET /internal/chat/dm/block-state` route must also be added to `chat.messages.read`'s `implementedBy`
route list in OpenVibe.Contracts (a Contracts follow-up; the capability and Live's grant are already in
place). Chat's local proposals are in `docs/capabilities-proposal/`. The three plan-T3 reads added for Live's home
series, its welcome check and its robot channel sounds use those same capabilities but add result
schemas `chat.site-daily-result@1`, `chat.first-chat-result@1` and `chat.sound-result@1`, which
land in openvibe-contracts 0.103.0, now pinned.

Live J2 (done: Live #20/#21) replaced its bridge writer with a typed client: repoint message producers and persisted DMs
to `messages` (with `role`/`profile_color` etc. in `frame`), card, sound, media-queue, redemption
and vibe-coding producers to `events`, the call invite/response `sendDm` calls to `events` with a
`user` target, moderation writes and disconnects to
`moderation`, cache hints to `invalidate`, and presence reads to `/internal/chat/presence`.
Await the real message id; use one stable key per operation. Live J4b moves arena-command replies
into the Chat-effects response; Chat sends each returned reply to the socket that ran the command.
For deploy notices, Live publishes `live.release.deployed` through Events. If Events outbox
initialization fails, Live must leave `deploy_last_announced` unchanged so the next boot retries.

### Repair an already stale Chat name projection (D27)

Run once as the Chat service account with the deployed Chat environment, while username changes are off.
Use only the Chat runtime database connection; the script never runs migrations or writes to Live or
Network. It joins existing Chat rows to Live's current names by both Live user ID and immutable subject.

1. Preview: `node scripts/reconcile-chat-user-names.js` (counts only; no writes).
2. Apply: `node scripts/reconcile-chat-user-names.js --apply`. Only the name columns and their Network revision change;
   unmatched identities and rows changed concurrently are skipped, and chat history is untouched.
3. Preview again and verify zero stale rows. Investigate unresolved or concurrent rows before enabling changes.
   On a lookup failure, rerun; already applied names are skipped. Rejoin to refresh connections that predate this repair.

A Live user-ID invalidation now forces a targeted refresh for both existing and new projections.
Future renames use that normal delivery path, including updating already connected matching sockets.

The Live service should publish the signed `identity_revision` before rollout. Chat accepts older Live
responses for rows that have never had a revision. Once a revision is stored, missing, equal, or older
revisions cannot overwrite the name pair, even if a full sync completes after an exact lookup.
Keep username changes off until both services have shipped and existing-tab and next-join checks pass.


### Message scope for moderator deletion

`GET /internal/chat/moderation/message-scope?id=<positive id>` is loopback-only and requires the direct `svc:live` principal with
`chat.moderation.write`. Its private, non-cached response contains only `scope: { id, stream_id, channel_user_id }` for an
existing non-deleted row, including filtered, expired and relay-hidden messages. The last two fields may be null;
a missing or deleted row is `scope: null`. Live must authorize a moderator against this stored scope, not the caller’s
requested stream, before sending the existing delete action. The regular messages page and exact-ID read still return
no hidden content. The usual `message_delete` audit log can omit its target; Chat resolves the author from the stored row
using the log’s `details.message_id` without returning it in the scope response.

Deploy the corresponding Live lookup with these visibility changes. Older Live builds use the ordinary exact-ID message
read as their delete precheck and cannot moderate hidden rows through that path.

## AI viewer style (Live-only)

- `GET /internal/chat/viewer-style/messages` requires the direct `svc:live` service plus `chat.messages.read`. Use positive `stream_id` and `channel_user_id`, with optional `limit` at most 500.
- Live verifies current public publication and creator consent before and after reading. Chat checks the same active stream, current author preferences, text, and relay visibility in a single database snapshot. No person settings, consent decisions, raw metadata, or excluded message content leave Chat. The response is private and not cached.
- Default off: enable `OV_CHAT_VIEWER_STYLE_READS=1` only after #988’s filter writers are deployed. Ordinary history, exact-id moderation and existing client responses are unchanged.


## Live viewer-realism cohorts (off by default)

The loopback-only GET `/internal/chat/viewer-realism/cohorts` is for a direct Live service
principal with the existing `chat.messages.read` grant, not a person-delegated request.
Set `OV_CHAT_VIEWER_REALISM_READS=1` only after the consuming Live path checks its authoritative
current **public** broadcast and AI-derivation permission immediately before requesting, and again
before any use. Chat's context projection does not own publication or broadcaster AI consent.

Pass `stream_id`, `channel_user_id`, and the exact broadcast `started_at_ms` (UTC epoch ms).
`limit` defaults to 100 and may be 1–500 per cohort. Chat checks the matched current mirrored
broadcast (404 for unknown, mismatched or ended, 503 for stale or unavailable). A single database
snapshot returns `{ok, stream_id, channel_user_id, started_at_ms, humans, bots}`. Each list is newest
first, at most the requested limit, and only contains messages within the last five minutes of that
broadcast. Blank or unclassifiable rows do not fill the cap. Successful empty lists are distinct
from errors. All responses are private/no-store; never substitute general history or a cached result.

Eligibility uses the current Chat preference, forget boundary, deletion, moderation, expiry and
relay hide policies. A bot needs both an ambient/clone marker and the corresponding delivered
Live ingress receipt for that message and broadcast. A matching username, assistant line, legacy
source marker alone or pending receipt is not proof. Rows send only text and the context needed for
Live to anonymize and compare them; never send the preference, the ingress receipt, unrelated
metadata or account/anonymous IDs. This route does not enable scoring or model calls.
