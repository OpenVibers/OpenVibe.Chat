'use strict';
// CHAT_ARCHIVE_PAGES=staff: only a signed-in, unbanned account with staff.moderation.logs opens /logs, so only it is
// offered Full day; a guest, an ordinary account and a banned staff account are not.
require('./chat-global-dayline-links').runDaylineLinks('chat-global-dayline-archive-staff', {
    mode: 'staff',
    expect: { guest: false, plain: false, staff: true, bannedStaff: false },
});
