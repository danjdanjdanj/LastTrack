// Apple Music catalogue search for the player website (Australian storefront only), and
// a short-lived, origin-locked developer token for the host page's web player.
//
// The MusicKit private key never leaves the server. Required function secrets:
//   APPLE_MUSIC_TEAM_ID      10-character Apple Developer Team ID
//   APPLE_MUSIC_KEY_ID       10-character MusicKit key ID
//   APPLE_MUSIC_PRIVATE_KEY  contents of the downloaded AuthKey_XXXXXXXXXX.p8 file
//
// Supabase verifies the caller's JWT before this runs (anonymous player sessions count).
// Songs without playParams are not playable in the AU catalogue and are dropped, so a
// player can only ever nominate a track the host's Apple Music can play.

const STOREFRONT = 'au';
const TOKEN_TTL_S = 60 * 60 * 12; // well under Apple's 6-month maximum
// The host page may sit open for days while players pick, so its token lasts a week.
const PLAYER_TOKEN_TTL_S = 60 * 60 * 24 * 7;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// Origins allowed to use the web player token (MusicKit on the web checks this claim).
const PLAYER_ORIGINS = ['https://danjdanjdanj.github.io'];

const cache: Record<string, { token: string; exp: number }> = {};

function b64url(data: ArrayBuffer | Uint8Array | string): string {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function developerToken(origins?: string[]): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const ck = origins ? 'player' : 'api';
  const cached = cache[ck];
  if (cached && cached.exp - (origins ? 60 * 60 * 24 : 300) > now) return cached.token;
  const teamId = Deno.env.get('APPLE_MUSIC_TEAM_ID');
  const keyId = Deno.env.get('APPLE_MUSIC_KEY_ID');
  const pem = Deno.env.get('APPLE_MUSIC_PRIVATE_KEY');
  if (!teamId || !keyId || !pem) throw new Error('apple_music_not_configured');

  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const exp = now + (origins ? PLAYER_TOKEN_TTL_S : TOKEN_TTL_S);
  const unsigned = `${b64url(JSON.stringify({ alg: 'ES256', kid: keyId }))}.${b64url(JSON.stringify({ iss: teamId, iat: now, exp, ...(origins ? { origin: origins } : {}) }))}`;
  // WebCrypto returns the raw r||s signature, which is what JWS ES256 expects.
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(unsigned));
  cache[ck] = { token: `${unsigned}.${b64url(sig)}`, exp };
  return cache[ck].token;
}

type AppleSong = {
  id: string;
  attributes?: {
    name?: string;
    artistName?: string;
    durationInMillis?: number;
    releaseDate?: string;
    artwork?: { url?: string };
    playParams?: unknown;
  };
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'content-type': 'application/json' } });

  try {
    const { term, action } = await req.json().catch(() => ({ term: '' }));
    // The host page's web player (MusicKit on the web) needs a developer token in the
    // browser. This one is short-lived and only valid from the website's own origin;
    // the private key itself never leaves the server.
    if (action === 'player-token') {
      return json({ token: await developerToken(PLAYER_ORIGINS), storefront: STOREFRONT });
    }
    const q = String(term ?? '').trim().slice(0, 100);
    if (!q) return json({ songs: [] });

    const url = new URL(`https://api.music.apple.com/v1/catalog/${STOREFRONT}/search`);
    url.searchParams.set('term', q);
    url.searchParams.set('types', 'songs');
    url.searchParams.set('limit', '25');
    const res = await fetch(url, { headers: { Authorization: `Bearer ${await developerToken()}` } });
    if (!res.ok) return json({ error: 'search_failed' }, 502);

    const body = await res.json();
    const data: AppleSong[] = body?.results?.songs?.data ?? [];
    const songs = data
      .filter((s) => /^\d+$/.test(s.id) && s.attributes?.playParams && s.attributes?.name && s.attributes?.artistName)
      .map((s) => ({
        id: s.id,
        title: s.attributes!.name!,
        artist: s.attributes!.artistName!,
        durationMs: s.attributes!.durationInMillis ?? null,
        // Release year, shown to help with "released the year you were born".
        year: /^\d{4}/.test(s.attributes!.releaseDate ?? '') ? Number(s.attributes!.releaseDate!.slice(0, 4)) : null,
        artworkUrl: s.attributes!.artwork?.url?.replace('{w}', '160').replace('{h}', '160') ?? null,
      }));
    return json({ songs });
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'search_failed';
    return json({ error: msg === 'apple_music_not_configured' ? msg : 'search_failed' }, 500);
  }
});
