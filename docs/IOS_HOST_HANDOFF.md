# Brief: build the LastTrack iOS host app

For a Claude Code session running on a Mac with Xcode 16+. Read `docs/ARCHITECTURE.md` first.

## Scope

Only the host uses the app. Players use the website in `web/`. Build the smallest SwiftUI app (iOS 17+) that does the following:

1. **Create:** nickname; songs per player 3, 4 or 5 (default 5); then **categories**: first option and default "No categories", otherwise tick presets, set each Required or Optional, and add custom ones (same presets as `CATEGORY_PRESETS` in `web/app.js`) → `create_room(p_nickname, p_song_quota, p_categories)` where `p_categories` is `[{"label": "...", "required": true}]`. Then **Show who picked each song**: 20 seconds before it ends (default) / As the song starts / When the song ends → `p_reveal_at: 'near_end' | 'start' | 'end'`; for `near_end` call `host_reveal_owner(p_room_id, p_position)` with 20 s left; with 'start', `now_playing` includes `owner_nickname` and `categories`.
2. **Lobby:**
   - a. Show the game code and a QR code (CoreImage `CIQRCodeGenerator`) for `<WEB_URL>/index.html?code=CODE`.
   - b. Host picks their own songs using MusicKit search (AU storefront), calling `add_nomination` / `remove_nomination` / `my_nominations`, and tags them with `set_nomination_categories` when the game has categories.
   - c. Player list with `submitted_count/song_quota`, for example "Tim 4/5", a tick when `complete` is true (quota met and required categories covered), plus Remove (`remove_participant`).
   - c2. **Add a player without a phone:** name field → `host_add_guest(p_room_id, p_nickname)`; guests have `is_guest: true`. "Pick songs" next to a guest switches the picker to them: pass `p_as: <guest participant id>` to `my_nominations`, `add_nomination`, `remove_nomination` and `set_nomination_categories`. Show "Picking for Tezza" with "Back to my picks".
   - d. **GO!** enabled once there are at least 2 players. If anyone is not `complete`, show who ("Kev still has 2/5 songs to go" or "still has categories to cover") with buttons "Fuck that guy, let's get started" → `lock_room(p_room_id, p_force: true)` and "Wait for them". Unfinished players sit out (status `sat_out`).
   - e. Before GO, check `MusicSubscription.current.canPlayCatalogContent`. If false, explain that the host needs Apple Music.
3. **GO:** `lock_room`, then `host_play` → play the returned `song_id` with `ApplicationMusicPlayer` (queue of exactly one song, shuffle off).
4. **Leaderboard (playing):** each player's `played_count`/`song_quota` with IN/OUT/WINNER/SAT OUT, above the played history, which lists owners and categories (newest first).
4. **Peek (host only, playing):** "Peek at what's coming" → confirm "Are you sure you want to ruin the surprise for yourself?" (Yes, show me / No, keep it a surprise) → `host_peek_upcoming(p_room_id)` returns the remaining songs in order with owner and categories; show as #N … #1, refresh after each song, with a Hide button.
4. **Skip song (playing, paused or failed):** confirm "Skip this song?", stop playback, `host_skip_track(p_room_id, p_position)`; history shows `outcome: "skipped"`.
4. **Auto-play:** start the next song (`host_play`) the moment each one ends, in every mode; show "Before this: …" on the now-playing card. A "Play songs back to back" toggle turns it off.
4. **Restart song:** confirm, `host_restart_track(p_room_id, p_position)`, then play the same song from 0:00.
4. **Rejoin requests (lobby and playing):** show each entry in `rejoin_requests` as "<name> wants to rejoin" with Let them in / No → `host_answer_rejoin(p_room_id, p_request_id, p_allow)`; keep it visible wherever the host has scrolled.
4. **Cancel game (lobby and playing):** a small "Cancel game" button. Confirmation reads "Are you REALLY sure you want to cancel the awesomeness?"; the host must type `yes` (any case) before the red "Cancel the game" button enables; "No, keep playing" backs out. Calls `host_cancel_game(p_room_id)`, stops playback, then shows "Game cancelled" (room `status` = `cancelled`).
4. **Playing:** same dashboard as the website, numbered as a countdown (first song #N, last song Number 1); revealed songs show their categories.
   - a. On natural end of track, call `host_complete_track(position)`, then show the reveal.
   - b. On the reveal screen, a **Play next** button calls `host_play` again.
   - c. Pause and resume call `host_set_paused`. No seek or skip controls.
5. **Failure:**
   - a. On a playback error, call `host_report_failure` and offer **Retry** (`host_play`) or **Mark unplayable** (`host_mark_unplayable`).
6. **Recovery:** on relaunch or return to the foreground, re-read state. If the phase is playing or paused, call `host_play` to get the current track and `elapsed_ms`, and resume playback from that point.
7. **Result:** winner and the full countdown (#N down to Number 1, with owners and categories); **Play again** → `create_rematch`.
   - a. **Save as playlist:** creates an Apple Music playlist in the host's library named "LastTrack countdown, 26 Dec 2026" (today's date, Australian format), songs in play order (#N first, Number 1 last), skipping any marked unplayable. Use MusicKit `MusicLibrary.shared.createPlaylist(name:description:items:)` (iOS 16+); on iOS 15 hide the button. Needs Apple Music authorisation (already granted for playback). Show "Saved to your Apple Music library" on success; if it fails, say so and leave the button to retry.
   - b. **Share the countdown:** share sheet with the same text the website produces (`countdownText` in `web/app.js`).

The server API and JSON shapes are in `supabase/migrations/*.sql`; `web/app.js` is a working reference client for every call, including the test host's mock player.

## Structure

- `GameBackend` protocol: `SupabaseGameBackend` (supabase-swift, anonymous auth, RPC, Realtime on `room_public_state`, polling fallback) and `FakeGameBackend` for previews and UI tests.
- `CatalogService`: `MusicKitCatalog` and `MockCatalog` (same mock songs as `web/catalog.js`).
- `PlaybackService`: `MusicKitPlayback` and `MockPlayback` (a timer), so the full game runs in the Simulator without Apple Music.

## Setup the person must do

1. Apple Developer: create an explicit App ID with the bundle ID; enable the **MusicKit** App Service.
2. Xcode: Signing team; Background Modes → Audio; `NSAppleMusicUsageDescription` in Info.plist.
3. `Secrets.xcconfig` (gitignored): `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `WEB_URL`.

## Done when

1. Unit tests for state mapping and the mock playback loop pass.
2. In the Simulator with `MockPlayback`, a full game against local Supabase (`supabase start`) and three browser players completes.
3. On a physical iPhone with Apple Music, real tracks play in order, including with the screen locked.
