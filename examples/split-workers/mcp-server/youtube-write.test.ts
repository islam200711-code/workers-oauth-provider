import { describe, it, expect, beforeEach } from 'vitest';
import {
  registerWriteTools,
  zonedToUtc,
  droppedAttribution,
  sniffImage,
  sniffVideo,
  redact,
  confirmationToken,
  verifyConfirmation,
  unsafeSourceUrl,
  isGoogleUploadSession,
  CONFIRM_TTL_MS,
  type WriteDeps,
} from './youtube-write';
import { _resetLocalLocks, type KvLike } from './idempotency';

// ---------------- mock YouTube ----------------
const TOKEN = 'ya29.SECRET-TEST-TOKEN';
const CH = 'UCunfaded0000000000000';
const OTHER = 'UCsomeoneelse000000000';
const VID = 'abcDEF12345';
const NOW = Date.parse('2026-12-04T12:00:00Z');
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 1, 2, 3, 4, 5, 6, 7, 8]);
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);

type Call = { url: string; method: string; headers: Record<string, string>; body?: unknown };

function video(over: any = {}) {
  return {
    id: VID,
    etag: over.etag ?? 'etag-1',
    snippet: {
      channelId: CH,
      title: 'Why Nvidia Took Back Its CEO After 11 Days',
      description: 'Story.\nPhoto of Jensen Huang: VQTCS, CC BY 4.0, via Wikimedia Commons.',
      tags: ['nvidia', 'unfaded-idem-nv-11-days'],
      categoryId: '25',
      publishedAt: '2026-12-01T00:00:00Z',
      thumbnails: { high: { url: 'https://i.ytimg.com/vi/x/hq.jpg' } },
      ...(over.snippet ?? {}),
    },
    status: {
      uploadStatus: 'processed',
      privacyStatus: 'unlisted',
      license: 'youtube',
      embeddable: true,
      publicStatsViewable: true,
      selfDeclaredMadeForKids: false,
      // Real videos.list does NOT return containsSyntheticMedia (discovery rev 20261203).
      ...(over.status ?? {}),
    },
    processingDetails: { processingStatus: 'succeeded', ...(over.processingDetails ?? {}) },
  };
}

interface World {
  channels: Array<{ id: string; title: string }>;
  videos: any[];
  uploads: string[];
  source: Uint8Array | null;
  sourceStatus: number;
  putPlan: Array<number | 'throw'>; // statuses returned by successive upload PUTs
  committed: number;
  thumbStatus: number;
  updateStatus: number;
}
let w: World;
let calls: Call[];
let inserts: number;

