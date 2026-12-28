'use strict';
// CHAT_ARCHIVE_PAGES=0: /logs is not mounted, so nobody is offered Full day (it would be a 404).
require('./chat-global-dayline-links').runDaylineLinks('chat-global-dayline-archive-off', {
    mode: '0',
    expect: { guest: false, plain: false, staff: false, bannedStaff: false },
});
