# LastTrack: architecture and plan

## 1. Shape of the product

1. **Host:** the only person with the iPhone app. Sets songs per player (3, 4 or 5), then categories (default: none), shares a QR code, picks their own songs, watches the lobby (for example "Danya 5/5, Tim 4/5"), presses **GO!** and plays everything through their Apple Music.
2. **Players:** scan the QR code and use a web page. No app and no account. They pick songs secretly, then follow the live dashboard, reveals and result on the same page.
3. **Backend:** Supabase (Postgres, anonymous sign-in, Realtime, one Edge Function for Apple Music search).

## 2. Status

| Part | Status |
|---|---|
| Database schema and server API | Done; 25 tests pass on plain Postgres 16 and on Supabase's Postgres image |
| Player website (`web/`) | Live on GitHub Pages with mock songs; browser tests pass locally and against the hosted project |
| Browser test host (`web/host.html`) | Done; mock playback, no audio, for testing only |
| Apple Music search function | Deployed and verified on the hosted project (real AU catalogue, release year shown); website uses it |
| iOS host app | Not started; needs a Mac (see `docs/IOS_HOST_HANDOFF.md`) |
| Live updates (Realtime) | Verified on the hosted project: full 4-browser game with polling disabled (`web-tests/e2e-live.mjs`) |

## 3. Privacy and fairness rules, and how they're enforced

| Requirement | Mechanism |
|---|---|
| No accounts | Supabase anonymous sign-in. Players' sessions are stored in the browser; the host's session is stored in the iOS Keychain |
| Duplicate songs blocked atomically | Unique index on (room, Apple Music song ID). Tested with 12 simultaneous adds |
| Neutral duplicate message | Server says only `already_selected`; page shows "Already selected. Pick another song." |
| Lobby counts | `submitted_count` per player, lobby only. Nulled the moment the game locks |
| GO needs everyone full | `lock_room` checks every active player has exactly the quota, under a row lock |
| Nobody sees others' picks, host included | All real tables are in a `private` schema that clients cannot reach. `my_nominations` returns the caller's own only |
| One unbiased shuffle, never changed | Fisher–Yates with `gen_random_bytes` and rejection sampling, inside `lock_room`. Chi-square tested |
| Host can't see the future queue | `host_play` returns one song ID, at the moment it starts |
| Nothing leaks over the network | Clients read one whitelisted JSON document per room (RLS: members only). Browser test records every response a player receives and checks that no upcoming song appears before it plays |
| IN/OUT changes only on reveal | Derived from completed tracks; the playing track counts as remaining |
| Winner | Owner of the last track in the locked order, set by the server |
| No skipping | Server rejects "track finished" until the track has nearly played out by the server clock |
| Recovery | `host_play` is idempotent and returns the current track and elapsed time. Pages re-fetch on reconnect, when brought back on screen and every 10s |
| Unplayable songs | Search only offers songs playable in the AU catalogue, so players replace before GO. If one still fails mid-game: retry, then the host marks it unplayable (revealed, counts as played, order unchanged). Approved |

**Categories (optional song rules):**
1. Creating a game asks for songs per player, then categories. The default is **No categories**.
2. Presets: the family's three (sung by an artist who died this year; a cover version; released the year you were born) plus suggestions (Aussie artist, one-hit wonder, movie or TV soundtrack, Christmas song, released this year). Hosts can add their own. Each is required or optional; at most 8.
3. Players tag each of their songs with the categories it covers. One song can cover several. A player shows as done (for example "5/5 ✓") only when every required category is covered; GO needs everyone done.
4. Tags are private like the songs and are revealed with each song, because a "year you were born" tag would hint at the owner.

**Start anyway:** GO is live once 2 players are in. If anyone is unfinished, the host sees who (for example "Kev still has 2/3 songs to go") and can press "Fuck that guy, let's get started" or "Wait for them". Unfinished players sit the game out: shown as SAT OUT, their picks deleted (never shuffled or revealed). At least 2 finished players are needed.

**Cancel game:** the host can cancel at any point. They must type "yes" under "Are you REALLY sure you want to cancel the awesomeness?". Everyone sees "Game cancelled"; songs not yet revealed (including the one interrupted) are deleted and never revealed; played songs stay in the history. Purged 48 hours later.

**Leaderboard:** during play each player shows songs played, e.g. "Tim 3/5" (approved: this reveals how many each has left). Only revealed songs count.

**Host peek:** the host can choose to see the rest of the countdown with owners, after a spoiler warning. It is returned only by `host_peek_upcoming` to the host; it is never in the shared live state, so players can't receive it. This deliberately relaxes the brief's "not even the host" rule, at the host's own choice.

