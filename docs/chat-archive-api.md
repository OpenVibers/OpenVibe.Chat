# Public chat archive API

When `CHAT_ARCHIVE_PAGES` is enabled, the four `GET /api/v1/archive` reads use the same public visibility, removal and opt-out rules as the website. Responses are not cached.

- Lists and search include Global, public rooms, and the separately collected public relay log unless scoped down. A bare `roomSlug` names a standalone room; `serverSlug` and `channelSlug` name a public server channel. A Live username (`channel`) is not a room slug. Live stream-channel reads are unavailable and return an explicit error; they never fall back to Global.
- `scope=relay` selects only rows from the external log, not relayed messages shown in OpenVibe Global chat. To limit to one external channel, supply `scope=relay`, `platform` and `relayChannel`. Relay scope cannot be mixed with room/Live channel filters. An example: `/api/v1/archive/search?q=hello&scope=relay&platform=rs&relayChannel=robot-1`.
- Relay log messages have `l…` refs, `source: "log"`, `scope: "relay"` and a `relayChannel` object. The same ref opens `/logs/m/l…` or `/api/v1/archive/messages/l…`. Known person results include `counts.relay`; unknown results keep their existing empty, identity-free shape.
- Anonymous reads have a 60-per-minute per-address limit. A signed-in Network user gets the existing per-person archive read budget. Ordinary Live bot tokens (including the standard `chat` and `read` scopes) use the anonymous tier: Live does not issue the separate archive capability to those tokens today. A token does not change which messages are public.

The HTTP responses match Contracts 0.479.0. Its published request metadata still needs the relay search fields and `l…` path ref added; current SDK helpers also reject explicit relay scope and `l…` refs, and the MCP tool doesn't forward the relay channel filter. Use direct HTTP for those calls until the request schemas and helpers catch up.