const json = (b: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json', ...headers } });

const mockFetch = (async (input: any, init: any = {}) => {
  const url = String(input);
  const method = init.method ?? 'GET';
  const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
  calls.push({ url, method, headers, body: init.body });
  const u = new URL(url);

  if (u.hostname === 'files.example') {
    if (!w.source) return new Response('nope', { status: w.sourceStatus });
    return new Response(w.source, { status: 200, headers: { 'content-length': String(w.source.byteLength) } });
  }
  if (u.pathname.endsWith('/channels') && u.searchParams.get('part') === 'snippet')
    return json({ items: w.channels.map((c) => ({ id: c.id, snippet: { title: c.title } })) });
  if (u.pathname.endsWith('/channels') && u.searchParams.get('part') === 'contentDetails')
    return json({ items: [{ contentDetails: { relatedPlaylists: { uploads: 'UUx' } } }] });
  if (u.pathname.endsWith('/playlistItems')) return json({ items: w.uploads.map((id) => ({ contentDetails: { videoId: id } })) });
  if (u.pathname === '/youtube/v3/videos' && method === 'GET') {
    const ids = (u.searchParams.get('id') ?? '').split(',');
    return json({ items: w.videos.filter((v) => ids.includes(v.id)) });
  }
  if (u.pathname === '/youtube/v3/videos' && method === 'PUT') {
    if (w.updateStatus !== 200) return json({ error: { message: 'bad', errors: [{ reason: 'invalid' }] } }, w.updateStatus);
    return json(JSON.parse(init.body));
  }
  if (u.pathname === '/upload/youtube/v3/videos' && method === 'POST') {
    inserts++;
    return new Response(null, { status: 200, headers: { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=SESSION123' } });
  }
  if (u.searchParams.get('upload_id') === 'SESSION123' && method === 'PUT') {
    if (headers['content-range']?.startsWith('bytes */')) {
      if (w.committed < 0) return new Response(null, { status: 404 });
      return new Response(null, { status: 308, headers: w.committed ? { range: `bytes=0-${w.committed - 1}` } : {} });
    }
    const step = w.putPlan.shift() ?? 200;
    if (step === 'throw') throw new Error('network reset');
    if (step === 200) return json({ id: 'NEWVIDEO123' });
    if (step >= 500) w.committed = 8;
    return json({ error: { message: `fail ${step} ${TOKEN}` } }, step);
  }
  if (u.pathname === '/upload/youtube/v3/thumbnails/set') {
    if (w.thumbStatus !== 200) return json({ error: { message: 'forbidden' } }, w.thumbStatus);
    return json({ items: [{ default: { url: 'https://i.ytimg.com/t.jpg' } }] });
  }
  return new Response('unmocked ' + url, { status: 599 });
}) as unknown as typeof fetch;

const tools = new Map<string, (a: any) => Promise<any>>();
function setup(over: Partial<WriteDeps> = {}) {
  tools.clear();
  registerWriteTools(
    { registerTool: (n, _d, h) => tools.set(n, h) },
    { token: TOKEN, hasWriteScope: true, fetch: mockFetch, now: () => NOW, sleep: async () => {}, ...over },
  );
}
const call = async (name: string, args: any) => {
  const r = await tools.get(name)!(args);
  return { ...r, data: JSON.parse(r.content[0].text) };
};

beforeEach(() => {
  w = {
    channels: [{ id: CH, title: 'UNFADED' }],
    videos: [video()],
    uploads: [],
    source: MP4,
    sourceStatus: 404,
    putPlan: [200],
    committed: 0,
    thumbStatus: 200,
    updateStatus: 200,
  };
  calls = [];
  inserts = 0;
  _resetLocalLocks();
  setup();
});

const UPLOAD = {
  source_url: 'https://files.example/v.mp4',
  idempotency_key: 'nv-11-days-v1',
  expected_channel_id: CH,
  title: 'Why Nvidia Took Back Its CEO After 11 Days',
  description: 'Photo: VQTCS, CC BY 4.0',
  tags: ['nvidia'],
  category_id: '25',
  made_for_kids: false,
  contains_synthetic_media: true,
};

// ---------------- unit helpers ----------------
describe('helpers', () => {
  it('converts zoned local time to UTC, incl. DST', () => {
    expect(new Date(zonedToUtc('2026-12-10T18:00', 'Africa/Cairo')).toISOString()).toBe('2026-12-10T16:00:00.000Z');
    expect(new Date(zonedToUtc('2026-07-01T09:00', 'America/New_York')).toISOString()).toBe('2026-07-01T13:00:00.000Z');
    expect(() => zonedToUtc('2026-03-08T02:30', 'America/New_York')).toThrow(/does not exist/);
    expect(() => zonedToUtc('2026-12-10 18:00', 'UTC')).toThrow();
    expect(() => zonedToUtc('2026-12-10T18:00', 'Mars/Base')).toThrow(/timezone/);
  });
  it('detects dropped attribution lines', () => {
    expect(droppedAttribution('a\nPhoto: VQTCS, CC BY 4.0', 'a')).toEqual(['Photo: VQTCS, CC BY 4.0']);
    expect(droppedAttribution('a\nPhoto: VQTCS, CC BY 4.0', 'new\nPhoto: VQTCS, CC BY 4.0')).toEqual([]);
  });
  it('sniffs file types by magic bytes', () => {
    expect(sniffImage(JPG)).toBe('image/jpeg');
    expect(sniffImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe('image/png');
    expect(sniffImage(GIF)).toBeNull();
    expect(sniffVideo(MP4)).toBe('video/mp4');
    expect(sniffVideo(JPG)).toBeNull();
  });
  it('redacts tokens', () => {
    expect(redact(`x ${TOKEN} Bearer abc.def upload_id=XYZ`, TOKEN)).not.toMatch(/SECRET|abc\.def|XYZ/);
  });
  it('binds confirmation tokens to secret, op, etag, change; expires; rejects forgery', async () => {
    const a = await confirmationToken('k1', 'publish', VID, 'e1', { p: 1 }, NOW);
    expect(await verifyConfirmation(a, 'k1', 'publish', VID, 'e1', { p: 1 }, NOW + 1000)).toBeNull();
    expect(await verifyConfirmation(a, 'k2', 'publish', VID, 'e1', { p: 1 }, NOW)).toMatch(/match/); // other key
    expect(await verifyConfirmation(a, 'k1', 'publish', VID, 'e2', { p: 1 }, NOW)).toMatch(/match/); // video changed (replay)
    expect(await verifyConfirmation(a, 'k1', 'publish', VID, 'e1', { p: 2 }, NOW)).toMatch(/match/);
    expect(await verifyConfirmation(a, 'k1', 'schedule', VID, 'e1', { p: 1 }, NOW)).toMatch(/match/);
    expect(await verifyConfirmation(a, 'k1', 'publish', VID, 'e1', { p: 1 }, NOW + CONFIRM_TTL_MS + 1)).toMatch(/expired/);
    const forgedIat = `${NOW + 5 * 60_000}.${a.split('.')[1]}`; // extend lifetime by editing iat
    expect(await verifyConfirmation(forgedIat, 'k1', 'publish', VID, 'e1', { p: 1 }, NOW)).not.toBeNull();
    expect(await verifyConfirmation(undefined, 'k1', 'publish', VID, 'e1', { p: 1 }, NOW)).toMatch(/missing/);
  });
  it('SSRF guard blocks unsafe source URLs', () => {
    for (const bad of [
      'http://files.example/v.mp4', 'https://127.0.0.1/v.mp4', 'https://10.0.0.5/x', 'https://169.254.169.254/latest',
      'https://[::1]/x', 'https://[fd00::1]/x', 'https://2130706433/x', 'https://0x7f000001/x', 'https://localhost/x',
      'https://db.internal/x', 'https://printer.local/x', 'https://user:pw@files.example/x', 'https://files.example:8443/x',
      'https://intranet/x', 'file:///etc/passwd', 'not a url',
    ]) expect(unsafeSourceUrl(bad), bad).not.toBeNull();
    expect(unsafeSourceUrl('https://files.example/v.mp4')).toBeNull();
    expect(unsafeSourceUrl('https://github.com/o/r/releases/download/v1/v.mp4')).toBeNull();
  });
  it('only Google upload sessions may receive the bearer token', () => {
    expect(isGoogleUploadSession('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=x')).toBe(true);
    expect(isGoogleUploadSession('https://evil.example/upload/youtube/v3/videos?upload_id=x')).toBe(false);
    expect(isGoogleUploadSession('https://www.googleapis.com.evil.example/upload/youtube/v3/videos?upload_id=x')).toBe(false);
    expect(isGoogleUploadSession('http://www.googleapis.com/upload/youtube/v3/videos?upload_id=x')).toBe(false);
  });
});

// ---------------- scope gate ----------------
describe('scope gate', () => {
  it('write tools refuse without mcp:write; status still works', async () => {
    setup({ hasWriteScope: false });
    for (const t of ['unfaded_upload_video', 'unfaded_set_thumbnail', 'unfaded_update_video_metadata', 'unfaded_schedule_video', 'unfaded_publish_video']) {
      const r = await call(t, { video_id: VID, mode: 'preview', ...UPLOAD });
      expect(r.isError).toBe(true);
      expect(r.data.error).toMatch(/mcp:write/);
    }
    expect(calls).toHaveLength(0);
    expect((await call('unfaded_upload_status', { video_id: VID })).isError).toBeUndefined();
  });
});

// ---------------- upload ----------------
describe('unfaded_upload_video', () => {
  it('uploads private by default, resumable, with idempotency tag', async () => {
    const r = await call('unfaded_upload_video', UPLOAD);
    expect(r.isError).toBeUndefined();
    expect(r.data).toMatchObject({ uploaded: true, videoId: 'NEWVIDEO123', privacyStatus: 'private' });
    const init = calls.find((c) => c.url.includes('uploadType=resumable'))!;
    const meta = JSON.parse(init.body as string);
    expect(meta.status).toEqual({ privacyStatus: 'private', selfDeclaredMadeForKids: false, containsSyntheticMedia: true });
    expect(meta.snippet.tags).toContain('unfaded-idem-nv-11-days-v1');
    expect(init.headers['x-upload-content-length']).toBe(String(MP4.byteLength));
    expect(inserts).toBe(1);
  });
  it('rejects public', async () => {
    const r = await call('unfaded_upload_video', { ...UPLOAD, privacy_status: 'public' });
    expect(r.isError).toBe(true);
    expect(inserts).toBe(0);
  });
  it('rejects a channel mismatch and multi-channel accounts', async () => {
    expect((await call('unfaded_upload_video', { ...UPLOAD, expected_channel_id: OTHER })).isError).toBe(true);
    w.channels.push({ id: OTHER, title: 'x' });
    expect((await call('unfaded_upload_video', UPLOAD)).isError).toBe(true);
    expect(inserts).toBe(0);
  });
  it('duplicate prevention: same idempotency key returns existing video', async () => {
    w.uploads = [VID];
    w.videos = [video({ snippet: { tags: ['unfaded-idem-nv-11-days-v1'] } })];
    const r = await call('unfaded_upload_video', UPLOAD);
    expect(r.data).toMatchObject({ duplicatePrevented: true, videoId: VID });
    expect(inserts).toBe(0);
  });
  it('duplicate prevention: same title within 24h is refused unless allowed', async () => {
    w.uploads = [VID];
    w.videos = [video({ snippet: { tags: [], publishedAt: '2026-12-04T10:00:00Z' } })];
    expect((await call('unfaded_upload_video', UPLOAD)).isError).toBe(true);
    expect(inserts).toBe(0);
    expect((await call('unfaded_upload_video', { ...UPLOAD, allow_duplicate_title: true })).data.uploaded).toBe(true);
    expect(inserts).toBe(1);
  });
  it('retries 5xx by resuming the same session (no second insert)', async () => {
    w.putPlan = [503, 200];
    const r = await call('unfaded_upload_video', UPLOAD);
    expect(r.data).toMatchObject({ uploaded: true, attempts: 2 });
    expect(inserts).toBe(1);
    const resumed = calls.filter((c) => c.headers['content-range']?.startsWith('bytes 8-'));
    expect(resumed).toHaveLength(1);
  });
  it('retries network errors without re-inserting', async () => {
    w.putPlan = ['throw', 'throw', 200];
    const r = await call('unfaded_upload_video', UPLOAD);
    expect(r.data.uploaded).toBe(true);
    expect(inserts).toBe(1);
  });
  it('gives up after max attempts, still one insert', async () => {
    w.putPlan = [500, 500, 500, 500, 500];
    const r = await call('unfaded_upload_video', UPLOAD);
    expect(r.isError).toBe(true);
    expect(inserts).toBe(1);
  });
  it('expired session reports cleanly', async () => {
    w.putPlan = [503];
    w.committed = -1;
    const orig = mockFetch;
    // committed is set to 8 by the 503 branch; force 404 on probe
    const f = (async (i: any, init: any) => {
      if (String(i).includes('upload_id') && init?.headers?.['Content-Range']?.startsWith('bytes */')) return new Response(null, { status: 404 });
      return orig(i, init);
    }) as typeof fetch;
    setup({ fetch: f });
    const r = await call('unfaded_upload_video', UPLOAD);
    expect(r.data.error).toMatch(/session expired/);
    expect(inserts).toBe(1);
  });
  it('non-retryable 4xx fails without retry and never leaks the token', async () => {
    w.putPlan = [403];
    const r = await call('unfaded_upload_video', UPLOAD);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).not.toContain('SECRET');
    expect(inserts).toBe(1);
  });
  it('rejects non-video source, bad URL, failed download, checksum mismatch', async () => {
    w.source = JPG;
    expect((await call('unfaded_upload_video', UPLOAD)).data.error).toMatch(/video container/);
    expect((await call('unfaded_upload_video', { ...UPLOAD, source_url: 'http://files.example/v.mp4' })).data.error).toMatch(/https/);
    w.source = null;
    expect((await call('unfaded_upload_video', UPLOAD)).data.error).toMatch(/download failed/);
    w.source = MP4;
    expect((await call('unfaded_upload_video', { ...UPLOAD, sha256: '0'.repeat(64) })).data.error).toMatch(/sha256/);
    expect(inserts).toBe(0);
  });
});

// ---------------- thumbnail ----------------
describe('unfaded_set_thumbnail', () => {
  const T = { video_id: VID, source_url: 'https://files.example/t.jpg' };
  it('sets JPEG thumbnail on an owned, processed video', async () => {
    w.source = JPG;
    const r = await call('unfaded_set_thumbnail', T);
    expect(r.data).toMatchObject({ thumbnailSet: true, mime: 'image/jpeg' });
  });
  it('refuses while processing (processing delay)', async () => {
    w.source = JPG;
    w.videos = [video({ processingDetails: { processingStatus: 'processing' } })];
    const r = await call('unfaded_set_thumbnail', T);
    expect(r.data).toMatchObject({ retryable: true });
    expect(calls.some((c) => c.url.includes('thumbnails/set'))).toBe(false);
  });
  it('refuses non-JPEG/PNG and other channels', async () => {
    w.source = GIF;
    expect((await call('unfaded_set_thumbnail', T)).data.error).toMatch(/JPEG or PNG/);
    w.source = JPG;
    w.videos = [video({ snippet: { channelId: OTHER } })];
    expect((await call('unfaded_set_thumbnail', T)).data.error).toMatch(/does not belong/);
  });
  it('reports thumbnail API failure with hint', async () => {
    w.source = JPG;
    w.thumbStatus = 403;
    const r = await call('unfaded_set_thumbnail', T);
    expect(r.isError).toBe(true);
    expect(r.data.hint).toMatch(/verification/);
  });
});

// ---------------- metadata ----------------
describe('unfaded_update_video_metadata', () => {
  it('preview shows diff and does not write; execute needs matching token', async () => {
    const p = await call('unfaded_update_video_metadata', { video_id: VID, mode: 'preview', title: 'New title' });
    expect(p.data.diff.title).toEqual({ from: video().snippet.title, to: 'New title' });
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    expect((await call('unfaded_update_video_metadata', { video_id: VID, mode: 'execute', title: 'New title' })).isError).toBe(true);
    expect((await call('unfaded_update_video_metadata', { video_id: VID, mode: 'execute', title: 'Other', confirmation_token: p.data.confirmation_token })).isError).toBe(true);
    const e = await call('unfaded_update_video_metadata', { video_id: VID, mode: 'execute', title: 'New title', confirmation_token: p.data.confirmation_token });
    expect(e.data.updated).toBe(true);
    const put = calls.find((c) => c.method === 'PUT')!;
    const body = JSON.parse(put.body as string);
    expect(put.url).toContain('part=snippet');
    expect(body.snippet.description).toBe(video().snippet.description); // untouched fields preserved
    expect(body.snippet.tags).toEqual(video().snippet.tags);
  });
  it('stale token after the video changed is rejected', async () => {
    const p = await call('unfaded_update_video_metadata', { video_id: VID, mode: 'preview', title: 'X' });
    w.videos = [video({ etag: 'etag-2' })];
    expect((await call('unfaded_update_video_metadata', { video_id: VID, mode: 'execute', title: 'X', confirmation_token: p.data.confirmation_token })).isError).toBe(true);
  });
  it('refuses to drop attribution text', async () => {
    const r = await call('unfaded_update_video_metadata', { video_id: VID, mode: 'preview', description: 'Short new text' });
    expect(r.data.missingLines[0]).toMatch(/CC BY 4.0/);
  });
  it('keeps the idempotency tag and full status when changing disclosure', async () => {
    const args = { video_id: VID, tags: ['a'], contains_synthetic_media: false };
    const p = await call('unfaded_update_video_metadata', { ...args, mode: 'preview' });
    await call('unfaded_update_video_metadata', { ...args, mode: 'execute', confirmation_token: p.data.confirmation_token });
    const body = JSON.parse(calls.find((c) => c.method === 'PUT')!.body as string);
    expect(body.snippet.tags).toEqual(['a', 'unfaded-idem-nv-11-days']);
    expect(body.status).toMatchObject({ privacyStatus: 'unlisted', containsSyntheticMedia: false, selfDeclaredMadeForKids: false, embeddable: true });
  });
});

// ---------------- schedule ----------------
describe('unfaded_schedule_video', () => {
  const S = { video_id: VID, publish_at_local: '2026-12-10T18:00', timezone: 'Africa/Cairo' };
  it('rejects past and too-soon times', async () => {
    expect((await call('unfaded_schedule_video', { ...S, publish_at_local: '2026-12-01T18:00', mode: 'preview' })).data.error).toMatch(/past/);
    expect((await call('unfaded_schedule_video', { ...S, publish_at_local: '2026-12-04T14:05', mode: 'preview' })).data.error).toMatch(/15 minutes/);
  });
  it('preview explains the private+publishAt mechanism; execute writes it', async () => {
    const p = await call('unfaded_schedule_video', { ...S, mode: 'preview' });
    expect(p.data.mechanism).toMatch(/PRIVATE with status.publishAt/);
    expect(p.data.willBecomePublicAt.utc).toBe('2026-12-10T16:00:00Z');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    expect((await call('unfaded_schedule_video', { ...S, mode: 'execute' })).isError).toBe(true);
    const e = await call('unfaded_schedule_video', { ...S, mode: 'execute', confirmation_token: p.data.confirmation_token });
    expect(e.data.scheduled).toBe(true);
    const body = JSON.parse(calls.find((c) => c.method === 'PUT')!.body as string);
    expect(body.status).toMatchObject({ privacyStatus: 'private', publishAt: '2026-12-10T16:00:00Z', embeddable: true, publicStatsViewable: true, license: 'youtube' });
    // Not returned by videos.list -> omitted -> preserved by videos.update (never reset).
    expect('containsSyntheticMedia' in body.status).toBe(false);
  });
  it('token is bound to the exact time', async () => {
    const p = await call('unfaded_schedule_video', { ...S, mode: 'preview' });
    expect((await call('unfaded_schedule_video', { ...S, publish_at_local: '2026-12-11T18:00', mode: 'execute', confirmation_token: p.data.confirmation_token })).isError).toBe(true);
  });
});

// ---------------- publish ----------------
describe('unfaded_publish_video', () => {
  it('preview shows title, description, thumbnail, visibility, channel and writes nothing', async () => {
    const p = await call('unfaded_publish_video', { video_id: VID, mode: 'preview' });
    expect(p.data).toMatchObject({ preview: true, targetChannel: 'UNFADED', currentVisibility: 'unlisted', targetVisibility: 'public', thumbnail: 'https://i.ytimg.com/vi/x/hq.jpg' });
    expect(p.data.description).toMatch(/CC BY 4.0/);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });
  it('execute without/with wrong token is refused; correct token publishes', async () => {
    expect((await call('unfaded_publish_video', { video_id: VID, mode: 'execute' })).isError).toBe(true);
    expect((await call('unfaded_publish_video', { video_id: VID, mode: 'execute', confirmation_token: 'x'.repeat(32) })).isError).toBe(true);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    const p = await call('unfaded_publish_video', { video_id: VID, mode: 'preview' });
    const e = await call('unfaded_publish_video', { video_id: VID, mode: 'execute', confirmation_token: p.data.confirmation_token });
    expect(e.data.published).toBe(true);
    const body = JSON.parse(calls.find((c) => c.method === 'PUT')!.body as string);
    expect(body.status.privacyStatus).toBe('public');
    expect(body.status.publishAt).toBeUndefined();
  });
  it('a schedule/metadata token cannot be reused to publish', async () => {
    const s = await call('unfaded_schedule_video', { video_id: VID, publish_at_local: '2026-12-10T18:00', timezone: 'Africa/Cairo', mode: 'preview' });
    expect((await call('unfaded_publish_video', { video_id: VID, mode: 'execute', confirmation_token: s.data.confirmation_token })).isError).toBe(true);
  });
  it('refuses unprocessed videos and other channels', async () => {
    w.videos = [video({ status: { uploadStatus: 'uploaded' } })];
    expect((await call('unfaded_publish_video', { video_id: VID, mode: 'preview' })).isError).toBe(true);
    w.videos = [video({ snippet: { channelId: OTHER } })];
    expect((await call('unfaded_publish_video', { video_id: VID, mode: 'preview' })).isError).toBe(true);
  });
});

// ---------------- status ----------------
describe('unfaded_upload_status', () => {
  it('returns progress, privacy and watch URL', async () => {
    w.videos = [video({ status: { uploadStatus: 'uploaded' }, processingDetails: { processingStatus: 'processing', processingProgress: { partsTotal: '200', partsProcessed: '50', timeLeftMs: '60000' } } })];
    const r = await call('unfaded_upload_status', { video_id: VID });
    expect(r.data).toMatchObject({ uploadStatus: 'uploaded', processingStatus: 'processing', processingPercent: 25, privacyStatus: 'unlisted', watchUrl: `https://www.youtube.com/watch?v=${VID}` });
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });
  it('rejects malformed IDs', async () => {
    expect((await call('unfaded_upload_status', { video_id: 'bad id' })).isError).toBe(true);
  });
});

// ---------------- secrets ----------------
describe('secrets', () => {
  it('no tool output ever contains the access token or session id', async () => {
    w.putPlan = [403];
    const outs = [
      await call('unfaded_upload_video', UPLOAD),
      await call('unfaded_publish_video', { video_id: VID, mode: 'preview' }),
      await call('unfaded_upload_status', { video_id: VID }),
    ];
    for (const o of outs) {
      expect(o.content[0].text).not.toContain(TOKEN);
      expect(o.content[0].text).not.toContain('SESSION123');
    }
  });
});

// ---------------- source fetching hardening ----------------
describe('source fetching', () => {
  const route = (handler: (url: string, init: any) => Response | undefined) =>
    (async (i: any, init: any = {}) => handler(String(i), init) ?? mockFetch(i, init)) as typeof fetch;
  const T = { video_id: VID, source_url: 'https://files.example/t.jpg' };

  it('validates every redirect hop and never follows to private targets', async () => {
    setup({ fetch: route((u, init) => {
      if (u === 'https://files.example/t.jpg') { expect(init.redirect).toBe('manual'); return new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data' } }); }
      if (u.includes('169.254')) throw new Error('must not be fetched');
      return undefined;
    }) });
    const r = await call('unfaded_set_thumbnail', T);
    expect(r.data.error).toMatch(/Redirect rejected/);
  });
  it('follows a safe redirect and caps redirect count', async () => {
    let n = 0;
    setup({ fetch: route((u) => {
      if (u.startsWith('https://files.example/loop')) return new Response(null, { status: 302, headers: { location: `https://files.example/loop${++n}` } });
      if (u === 'https://files.example/t.jpg') return new Response(null, { status: 301, headers: { location: '/final.jpg' } });
      if (u === 'https://files.example/final.jpg') return new Response(JPG, { headers: { 'content-type': 'image/jpeg' } });
      return undefined;
    }) });
    expect((await call('unfaded_set_thumbnail', T)).data.thumbnailSet).toBe(true);
    expect((await call('unfaded_set_thumbnail', { ...T, source_url: 'https://files.example/loop' })).data.error).toMatch(/Too many redirects/);
  });
  it('never sends the Google token to the source host', async () => {
    w.source = JPG;
    await call('unfaded_set_thumbnail', T);
    const src = calls.filter((c) => c.url.startsWith('https://files.example'));
    expect(src.length).toBeGreaterThan(0);
    for (const c of src) expect(JSON.stringify(c.headers)).not.toContain(TOKEN);
  });
  it('enforces the size cap while streaming, even without Content-Length', async () => {
    const big = new Uint8Array(3 * 1024 * 1024); big.set(JPG);
    setup({ fetch: route((u) => u.startsWith('https://files.example') ? new Response(new ReadableStream({ start(c) { c.enqueue(big); c.close(); } })) : undefined) });
    expect((await call('unfaded_set_thumbnail', T)).data.error).toMatch(/exceeds/);
    setup({ fetch: route((u) => u.startsWith('https://files.example') ? new Response(JPG, { headers: { 'content-length': String(10 * 1024 * 1024) } }) : undefined) });
    expect((await call('unfaded_set_thumbnail', T)).data.error).toMatch(/limit/);
  });
  it('rejects HTML/JSON error pages served with 200', async () => {
    setup({ fetch: route((u) => u.startsWith('https://files.example') ? new Response('<html>login</html>', { headers: { 'content-type': 'text/html' } }) : undefined) });
    expect((await call('unfaded_set_thumbnail', T)).data.error).toMatch(/not a media file/);
  });
  it('refuses a non-Google upload session location', async () => {
    setup({ fetch: route((u, init) => (u.includes('uploadType=resumable') && init.method === 'POST') ? new Response(null, { status: 200, headers: { location: 'https://evil.example/upload?upload_id=1' } }) : undefined) });
    const r = await call('unfaded_upload_video', UPLOAD);
    expect(r.data.error).toMatch(/valid upload session/);
    expect(calls.some((c) => c.url.includes('evil.example'))).toBe(false);
  });
  it('expired confirmation token is refused at execute', async () => {
    const p = await call('unfaded_publish_video', { video_id: VID, mode: 'preview' });
    setup({ now: () => NOW + CONFIRM_TTL_MS + 1000 });
    expect((await call('unfaded_publish_video', { video_id: VID, mode: 'execute', confirmation_token: p.data.confirmation_token })).data.error).toMatch(/expired/);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });
});

// ---------------- persistent + concurrent idempotency ----------------
class MemKv implements KvLike {
  m = new Map<string, string>();
  puts: Array<{ k: string; ttl?: number }> = [];
  async get(k: string) { return this.m.get(k) ?? null; }
  async put(k: string, v: string, o?: { expirationTtl?: number }) { this.puts.push({ k, ttl: o?.expirationTtl }); this.m.set(k, v); }
  async delete(k: string) { this.m.delete(k); }
}

describe('upload idempotency', () => {
  it('concurrent identical requests create exactly one video (in-isolate lock, no KV)', async () => {
    const [r1, r2, r3] = await Promise.all([call('unfaded_upload_video', UPLOAD), call('unfaded_upload_video', UPLOAD), call('unfaded_upload_video', UPLOAD)]);
    expect(inserts).toBe(1);
    const okCount = [r1, r2, r3].filter((r) => r.data.uploaded).length;
    expect(okCount).toBe(1);
    expect([r1, r2, r3].filter((r) => r.data.retryable).length).toBe(2);
  });
  it('concurrent identical requests with KV create exactly one video', async () => {
    const kv = new MemKv();
    setup({ kv });
    const rs = await Promise.all(Array.from({ length: 5 }, () => call('unfaded_upload_video', UPLOAD)));
    expect(inserts).toBe(1);
    expect(rs.filter((r) => r.data.uploaded).length).toBe(1);
  });
  it('persists the result: a later call (new isolate) returns the video without touching YouTube', async () => {
    const kv = new MemKv();
    setup({ kv });
    expect((await call('unfaded_upload_video', UPLOAD)).data.videoId).toBe('NEWVIDEO123');
    const rec = JSON.parse(kv.m.get(`idem:${CH}:nv-11-days-v1`)!);
    expect(rec).toMatchObject({ state: 'done', videoId: 'NEWVIDEO123' });
    const idemPuts = kv.puts.filter((p) => p.k.startsWith('idem:'));
    expect(idemPuts[0].ttl).toBe(2 * 3600); // in_progress
    expect(idemPuts[idemPuts.length - 1].ttl).toBe(30 * 24 * 3600); // done
    _resetLocalLocks();
    calls = [];
    const again = await call('unfaded_upload_video', UPLOAD);
    expect(again.data).toMatchObject({ duplicatePrevented: true, videoId: 'NEWVIDEO123' });
    expect(inserts).toBe(1);
    expect(calls.some((c) => c.url.includes('files.example') || c.url.includes('/upload/'))).toBe(false);
  });
  it('an in-progress record from another isolate blocks a parallel upload', async () => {
    const kv = new MemKv();
    kv.m.set(`idem:${CH}:nv-11-days-v1`, JSON.stringify({ state: 'in_progress', owner: 'other', at: NOW - 1000 }));
    setup({ kv });
    const r = await call('unfaded_upload_video', UPLOAD);
    expect(r.data).toMatchObject({ retryable: true });
    expect(inserts).toBe(0);
  });
  it('a racing writer that wins the KV read-back makes this request back off', async () => {
    const kv = new MemKv();
    const key = `idem:${CH}:nv-11-days-v1`;
    setup({ kv, sleep: async () => { kv.m.set(key, JSON.stringify({ state: 'in_progress', owner: 'rival', at: NOW })); } });
    const r = await call('unfaded_upload_video', UPLOAD);
    expect(r.data.retryable).toBe(true);
    expect(inserts).toBe(0);
  });
  it('a failed upload releases the key so the user can retry', async () => {
    const kv = new MemKv();
    setup({ kv });
    w.putPlan = [403];
    expect((await call('unfaded_upload_video', UPLOAD)).isError).toBe(true);
    expect(kv.m.has(`idem:${CH}:nv-11-days-v1`)).toBe(false);
    w.putPlan = [200];
    expect((await call('unfaded_upload_video', UPLOAD)).data.uploaded).toBe(true);
    expect(inserts).toBe(2);
  });
  it('remembers the title for 24 h even with a new idempotency key', async () => {
    const kv = new MemKv();
    setup({ kv });
    await call('unfaded_upload_video', UPLOAD);
    const r = await call('unfaded_upload_video', { ...UPLOAD, idempotency_key: 'nv-11-days-v2' });
    expect(r.data.error).toMatch(/same title/);
    expect(inserts).toBe(1);
    expect(kv.puts.find((p) => p.k.startsWith('title:'))?.ttl).toBe(24 * 3600);
  });
  it('keys are scoped per channel', async () => {
    const kv = new MemKv();
    kv.m.set(`idem:${OTHER}:nv-11-days-v1`, JSON.stringify({ state: 'done', owner: 'x', at: NOW, videoId: 'OTHERVID123' }));
    setup({ kv });
    expect((await call('unfaded_upload_video', UPLOAD)).data.videoId).toBe('NEWVIDEO123');
  });
});

// ---------------- more SSRF: DNS tricks + redirects ----------------
describe('SSRF: DNS and redirect scenarios', () => {
  it('rejects IP spellings and local names', () => {
    for (const bad of ['https://127.1/x', 'https://0177.0.0.1/x', 'https://[::ffff:127.0.0.1]/x', 'https://LOCALHOST./x', 'https://foo.localhost/x',
      'https://metadata.google.internal/x', 'https://router.lan/x', 'https://1.0.0.10.in-addr.arpa/x'])
      expect(unsafeSourceUrl(bad), bad).not.toBeNull();
  });
  it('public names that resolve to private IPs (e.g. *.nip.io) pass the syntax check; the runtime flag blocks them', async () => {
    // Workers cannot resolve DNS before fetch, so this is covered by global_fetch_strictly_public.
    expect(unsafeSourceUrl('https://10.0.0.1.nip.io/x')).toBeNull();
    const fsMod = 'node:fs'; // dynamic: node types are not part of this package's tsconfig
    const { readFileSync } = (await import(fsMod)) as { readFileSync: (p: URL, e: string) => string };
    const cfg = readFileSync(new URL('./wrangler.jsonc', import.meta.url), 'utf8');
    expect(cfg).toMatch(/"global_fetch_strictly_public"/);
    expect(cfg).toMatch(/"nodejs_compat"/);
    // Upload idempotency KV is bound to its own namespace, never the OAuth store.
    expect(cfg).toMatch(/"binding": "UPLOAD_IDEMPOTENCY",\s*"id": "524bc87eef114dc9b22b920915dfaa4c"/);
    expect(cfg).not.toMatch(/OAUTH_KV|41b229b1ecc448e3a912bf9d0d09a63a/);
    // R2 staging bucket is bound by name; auth-server service binding is preserved.
    expect(cfg).toMatch(/"binding": "UPLOAD_STAGING",\s*"bucket_name": "unfaded-upload-staging"/);
    expect(cfg).toMatch(/"binding": "AUTH_SERVER",\s*"service": "unfaded-auth-server"/);
  });
  const route = (handler: (url: string) => Response | undefined) =>
    (async (i: any, init: any = {}) => handler(String(i)) ?? mockFetch(i, init)) as typeof fetch;
  const T = { video_id: VID, source_url: 'https://files.example/t.jpg' };
  it.each([
    ['http downgrade', 'http://files.example/t.jpg'],
    ['protocol-relative private IP', '//10.0.0.1/t.jpg'],
    ['credentials', 'https://u:p@files.example/t.jpg'],
    ['non-default port', 'https://files.example:8080/t.jpg'],
    ['IPv6 loopback', 'https://[::1]/t.jpg'],
    ['non-http scheme', 'file:///etc/passwd'],
  ])('blocks redirect to %s', async (_n, loc) => {
    const seen: string[] = [];
    setup({ fetch: route((u) => { seen.push(u); return u === T.source_url ? new Response(null, { status: 302, headers: { location: loc } }) : undefined; }) });
    expect((await call('unfaded_set_thumbnail', T)).data.error).toMatch(/Redirect rejected/);
    expect(seen.filter((u) => !u.includes('googleapis'))).toEqual([T.source_url]);
  });
});

// ---------------- R2 staging source (binding UPLOAD_STAGING) ----------------
describe('R2 staging source', () => {
  const VKEY = 'nvidia-11-days/WHY_NVIDIA_TOOK_BACK_ITS_CEO_AFTER_11_DAYS.mp4';
  const TKEY = 'nvidia-11-days/THUMBNAIL_1280x720.jpg';
  const hex = async (b: Uint8Array) =>
    [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
  let getLog: string[];
  let stored: Record<string, { bytes: Uint8Array; ct: string }>;
  const staging = {
    get: async (k: string) => {
      getLog.push(k);
      const o = stored[k];
      return o ? { size: o.bytes.byteLength, httpMetadata: { contentType: o.ct }, arrayBuffer: async () => o.bytes.slice().buffer } : null;
    },
  };
  let manifest: Record<string, any>;
  beforeEach(async () => {
    getLog = [];
    stored = { [VKEY]: { bytes: MP4, ct: 'video/mp4' }, [TKEY]: { bytes: JPG, ct: 'image/jpeg' } };
    manifest = {
      [VKEY]: { size: MP4.byteLength, sha256: await hex(MP4), contentType: 'video/mp4', kind: 'video' },
      [TKEY]: { size: JPG.byteLength, sha256: await hex(JPG), contentType: 'image/jpeg', kind: 'thumbnail' },
    };
    setup({ staging, stagingManifest: manifest });
  });
  const { source_url: _u, ...BASE } = UPLOAD;

  it('uploads the approved video from R2 as PRIVATE, without any source download', async () => {
    const r = await call('unfaded_upload_video', { ...BASE, source_object_key: VKEY });
    expect(r.data.uploaded).toBe(true);
    expect(r.data.privacyStatus).toBe('private');
    expect(r.data.bytes).toBe(MP4.byteLength);
    expect(getLog).toEqual([VKEY]);
    expect(calls.some((c) => c.url.includes('files.example'))).toBe(false);
  });

  it('sets the approved thumbnail from R2', async () => {
    const r = await call('unfaded_set_thumbnail', { video_id: VID, source_object_key: TKEY });
    expect(r.data.thumbnailSet).toBe(true);
    expect(r.data.mime).toBe('image/jpeg');
    expect(getLog).toEqual([TKEY]);
  });

  it('rejects unknown keys, traversal and cross-use; nothing is inserted', async () => {
    for (const k of ['nvidia-11-days/x.mp4', 'nvidia-11-days/../x.mp4', `../${VKEY}`, TKEY])
      expect((await call('unfaded_upload_video', { ...BASE, source_object_key: k })).data.error).toMatch(/not an approved/);
    for (const k of [VKEY, 'nvidia-11-days/../THUMBNAIL_1280x720.jpg'])
      expect((await call('unfaded_set_thumbnail', { video_id: VID, source_object_key: k })).data.error).toMatch(/not an approved/);
    expect(getLog).toEqual([]);
    expect(inserts).toBe(0);
  });

  it('requires exactly one source', async () => {
    expect((await call('unfaded_upload_video', { ...BASE })).data.error).toMatch(/exactly one/);
    expect((await call('unfaded_upload_video', { ...UPLOAD, source_object_key: VKEY })).data.error).toMatch(/exactly one/);
    expect((await call('unfaded_set_thumbnail', { video_id: VID })).data.error).toMatch(/exactly one/);
    expect(inserts).toBe(0);
  });

  it('rejects missing objects, wrong size/type/hash and a mismatching caller sha256', async () => {
    delete stored[VKEY];
    expect((await call('unfaded_upload_video', { ...BASE, source_object_key: VKEY })).data.error).toMatch(/not found/);
    stored[VKEY] = { bytes: MP4.slice(0, 12), ct: 'video/mp4' };
    expect((await call('unfaded_upload_video', { ...BASE, source_object_key: VKEY })).data.error).toMatch(/size mismatch/);
    stored[VKEY] = { bytes: MP4, ct: 'text/plain' };
    expect((await call('unfaded_upload_video', { ...BASE, source_object_key: VKEY })).data.error).toMatch(/content type/);
    const t = new Uint8Array(MP4); t[19] = 0;
    stored[VKEY] = { bytes: t, ct: 'video/mp4' };
    expect((await call('unfaded_upload_video', { ...BASE, source_object_key: VKEY })).data.error).toMatch(/sha256 mismatch/);
    stored[VKEY] = { bytes: MP4, ct: 'video/mp4' };
    expect((await call('unfaded_upload_video', { ...BASE, source_object_key: VKEY, sha256: 'a'.repeat(64) })).data.error).toMatch(/does not match the approved/);
    expect(inserts).toBe(0);
  });

  it('still requires mcp:write for the R2 source', async () => {
    setup({ staging, stagingManifest: manifest, hasWriteScope: false });
    expect((await call('unfaded_upload_video', { ...BASE, source_object_key: VKEY })).data.error).toMatch(/mcp:write/);
    expect((await call('unfaded_set_thumbnail', { video_id: VID, source_object_key: TKEY })).data.error).toMatch(/mcp:write/);
    expect(getLog).toEqual([]);
  });

  it('reports a missing binding cleanly', async () => {
    setup({ stagingManifest: manifest });
    expect((await call('unfaded_upload_video', { ...BASE, source_object_key: VKEY })).data.error).toMatch(/binding is not configured/);
    expect(inserts).toBe(0);
  });
});

// ---------------- temporary staging diagnostic ----------------
describe('unfaded_verify_staging_sources', () => {
  const VKEY = 'nvidia-11-days/WHY_NVIDIA_TOOK_BACK_ITS_CEO_AFTER_11_DAYS.mp4';
  const TKEY = 'nvidia-11-days/THUMBNAIL_1280x720.jpg';
  const hex = async (b: Uint8Array) =>
    [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
  let getLog: string[];
  let stored: Record<string, { bytes: Uint8Array; ct?: string; size?: number }>;
  let manifest: Record<string, any>;
  // Strict mock: any R2 operation other than get() throws and fails the test.
  const staging = new Proxy(
    {
      get: async (k: string) => {
        getLog.push(k);
        const o = stored[k];
        return o
          ? { size: o.size ?? o.bytes.byteLength, httpMetadata: o.ct ? { contentType: o.ct } : {}, arrayBuffer: async () => o.bytes.slice().buffer }
          : null;
      },
    },
    { get: (t, p) => { if (p !== 'get' && p !== 'then') throw new Error(`forbidden R2 op ${String(p)}`); return (t as any)[p]; } },
  ) as any;
  beforeEach(async () => {
    getLog = [];
    stored = { [VKEY]: { bytes: MP4, ct: 'video/mp4' }, [TKEY]: { bytes: JPG, ct: 'image/jpeg' } };
    manifest = {
      [VKEY]: { size: MP4.byteLength, sha256: await hex(MP4), contentType: 'video/mp4', kind: 'video' },
      [TKEY]: { size: JPG.byteLength, sha256: await hex(JPG), contentType: 'image/jpeg', kind: 'thumbnail' },
    };
    setup({ staging, stagingManifest: manifest });
  });
  const run = () => call('unfaded_verify_staging_sources', {});

  it('reports both objects as matching, with metadata and hashes only, via get() only and no Google calls', async () => {
    const r = await run();
    expect(r.isError).toBeFalsy();
    expect(r.data.allOk).toBe(true);
    expect(r.data.objects.map((o: any) => o.key)).toEqual([VKEY, TKEY]);
    expect(r.data.objects[0]).toEqual({
      key: VKEY,
      exists: true,
      expected: { size: MP4.byteLength, contentType: 'video/mp4', sha256: manifest[VKEY].sha256 },
      found: { size: MP4.byteLength, contentType: 'video/mp4', sha256: manifest[VKEY].sha256 },
      match: { size: true, contentType: true, sha256: true },
      ok: true,
    });
    expect(getLog).toEqual([VKEY, TKEY]);
    expect(calls).toEqual([]); // no Google / YouTube / source fetches at all
    // No bytes or URLs in the output.
    const text = r.content[0].text;
    expect(text).not.toMatch(/https?:\/\//);
    expect(Object.keys(r.data)).toEqual(['bucketBinding', 'allOk', 'objects']);
  });

  it('ignores any supplied input and never reads other keys', async () => {
    const r = await call('unfaded_verify_staging_sources', { key: 'nvidia-11-days/../secret', source_object_key: 'other' });
    expect(r.data.objects.map((o: any) => o.key)).toEqual([VKEY, TKEY]);
    expect(getLog).toEqual([VKEY, TKEY]);
  });

  it('reports missing, wrong size, wrong content type and wrong hash per field', async () => {
    delete stored[TKEY];
    const t = new Uint8Array(MP4); t[19] = 0;
    stored[VKEY] = { bytes: t, ct: 'application/octet-stream' };
    let r = await run();
    expect(r.data.allOk).toBe(false);
    const [v, th] = r.data.objects;
    expect(th).toMatchObject({ key: TKEY, exists: false, ok: false, error: 'Staging object not found.' });
    expect(v.match).toEqual({ size: true, contentType: false, sha256: false });
    expect(v.found.contentType).toBe('application/octet-stream');
    stored[VKEY] = { bytes: MP4, ct: 'video/mp4', size: 999 };
    stored[TKEY] = { bytes: JPG, ct: 'image/jpeg' };
    r = await run();
    expect(r.data.objects[0].match.size).toBe(false);
    expect(r.data.objects[0].ok).toBe(false);
    expect(r.data.objects[1].ok).toBe(true);
  });

  it('enforces mcp:write server-side and needs the binding', async () => {
    setup({ staging, stagingManifest: manifest, hasWriteScope: false });
    expect((await run()).data.error).toMatch(/mcp:write/);
    expect(getLog).toEqual([]);
    setup({ stagingManifest: manifest });
    expect((await run()).data.error).toMatch(/binding is not configured/);
  });
});
