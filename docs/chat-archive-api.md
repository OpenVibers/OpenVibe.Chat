# Public chat archive API

When `CHAT_ARCHIVE_PAGES` is enabled, the four `GET /api/v1/archive` reads use the same public visibility, removal and opt-out rules as the website. Responses are not cached.

- By default, HTTP list and search include Global and public rooms. Separately collected relay logs require an explicit relay scope on those two endpoints until an SDK release includes relay support (OpenVibe.SDK #369). The person API and `/logs` website still include public relay history as well as OpenVibe messages. A bare `roomSlug` names a standalone room; `serverSlug` and `channelSlug` name a public server channel. A Live username (`channel`) is not a room slug. Live stream-channel reads are unavailable and return an explicit error; they never fall back to Global.
- `scope=relay` selects only rows from the external log, not relayed messages shown in OpenVibe Global chat. To limit to one external channel, supply `scope=relay`, `platform` and `relayChannel`. Relay scope cannot be mixed with room/Live channel filters. An example: `/api/v1/archive/search?q=hello&scope=relay&platform=rs&relayChannel=robot-1`.
- Relay log messages have `l…` refs, `source: "log"`, `scope: "relay"` and a `relayChannel` object. The same ref opens `/logs/m/l…` or `/api/v1/archive/messages/l…`. Known person results include `counts.relay`; unknown results keep their existing empty, identity-free shape.
- Anonymous reads have a 60-per-minute per-address limit. A signed-in Network user gets the existing per-person archive read budget. Ordinary Live bot tokens (including the standard `chat` and `read` scopes) use the anonymous tier: Live does not issue the separate archive capability to those tokens today. A token does not change which messages are public.

The HTTP responses match Contracts 0.479.0. Its published request metadata still needs the relay search fields and `l…` path ref added; the released SDK helpers without #369 also reject explicit relay scope and `l…` refs, and their MCP tool doesn't forward the relay channel filter. Use direct HTTP for those calls (including opening relay refs from person results) until the helpers catch up.

## Relay name claims (not enabled)

The public archive flag does not open `GET /api/v1/archive/claims` or `POST /api/v1/archive/claims`. Both return 404/no-store in this release. Do not mount their private service until Chat #945 has landed and deployed with atomic issue/proof, stable provider identity, and account export and erasure. Enablement is a separate rollout and requires working shared Valkey. This PR stays stacked on `m2-chat-relay-claims-1` (#945); do not flatten or retarget it before #945 lands.

When reviewed and enabled, these endpoints require an eligible signed-in Network person via session cookie or bearer. Public archive API grants and Dock credentials do not authorize claims. Issuance takes only string `platform` and `name` fields, accepts the supported platform names/aliases, and limits the name to 80 characters. It allows at most 20 submissions per person in a one-hour window counted by all workers together, with no local fallback on a shared-store outage. Proof remains on its separate ingest path.
