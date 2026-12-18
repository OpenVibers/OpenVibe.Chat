# Canonical broadcast cards: storage foundation

This is a local Chat reducer only. It does not receive Events, change ordinary Chat ingress, create Chat messages, render cards, or notify anyone. Do not bind it to a public route. The later adapter must prove the Media object, authorized destination, committed revision, underlying lifecycle, a separately monotone current privacy revision, and source event before calling it. Read-time Media and Chat authorization, moderation, and eligibility still apply. A SAVED projection requires the verified canonical End and an available eligible public recording; merely receiving a part or a VOD-ready event is not proof.

The unique row key is `(med_ object, live|saved, global|channel, immutable usr_ channel subject)`. Global has no subject. A card retains its projection ID across changes. An authoritative committed event may affect multiple destinations and phases independently. The event receipt is scoped to the projection and contains only the revision and digest, not the old display. It must use immutable facts at the cited revisions: do not pair an old event ID with a newer mutable read. A new checked ACL decision needs its own stable operation ID.

| Input | Result |
| --- | --- |
| First eligible facts or first hidden marker | `created` |
| Higher revision, same row | `advanced`; `changed` says whether visible facts changed |
| New event at the same revision with identical normalized facts | `unchanged` |
| Older newly seen event | `stale` |
| Identical known event, even after a later update | `replayed`, referencing only the current head |
| Reused event with different facts/revision, incompatible equal revision, or reopening an ended LIVE | `conflict` with an explicit reason |

Creation, row locking, revision application and receipt commit share a transaction. Invalid, stale or conflicting facts cannot replace display text or the row ID. Security barriers are independent: a current privacy tombstone can remove visible text without a new Media revision, and an older trusted End still latches terminal and hides any inconsistent live body. A hidden state has null display; it can restore eligible content only at a strictly newer verified privacy revision, with nonstale Media evidence and no terminal reopen. Even when the outcome is stale or conflict, honor a returned security suppression (changed/terminalLearned). Write the tombstone rather than deleting the row while older events may replay. The reducer carries a canonical thumbnail object ID only. It accepts no watch URLs, raw storage paths, moderation detail, or private data. Routing and display escaping belong to the authorized read/presentation adapter.

Migration 0093 only adds empty tables. Older Chat and ordinary Chat writers do not use them. Keep the old delivery path active by itself until Media authority, existing receipt reconciliation, authorized in-place updates, and resume/quiet behavior are ready; do not run two writers. No backfill or new side effects are in this slice.

## Release gates

- Before deploying migration 0093, confirm the Chat migration ledger against the branch and ensure 0093 is unused. Do not apply a renumbered migration after another migration has taken its number.
- Before exposing cards, require mounted Media authority (canonical broadcast and part membership, committed revision, current privacy decision and eligible canonical saved asset). Do not substitute Live's numeric part ID, stale event payload, handle or generic Chat ingress.
- Reconcile the existing legacy announcements to Chat message IDs without sending anything. Once ownership is known, use a coordinated cutover that disables legacy per-part posting when the canonical writer goes on. Prove read-time authorization, versioned replacement in browser and embedded clients, rollback, and user-hidden quiet resume on the disposable stack. Shipping this migration alone is not a GO for any flag.
