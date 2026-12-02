# TheGodValoi WhatsApp Sticker Bot

## Architecture

- The application uses Node.js ES modules. `src/index.js` starts Baileys and the Express dashboard.
- Baileys connects directly over its WebSocket transport; it does not use a browser or Puppeteer. Pairing credentials live in `auth_info/`.
- WhatsApp socket closures log the status code and server reason without credential data. Transient reconnects use exponential backoff; logged-out, bad-session, forbidden, and multi-device-mismatch statuses stop retrying and require operator action.
- `src/services/userService.js` owns the JSON user database. Its writes are synchronous, atomic (temporary file plus rename), and its file path can be overridden for isolated tests.
- `src/services/mediaService.js` stages incoming media and invokes FFmpeg/ffprobe with `child_process.spawn` (never a shell) to make padded 512x512 WebP and at-most-ten-second mono Opus audio. WebP encoding starts with a fast 10 FPS / quality-50 animated profile, then progressively reduces quality, frame rate, and content scale to stay below 500 KB for animated stickers or 100 KB for static stickers; the final canvas remains 512x512. Opus is encoded at 48 kbps.
- `src/services/stickerService.js` uploads the WebP and Ogg/Opus files through Baileys and relays one sound-sticker message. A runtime protobuf patch preserves the currently undocumented `Message.audioStickerMessage` field 134 and nested `StickerMessage.audioMessage` field 26, and adds the audio media-key domain metadata required by current sound-sticker payloads. The sticker is inherited (not an own protobuf field) so Baileys sets the `mediatype` attribute without serializing a duplicate top-level sticker. The relay includes a random 32-byte `messageContextInfo.messageSecret`; it watches beyond the initial server ACK for a delayed rejection. On an explicit rejection (including ACK 479), a missing ACK, or synchronous upload/relay failure, it logs details and sends a regular sticker instead.
- `src/handlers/messageHandler.js` applies group targeting, per-user serialization, limits, pending image/audio pairing, and signed user-facing replies. A new video received while that user's earlier message is queued or processing is rejected with a wait-and-retry notice instead of being queued for later delivery.
- `src/utils/tempCleaner.js` removes expired pending-media files.
- `src/web/server.js` serves the loopback-only, password-protected Express dashboard and administrative APIs.
- `public/index.html` is the dashboard client. Dashboard access uses HTTP Basic authentication; do not expose the server beyond localhost.

## Business rules

- A user is identified by the sender JID. With Baileys 7, resolve `participantAlt`/`remoteJidAlt` as available and use truthy fallback rather than nullish fallback because optional JIDs can be empty strings. The database records `phone`, `pushName`, `dailyCount`, `lastResetDate`, `totalCreated`, `dailyLimitBonus`, `aspectRatio`, `blocked`, `suspendedUntil`, and `lastSeen`.
- Each user has a base allowance of three sticker creations per local calendar day, plus any dashboard-granted daily bonus, up to 100 total. Counts reset at local midnight and are also checked when a user interacts with the bot.
- Users can set their own sticker crop with `!ratio 1:1`, `!ratio 9:16`, `!ratio 16:9`, `!ratio 4:3`, or `!ratio 3:4`. FFmpeg scales to fill and center-crops the selected viewport to remove letterboxing; that viewport is then centered on the required transparent 512x512 sticker canvas.
- A blocked or currently suspended user cannot submit media for processing. Dashboard reset, limit-increase, suspend, and block/unblock operations notify that user in WhatsApp.
- Private chats can send supported media directly. In groups, process media only when the bot is mentioned or the message replies to the bot.
- Image/audio pairs can arrive in either order. Pending media expires after five minutes and is deleted on completion, expiration, or process shutdown.
- Before FFmpeg starts converting a complete video or image/audio pair, send a signed progress message indicating that media is being processed and compressed.
- Incoming video is limited to `MAX_DURATION_SECONDS` (10 seconds by default) and produces an animated WebP sticker; its first audio stream is extracted when present. Image/audio pairs produce a static WebP.
- Sound-sticker protobuf fields are not declared in the installed Baileys schema and are undocumented/subject to protocol changes. Keep the patch isolated in `StickerService`, test protobuf round-tripping and asynchronous ACK rejection after an initial server ACK, and retain the regular-sticker fallback. Do not send the sticker and audio as separate messages as the primary path.
- Video and audio encodes start timestamps at zero, cap both tracks to `MAX_DURATION_SECONDS`, and produce mono 48 kHz Ogg/Opus audio. The WebP track is padded to 512x512 at no more than 15 FPS.
- Every bot-authored textual WhatsApp response is signed with `TheGodValoi`.

## Development and safety

- Copy `.env.example` to `.env`, set a strong `DASHBOARD_PASSWORD`, and ensure FFmpeg and ffprobe are installed and on `PATH` (or configure their executable paths).
- Keep credentials, `auth_info/`, the live JSON database, and temporary media out of version control.
- Do not add unsolicited/bulk messaging. The bot only replies to users who interact with it; dashboard actions notify only the affected user.
- Use `npm test` for service tests. Tests must use temporary JSON paths and must never mutate `data/database.json`.
- Validate input at the HTTP boundary, surface failures, and preserve atomic JSON writes.
