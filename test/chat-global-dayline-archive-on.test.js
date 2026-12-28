'use strict';
// Archive on (the default): every reader opens /logs, so every reader is offered Full day.
require('./chat-global-dayline-links').runDaylineLinks('chat-global-dayline-archive-on', {
    mode: null,
    expect: { guest: true, plain: true, staff: true, bannedStaff: true },
});
