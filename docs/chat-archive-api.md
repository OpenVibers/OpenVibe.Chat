# Public chat archive API

When `CHAT_ARCHIVE_PAGES` is enabled, the four `GET /api/v1/archive` reads use the same public visibility and opt-out rules as the website. Responses are not cached.

- Lists and search support Global and public rooms. A bare `roomSlug` names a standalone room; `serverSlug` and `channelSlug` name a public server channel. A Live username (`channel`) is not a room slug. Live stream-channel reads are unavailable and return an explicit error; they never fall back to Global.
- The pinned v1 API returns Global chat and room refs (`c…` and `r…`), including relayed messages shown in OpenVibe Global chat. The separately collected external relay log remains on `/logs/relay` and its website permalinks; v1 does not return external-log refs or count them in v1 person totals.
- Anonymous reads have a 60-per-minute per-address limit. A signed-in Network user gets the existing per-person archive read budget. Ordinary Live bot tokens (including the standard `chat` and `read` scopes) use the anonymous tier: Live does not issue the separate archive capability to those tokens today. A token does not change which messages are public.

Before adding external relay rows to the API, wait for [Contracts #540](https://github.com/OpenVibers/OpenVibe.Contracts/pull/540) to ship and verify that the released 0.479.0 archive installs from the lockfile. Pin the release in a follow-up, then validate all four responses and round-trip an external relay permalink through the SDK. Existing `/logs` relay pages do not depend on that release.
