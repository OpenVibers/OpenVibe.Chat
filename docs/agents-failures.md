# Spoken lines continue with the device voice

When Exchange answers `ai.allowance_spent`, Chat persists a pause per person until the next UTC day and serializes concurrent paid speech requests. Subsequent lines carry a browser-voice instruction without another Exchange request. The first refusal carries a quiet notice; account export/deletion includes the pause. Other speech failures retain the existing local fallback.

Machine and companion endpoints keep their audio-file response using the existing local server voice when the allowance is paused; they do not make a second Exchange request.

Vibe switches the current and following lines to the device voice, remembers the pause per signed-in person across reopening, and displays one quiet explanation. Live consumes the streamed browser-voice instruction in its companion PR. Deploy Live before enabling this producer change so every streamed line has a consumer; AI's allowance response and Network's frame-speech change must also be live.
