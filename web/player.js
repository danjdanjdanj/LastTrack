// Web playback for the host page: Apple's MusicKit on the web plays one full song at a
// time in the browser, for a host signed in with an Apple Music subscription.
//
// The developer token comes from the catalog-search Edge Function (short-lived and
// locked to the website's origin). The queue only ever holds the current song and
// Apple's "autoplay" (similar songs after the queue ends) is switched off, so nothing
// plays after a song finishes until the host presses Play next.

const MUSICKIT_SRC = 'https://js-cdn.music.apple.com/musickit/v3/musickit.js';

export class WebMusicPlayer {
  constructor(sb) {
    this.sb = sb;
    this.music = null;
    this.ready = null;
    this.handlers = { ended: [], state: [], error: [] };
    this.currentId = null;
  }

  on(event, fn) { this.handlers[event].push(fn); }
  emit(event, ...args) { for (const fn of this.handlers[event]) fn(...args); }

  // Load and configure MusicKit once.
  load() {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      if (!window.MusicKit) {
        await new Promise((resolve, reject) => {
          document.addEventListener('musickitloaded', resolve, { once: true });
          const s = document.createElement('script');
          s.src = MUSICKIT_SRC;
          s.async = true;
          s.onerror = () => reject(new Error('musickit_load_failed'));
          document.head.appendChild(s);
        });
      }
      const { data, error } = await this.sb.functions.invoke('catalog-search', { body: { action: 'player-token' } });
      if (error || !data?.token) throw new Error('player_token_failed');
      const configured = await window.MusicKit.configure({
        developerToken: data.token,
        app: { name: 'Last Track', build: '1.0' },
        storefrontId: data.storefront || 'au',
      });
      this.music = configured || window.MusicKit.getInstance();
      try { this.music.autoplayEnabled = false; } catch { /* older builds */ }
      const S = window.MusicKit.PlaybackStates || {};
      this.music.addEventListener('playbackStateDidChange', (e) => {
        const st = e?.state ?? this.music.playbackState;
        if (st === S.ended || st === S.completed) {
          if (this.currentId) this.emit('ended', this.currentId);
        } else if (st === S.playing) {
          this.emit('state', 'playing');
        } else if (st === S.paused) {
          this.emit('state', 'paused');
        }
      });
      this.music.addEventListener('mediaPlaybackError', (e) => this.emit('error', e));
      return this.music;
    })();
    this.ready.catch(() => { this.ready = null; });
    return this.ready;
  }

  get authorized() { return !!this.music?.isAuthorized; }
  get playing() {
    const S = window.MusicKit?.PlaybackStates || {};
    return !!this.music && this.music.playbackState === S.playing;
  }

  async connect() {
    await this.load();
    if (!this.music.isAuthorized) await this.music.authorize();
    return this.music.isAuthorized;
  }

  // Queue exactly one song, jump to startMs (recovery after a reload) and play.
  // Throws a NotAllowedError if the browser wants a fresh tap before audio starts.
  async playSong(songId, startMs = 0, { start = true } = {}) {
    await this.load();
    this.currentId = null; // ignore any "ended" from the previous song
    await this.music.setQueue({ song: String(songId), startPlaying: false });
    try { this.music.autoplayEnabled = false; } catch { /* ignore */ }
    this.currentId = String(songId);
    if (startMs > 2000) await this.music.seekToTime(startMs / 1000);
    if (start) await this.music.play();
  }

  async play() { await this.music?.play(); }
  pause() { this.music?.pause(); }
  stop() { this.currentId = null; try { this.music?.stop(); } catch { /* ignore */ } }
}
