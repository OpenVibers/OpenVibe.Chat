'use strict';
// What openvibe.party tells an agent about itself (openvibe-shared/agent-layer): /.well-known/agent.json. The home page is
// its one public page; a party opens only with its invite link. Every field here is served by this host.
module.exports = {
    id: 'party',
    name: 'OpenVibe.Party',
    purpose: 'Watch together: start a party on any OpenVibe video and everyone watches in step, with the chat beside it.',
    home: 'https://openvibe.party',
    site: 'openvibe.party',
    // No API, no search and no full-text file of its own: llms.txt and the sitemap are the whole map.
    search: false,
    llmsFull: false,
    policy: {
        auth: ['none', 'Network OIDC'],
    },
};
