# Spoken lines continue with the device voice

When Exchange answers `ai.allowance_spent`, Chat persists a pause per person until the reset AI sends back (`retry_at`, else `Retry-After`, else the next UTC midnight). A person's lines that arrive while one of theirs is with Exchange wait for its answer, at most five seconds, so a hung request holds nobody's next line. A pause that cannot be read does not cost the paid voice; one that cannot be saved is kept in memory. Subsequent lines carry a browser-voice instruction without another Exchange request. The first refusal carries a quiet notice; account export/deletion includes the pause. Other speech failures retain the existing local fallback.

Machine and companion endpoints, and the channel's robot speaker, keep an audio file made in the voice's local stand-in when the allowance is paused; they do not make a second Exchange request.

Vibe switches the current and following lines to the device voice, remembers the pause per signed-in person across reopening, and displays one quiet explanation while OpenVibe voices are picked. Live consumes the streamed browser-voice instruction in its companion PR. Deploy Live before enabling this producer change so every streamed line has a consumer; AI's allowance response and Network's frame-speech change must also be live.