**Website host playback (Boxing Day fallback for the iPhone app):** the host page plays songs in the browser with Apple's MusicKit on the web (`web/player.js`). The host connects Apple Music once (their Apple ID with the subscription). Only the current song is ever queued and Apple's autoplay is off, so nothing plays after a song ends. The reveal happens when the song actually ends; pauses from the lock screen are mirrored to the game clock; a reload offers "Continue playing" from the right point. The developer token comes from `catalog-search` (`action: player-token`), lives 7 days (the host page may be open for days while players pick) and is locked to the website's origin. This relaxes the brief's "no web playback" non-goal, approved for the host page only. Tested with a stand-in for MusicKit (`web-tests/e2e-webplayer.mjs`); real sign-in and audio are tested on a phone.

**Players without a phone:** the host can add a guest by name and pick their songs on the host's device (`host_add_guest`, then the usual nomination RPCs with `p_as`). Guests follow the same rules (quota, duplicates, categories, nothing after GO). The host necessarily sees a guest's songs; nobody else does.

**Auto-play (website host):** the next song starts the moment the previous one ends, in every mode. The now-playing card shows "Before this: #N title, picked by X" so the last reveal isn't missed. On by default; the host can untick "Play songs back to back". This relaxes the brief's "host confirms Play next" rule, at the user's request. Songs are still never skipped: each plays in full and is revealed before the next.

**Skip song (host):** ends the current song early after a confirm; it is revealed with its owner, counts as played and shows as "skipped" (`host_skip_track`). Relaxes the brief's "no skipping" rule, host only, at the user's request.

**When owners are shown:** chosen per game. "20 seconds before it ends" (`near_end`, the default) shows the owner once the host page calls `host_reveal_owner`, which the server only allows within 20 s (plus 3 s grace) of the end; the next song then follows straight on. "As the song starts" (default, like the paper countdown) adds the current song's owner and categories to `now_playing`; "When the song ends" keeps the original suspense. Songs still to come are private either way. Games created before this change keep "when it ends".

**Restart song (host):** `host_restart_track` puts the current song back to 0:00 and plays it again; nothing is revealed or reordered.

**Rejoin (host-approved):** if a player's phone no longer knows their seat, joining shows "This game has started / That name is taken… tap your name". The host sees "<name> wants to rejoin: Let them in / No" pinned on screen; allowing moves the seat to the new session (`rejoin_candidates`, `request_rejoin`, `rejoin_status`, `host_answer_rejoin`). Host approval is required because a seat exposes that player's private picks.

**Countdown:** songs are numbered like a radio countdown. The first song played is #N and the last (the winner's) is Number 1.

**Conventions:**
1. "Tracks left" includes the track currently playing.
2. Missing durations use the average of known durations, and time left shows "≈".

## 4. Apple Music

1. **Catalogue:** Australia (`au`) only.
2. **Host app:** MusicKit `ApplicationMusicPlayer`. The developer token is automatic once the MusicKit App Service is enabled on the App ID, so no key goes in the app. Needs the `audio` background mode. Check `MusicSubscription.current.canPlayCatalogContent` before GO.
3. **Player search:** the website can't use MusicKit on iPhone, so `supabase/functions/catalog-search` calls the Apple Music API (`/v1/catalog/au/search`) with a developer token signed on the server.
   - a. Needs a MusicKit private key (Apple Developer account → Keys).
   - b. Stored as Supabase function secrets: `APPLE_MUSIC_TEAM_ID`, `APPLE_MUSIC_KEY_ID`, `APPLE_MUSIC_PRIVATE_KEY`.
4. **Not yet verified on a device:** AirPlay and Bluetooth routes, Screen Time explicit-content restrictions on the host phone, and long background play.
5. **Terms:** check Apple Music identity guidelines and usage terms before any commercial release.

## 5. Next steps

1. iOS host app on a Mac (handoff brief written).
2. Create the Supabase project, deploy the schema and search function, host `web/` (GitHub Pages is the simplest option), and switch `catalog` to `apple`.
3. Device test with a real Apple Music subscription (section 6).

## 6. Must be tested on real devices

1. Host iPhone with an Apple Music subscription: full game, screen locked, app in background, AirPlay or Bluetooth.
2. Players on iPhone Safari and Android Chrome: join by QR code, search, live updates.
3. Wi-Fi drop on host and players mid-track; host force-quits and relaunches.
4. Host with Screen Time explicit-content restrictions turned on.

## 7. Known limitations

1. Song metadata comes from the player's browser. A tampered page could mislabel only its own song. The order and the owners are unaffected.
2. Finished games and all their data are deleted 48 hours after the last song; games still collecting picks are kept up to 30 days (hourly pg_cron job).
3. Up to 16 players per room.
