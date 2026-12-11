# TheGodValoi WhatsApp Sticker Bot

## Architecture

- The application uses Node.js ES modules. `src/index.js` starts Baileys and the Express dashboard.
- Baileys connects directly over its WebSocket transport; it does not use a browser or Puppeteer. Pairing credentials live in `auth_info/`.
- WhatsApp socket closures log the status code and server reason without credential data. Transient reconnects use exponential backoff; logged-out, bad-session, forbidden, and multi-device-mismatch statuses stop retrying and require operator action.
- `src/services/userService.js` owns the JSON user database. Its writes are synchronous, atomic (temporary file plus rename), and its file path can be overridden for isolated tests. Payment and pending-claim records share the database without being treated as user records.
- `src/services/paymentService.js` parses incoming M-Pesa/e-Mola receipts, deduplicates transaction IDs, and coordinates 7-day subscriptions, prepaid MZN balances, and pending chat claims.
- `src/services/mediaService.js` stages incoming media and invokes FFmpeg/ffprobe with `child_process.spawn` (never a shell) to make padded 512x512 WebP and at-most-ten-second mono Opus audio. WebP encoding starts with a fast 10 FPS / quality-50 animated profile, then progressively reduces quality, frame rate, and content scale to stay below 500 KB for animated stickers or 100 KB for static stickers; the final canvas remains 512x512. Opus is encoded at 48 kbps.
- `src/services/stickerService.js` uploads the WebP and Ogg/Opus files through Baileys and relays one sound-sticker message. A runtime protobuf patch preserves the currently undocumented `Message.audioStickerMessage` field 134 and nested `StickerMessage.audioMessage` field 26, and adds the audio media-key domain metadata required by current sound-sticker payloads. The sticker is inherited (not an own protobuf field) so Baileys sets the `mediatype` attribute without serializing a duplicate top-level sticker. The relay includes a random 32-byte `messageContextInfo.messageSecret`; it watches beyond the initial server ACK for a delayed rejection. On an explicit rejection (including ACK 479), a missing ACK, or synchronous upload/relay failure, it logs details and sends a regular sticker instead.
- `src/handlers/messageHandler.js` routes sticker commands and payment claims, applies per-user serialization and limits, and sends signed user-facing replies. A new sticker request received while that user's earlier request is queued or processing is rejected with a wait-and-retry notice instead of being queued for later delivery.
- `src/utils/tempCleaner.js` removes expired pending-media files.
- `src/web/server.js` serves the password-protected dashboard and the token-protected `POST /webhook/sms`. Only that webhook path is allowed from non-loopback clients; keep the dashboard and administrative APIs local. Log webhook receipt/results without logging the token or raw SMS.
- `public/index.html` and `public/subscriptions.html` are the authenticated dashboard pages.

## Business rules

- A user is identified by the sender JID. With Baileys 7, resolve `participantAlt`/`remoteJidAlt` as available and use truthy fallback rather than nullish fallback because optional JIDs can be empty strings. The database records `phone`, `pushName`, `dailyCount`, `lastResetDate`, `totalCreated`, `dailyLimitBonus`, `aspectRatio`, `blocked`, `suspendedUntil`, `lastSeen`, `subscriptionExpiresAt`, and `subscriptionBalanceMzn`.
- Each user has a base allowance of three sticker creations per local calendar day, plus any dashboard-granted daily bonus, up to 100 total. An active paid subscription allows unlimited sticker creations for seven days. Counts reset at local midnight and are also checked when a user interacts with the bot.
- Send usage instructions on the first accepted non-command message from each user per local calendar day; remain silent for later unrelated messages that day. Keyword-only help is limited to one response per chat every 45 seconds.
- Explain sticker usage on first accepted private interaction of the local day. Only offer a subscription after a private-chat user reaches the daily creation limit. Do not promote subscriptions in groups or proactively to active/new users before they test the bot.
- Read the subscription recipient name and e-Mola/M-Pesa numbers from `.env` and include them in promotion messages; do not commit personal payment details to `.env.example`.
- Sticker generation uses `!s` on a video caption or as a reply to a video; `!sticker` remains a compatibility alias. An explicit sticker command can target a video in a group.
- Users can set their own sticker crop with `!r 1:1`, `!r 9:16`, `!r 16:9`, `!r 4:3`, or `!r 3:4` (`!ratio` remains a compatibility alias). FFmpeg scales to fill and center-crops the selected viewport to remove letterboxing; that viewport is then centered on the required transparent 512x512 sticker canvas.
- A blocked or currently suspended user cannot submit media for processing. Dashboard reset, limit-increase, suspend, and block/unblock operations notify that user in WhatsApp.
- Only a video requested with `!s`/`!sticker` is processed into a sticker; unrelated audio and video messages are ignored. In groups, the explicit command can address the bot, and keyword help is throttled per chat.
- Before FFmpeg starts converting a requested video, send a signed progress message indicating that media is being processed and compressed.
- Incoming video is limited to `MAX_DURATION_SECONDS` (10 seconds by default) and produces an animated WebP sticker; its first audio stream is extracted when present.
- Payment IDs are matched case-insensitively. A valid M-Pesa/e-Mola payment of at least `SUBSCRIPTION_PLAN_PRICE_MZN` (5 MZN in the test configuration) is credited in full to the user's subscription balance.
- Start one 7-day period immediately if no subscription is active; retain the remaining balance and spend one plan price at a time to renew when each period expires. Do not spend the balance of an active subscription early. Show payment amount and remaining balance in chat confirmations and the subscriptions dashboard.
- Chat claims without a matching webhook payment remain pending for five minutes. Persist them atomically, then fulfill a live claim when its SMS arrives and notify the original chat.
- Sound-sticker protobuf fields are not declared in the installed Baileys schema and are undocumented/subject to protocol changes. Keep the patch isolated in `StickerService`, test protobuf round-tripping and asynchronous ACK rejection after an initial server ACK, and retain the regular-sticker fallback. Do not send the sticker and audio as separate messages as the primary path.
- Video and audio encodes start timestamps at zero, cap both tracks to `MAX_DURATION_SECONDS`, and produce mono 48 kHz Ogg/Opus audio. The WebP track is padded to 512x512 at no more than 15 FPS.
- Every bot-authored textual WhatsApp response is signed with `TheGodValoi`.

## Development and safety

- Copy `.env.example` to `.env`, set strong `DASHBOARD_PASSWORD` and `SMS_WEBHOOK_TOKEN` values, and ensure FFmpeg and ffprobe are installed and on `PATH` (or configure their executable paths).
- The Express listener accepts remote traffic only at the token-protected SMS webhook; restrict inbound port 3000 to the Tailscale interface in the host firewall.
- Keep credentials, `auth_info/`, the live JSON database, and temporary media out of version control.
- Do not add unsolicited/bulk messaging. The bot only replies to users who interact with it; dashboard actions notify only the affected user.
- Use `npm test` for service tests. Tests must use temporary JSON paths and must never mutate `data/database.json`.
- Validate input at the HTTP boundary, surface failures, and preserve atomic JSON writes.
