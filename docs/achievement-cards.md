# Achievement cards

Global shows one Quest achievement card per person and UTC hour. Later completions update the same persisted announcement and retain its Community reply reference. History and live updates use Shared's achievement renderer. A live update that arrives while a reconnect is still reading history waits for that read, so an older copy of the card cannot replace it. Release Contracts and Shared and pin them first, then deploy after Community/Network are ready. Apply migrations/0152_quest_announcement.sql before starting. No OAuth grants are added.
