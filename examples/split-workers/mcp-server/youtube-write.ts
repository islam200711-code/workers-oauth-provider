/**
 * UNFADED write tools: upload, thumbnail, metadata, schedule, publish, status.
 *
 * Safety model
 * - Every tool that changes YouTube state requires the `mcp:write` OAuth scope.
 * - Upload defaults to PRIVATE; `public` is not accepted by the upload tool at all.
 * - Metadata, schedule and publish are two-phase: `mode: "preview"` reads the current
 *   state and returns a `confirmation_token` bound to the video's current etag and to the
 *   exact requested change. `mode: "execute"` only runs with that token, and only if the
 *   video has not changed since the preview. A preview is never an approval by itself:
 *   the calling assistant must show it to the user and get explicit approval first.
 * - Ownership: every video ID is checked against the connected (`mine=true`) channel.
 * - Tokens are never returned, logged or embedded in errors.
 */
import { z } from 'zod';
import { IdempotencyStore, type KvLike } from './idempotency';
import {
  inspectStagingObject,
  readStagingObject,
  STAGING_OBJECTS,
  STAGING_THUMBNAIL_KEYS,
  STAGING_VIDEO_KEYS,
  type StagingBucket,
  type StagingObjectSpec,
} from './staging-source';

export const YT = 'https://www.googleapis.com/youtube/v3';
export const YT_UPLOAD = 'https://www.googleapis.com/upload/youtube/v3';

export const MAX_VIDEO_BYTES = 100 * 1024 * 1024; // Worker memory bound (buffered for safe resume)
export const MAX_THUMB_BYTES = 2 * 1024 * 1024; // YouTube thumbnail limit
export const MIN_SCHEDULE_LEAD_MS = 15 * 60 * 1000;
export const DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_UPLOAD_ATTEMPTS = 5;
export const CONFIRM_TTL_MS = 10 * 60 * 1000;
const MAX_REDIRECTS = 3;
const SOURCE_TIMEOUT_MS = 60_000;

/** Lines that carry attribution / licence text and must survive a description edit. */
const ATTRIBUTION_RE =
  /(CC[ -]?BY|CC0|creative ?commons|public domain|licen[cs]e|attribution|photo:|credit|courtesy of|via wikimedia)/i;

type Fetch = typeof fetch;
type ToolResult = { isError?: boolean; content: Array<{ type: 'text'; text: string }> };

export interface WriteDeps {
  token: string | undefined;
  hasWriteScope: boolean;
  fetch: Fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Optional persistent idempotency store (KV binding UPLOAD_IDEMPOTENCY). */
  kv?: KvLike;
  /** Private R2 staging bucket (binding UPLOAD_STAGING). Only `get` of approved keys is used. */
  staging?: StagingBucket;
  /** Test hook; production uses STAGING_OBJECTS. */
  stagingManifest?: Readonly<Record<string, StagingObjectSpec>>;
}

// ---------- small helpers ----------

export const ok = (data: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
export const fail = (message: string, extra: Record<string, unknown> = {}): ToolResult => ({
  isError: true,
  content: [{ type: 'text', text: JSON.stringify({ error: message, ...extra }, null, 2) }],
});

/** Remove anything token-shaped from text that may be echoed back (Google error bodies, URLs). */
export function redact(text: string, token?: string): string {
  let out = text;
  if (token) out = out.split(token).join('[REDACTED]');
  return out
    .replace(/ya29\.[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/upload_id=[A-Za-z0-9._-]+/g, 'upload_id=[REDACTED]');
}

async function apiError(res: Response, token?: string): Promise<string> {
  let body = '';
  try {
    body = await res.text();
  } catch {
    /* ignore */
  }
  let msg = body;
  try {
    const j = JSON.parse(body) as { error?: { message?: string; errors?: Array<{ reason?: string }> } };
    msg = `${j.error?.message ?? ''} ${j.error?.errors?.map((e) => e.reason).join(',') ?? ''}`.trim();
  } catch {
    /* not JSON */
  }
  return redact(`YouTube API error (${res.status}): ${msg.slice(0, 400)}`, token);
}

export async function sha256Hex(data: ArrayBuffer | string): Promise<string> {
  const buf = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const d = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Deterministic JSON (sorted keys) so a token binds to the exact change. */
export function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v);
}

/**
 * Confirmation token = `<issuedAtMs>.<HMAC>`.
 * HMAC-SHA256 over op + video + current etag + exact change + issue time, keyed with a value
 * derived from the Google access token (never shown to the client), so the token
 * - cannot be computed by the client without calling preview,
 * - expires after CONFIRM_TTL_MS (and at the latest when the access token rotates),
 * - cannot be replayed after execute (the video's etag changes), or reused for another op/video/change.
 */
async function hmacHex(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(`unfaded-confirm|${secret}`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export async function confirmationToken(
  secret: string,
  op: string,
  videoId: string,
  etag: string,
  change: unknown,
  issuedAt: number
): Promise<string> {
  return `${issuedAt}.${(await hmacHex(secret, `${op}|${videoId}|${etag}|${stable(change)}|${issuedAt}`)).slice(0, 40)}`;
}
export async function verifyConfirmation(
  token: string | undefined,
  secret: string,
  op: string,
  videoId: string,
  etag: string,
  change: unknown,
  now: number
): Promise<string | null> {
  if (!token) return "confirmation_token is missing. Run preview and get the user's explicit approval first.";
  const iat = Number(token.split('.')[0]);
  if (!Number.isFinite(iat) || iat > now + 60_000) return 'confirmation_token is invalid.';
  if (now - iat > CONFIRM_TTL_MS)
    return 'confirmation_token has expired (10 minutes). Run preview again and get approval again.';
  const expect = await confirmationToken(secret, op, videoId, etag, change, iat);
  if (expect.length !== token.length)
    return 'confirmation_token does not match this video state or these fields. Run preview again.';
  let diff = 0;
  for (let i = 0; i < expect.length; i++) diff |= expect.charCodeAt(i) ^ token.charCodeAt(i);
  return diff === 0
    ? null
    : 'confirmation_token does not match this video state or these fields (the video may have changed). Run preview again.';
}

export function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * SSRF guard for user-supplied source URLs. Returns an error message, or null if allowed.
 * Only https on the default port, public DNS hostnames, no IP literals, no credentials,
 * no local/internal names. Applied to the first URL and to every redirect hop.
 */
export function unsafeSourceUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'source_url is not a valid URL.';
  }
  if (u.protocol !== 'https:') return 'source_url must be an https:// URL.';
  if (u.username || u.password) return 'source_url must not contain credentials.';
  if (u.port && u.port !== '443') return 'source_url must use the default https port.';
  const h = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!h.includes('.')) return 'source_url must use a public hostname.';
  if (h.startsWith('[') || /^[\d.]+$/.test(h) || /^0x/i.test(h) || /^\d+$/.test(h.split('.').pop() ?? ''))
    return 'source_url must use a hostname, not an IP address.';
  if (/(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain|arpa)$/.test(h))
    return 'source_url points to a local/internal name.';
  return null;
}

/** Only Google's resumable-upload endpoint may receive the bearer token on upload PUTs. */
export function isGoogleUploadSession(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (
      u.protocol === 'https:' &&
      u.hostname === 'www.googleapis.com' &&
      !u.port &&
      u.searchParams.has('upload_id') &&
      (u.pathname === '/upload/youtube/v3/videos' || u.pathname === '/resumable/upload/youtube/v3/videos')
    );
  } catch {
    return false;
  }
}

/** Detect image type from magic bytes (do not trust Content-Type). */
export function sniffImage(bytes: Uint8Array): 'image/jpeg' | 'image/png' | null {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    return 'image/png';
  return null;
}

/** Basic container check: MP4/MOV (ftyp box), WebM/MKV (EBML), AVI (RIFF). */
export function sniffVideo(bytes: Uint8Array): string | null {
  if (bytes.length > 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70)
    return 'video/mp4';
  if (bytes.length > 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3)
    return 'video/webm';
  if (bytes.length > 4 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46)
    return 'video/x-msvideo';
  return null;
}

/**
 * Convert a wall-clock time in an IANA zone to a UTC epoch (ms).
 * Rejects non-existent local times (DST gaps) and invalid zones.
 */
export function zonedToUtc(localIso: string, timeZone: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(localIso);
  if (!m) throw new Error('publish_at_local must be YYYY-MM-DDTHH:MM (no offset; the timezone is given separately).');
  const [y, mo, d, h, mi, s] = m.slice(1).map((x) => Number(x ?? 0));
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    throw new Error(`Unknown timezone: ${timeZone}`);
  }
  const wall = Date.UTC(y, mo - 1, d, h, mi, s || 0);
  const offsetAt = (t: number) => {
    const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t;
  };
  let t = wall - offsetAt(wall);
  t = wall - offsetAt(t);
  if (t + offsetAt(t) !== wall)
    throw new Error('That local time does not exist in this timezone (daylight-saving gap).');
  return t;
}

// ---------- YouTube reads used for validation ----------

interface Ctx {
  deps: WriteDeps;
  token: string;
  auth: Record<string, string>;
}

async function myChannel(c: Ctx): Promise<{ id: string; title: string } | ToolResult> {
  const res = await c.deps.fetch(`${YT}/channels?part=snippet&mine=true`, { headers: c.auth });
  if (!res.ok) return fail(await apiError(res, c.token));
  const j = await res.json<{ items?: Array<{ id: string; snippet?: { title?: string } }> }>();
  const items = j.items ?? [];
  if (items.length !== 1)
    return fail(`Expected exactly one connected YouTube channel, found ${items.length}. Refusing to write.`);
  return { id: items[0].id, title: items[0].snippet?.title ?? '' };
}

interface VideoResource {
  id: string;
  etag: string;
  snippet: {
    channelId: string;
    title: string;
    description?: string;
    tags?: string[];
    categoryId: string;
    defaultLanguage?: string;
    defaultAudioLanguage?: string;
    thumbnails?: Record<string, { url: string }>;
    publishedAt?: string;
  };
  status: {
    uploadStatus?: string;
    failureReason?: string;
    rejectionReason?: string;
    privacyStatus: string;
    publishAt?: string;
    license?: string;
    embeddable?: boolean;
    publicStatsViewable?: boolean;
    selfDeclaredMadeForKids?: boolean;
    madeForKids?: boolean;
    containsSyntheticMedia?: boolean;
  };
  processingDetails?: {
    processingStatus?: string;
    processingProgress?: { partsTotal?: string; partsProcessed?: string; timeLeftMs?: string };
    processingFailureReason?: string;
    thumbnailsAvailability?: string;
  };
}

/** Fetch a video and verify it belongs to the connected channel. */
async function ownedVideo(
  c: Ctx,
  videoId: string
): Promise<{ video: VideoResource; channel: { id: string; title: string } } | ToolResult> {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return fail('Invalid YouTube video ID.');
  const ch = await myChannel(c);
  if ('content' in ch) return ch;
  const res = await c.deps.fetch(
    `${YT}/videos?part=snippet,status,processingDetails&id=${encodeURIComponent(videoId)}`,
    { headers: c.auth }
  );
  if (!res.ok) return fail(await apiError(res, c.token));
  const j = await res.json<{ items?: VideoResource[] }>();
  const v = j.items?.[0];
  if (!v) return fail('Video not found, or not visible to the connected account.', { videoId });
  if (v.snippet.channelId !== ch.id)
    return fail('This video does not belong to the connected UNFADED channel. Refusing.', { videoId });
  return { video: v, channel: ch };
}

/** Writable status fields, copied in full: videos.update(part=status) resets anything omitted. */
function writableStatus(s: VideoResource['status']) {
  const out: Record<string, unknown> = {
    privacyStatus: s.privacyStatus,
    license: s.license,
    embeddable: s.embeddable,
    publicStatsViewable: s.publicStatsViewable,
    // Omitted selfDeclaredMadeForKids / containsSyntheticMedia are PRESERVED by videos.update
    // (API discovery rev 20261203). containsSyntheticMedia is not returned by videos.list, so it is
    // normally omitted here and therefore preserved.
    selfDeclaredMadeForKids: s.selfDeclaredMadeForKids,
    containsSyntheticMedia: s.containsSyntheticMedia,
  };
  if (s.publishAt) out.publishAt = s.publishAt;
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

function writableSnippet(s: VideoResource['snippet']) {
  const out: Record<string, unknown> = {
    title: s.title,
    description: s.description ?? '',
    tags: s.tags ?? [],
    categoryId: s.categoryId,
  };
  if (s.defaultLanguage) out.defaultLanguage = s.defaultLanguage;
  if (s.defaultAudioLanguage) out.defaultAudioLanguage = s.defaultAudioLanguage;
  return out;
}

export function watchUrl(id: string) {
  return `https://www.youtube.com/watch?v=${id}`;
}

function bestThumb(s: VideoResource['snippet']): string | null {
  const t = s.thumbnails ?? {};
  return (t.maxres ?? t.standard ?? t.high ?? t.medium ?? t.default)?.url ?? null;
}

/** Attribution lines in `before` that are missing from `after`. */
export function droppedAttribution(before: string, after: string): string[] {
  return before
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && ATTRIBUTION_RE.test(l))
    .filter((l) => !after.includes(l));
}

/** Exactly one of source_url / source_object_key must be given. */
function sourceChoice(a: {
  source_url?: unknown;
  source_object_key?: unknown;
}): { kind: 'url'; url: string } | { kind: 'key'; key: string } | string {
  const hasUrl = a.source_url !== undefined && a.source_url !== '';
  const hasKey = a.source_object_key !== undefined && a.source_object_key !== '';
  if (hasUrl === hasKey) return 'Provide exactly one of source_url or source_object_key.';
  if (hasKey) {
    if (typeof a.source_object_key !== 'string') return 'source_object_key must be a string.';
    return { kind: 'key', key: a.source_object_key };
  }
  if (typeof a.source_url !== 'string') return 'source_url must be a string.';
  return { kind: 'url', url: a.source_url };
}

async function stagingSource(
  c: Ctx,
  key: string,
  kind: 'video' | 'thumbnail',
  max: number
): Promise<Uint8Array | ToolResult> {
  const r = await readStagingObject(c.deps.staging, key, kind, max, c.deps.stagingManifest);
  return typeof r === 'string' ? fail(r) : r;
}

async function fetchSource(c: Ctx, url: string, max: number): Promise<Uint8Array | ToolResult> {
  // The Google token is never sent to the source host: only plain GETs, no auth headers.
  let current = url;
  let res: Response | null = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const bad = unsafeSourceUrl(current);
    if (bad) return fail(hop ? `Redirect rejected: ${bad}` : bad);
    try {
      res = await c.deps.fetch(current, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS),
      });
    } catch {
      return fail('Could not download the source file.');
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return fail('Source redirect without a Location header.');
      current = new URL(loc, current).toString();
      res = null;
      continue;
    }
    break;
  }
  if (!res) return fail(`Too many redirects (max ${MAX_REDIRECTS}).`);
  if (!res.ok) return fail(`Source download failed (HTTP ${res.status}).`);
  const ct = (res.headers.get('content-type') ?? '').toLowerCase();
  if (/^(text\/|application\/(json|xml|javascript))/.test(ct))
    return fail(`Source returned ${ct.split(';')[0]}, not a media file.`);
  const declared = res.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > max))
    return fail(`Source file is ${declared} bytes; the limit is ${max}.`);
  if (!res.body) return fail('Source file is empty.');
  // Stream with a hard cap, so a missing/false Content-Length cannot exhaust memory.
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return fail(`Source file exceeds the ${max}-byte limit.`);
    }
    chunks.push(value);
  }
  if (total === 0) return fail('Source file is empty.');
  if (declared !== null && Number(declared) !== total)
    return fail('Source download was truncated (size does not match Content-Length).');
  const buf = new Uint8Array(total);
  let o = 0;
  for (const ch of chunks) {
    buf.set(ch, o);
    o += ch.byteLength;
  }
  return buf;
}

// ---------- resumable upload ----------

/**
 * Upload bytes to an existing resumable session. Retries 5xx / network errors by asking the
 * session how many bytes it has (`Content-Range: bytes * /N`) and resuming from there, so a
 * retry never starts a second videos.insert (which would create a duplicate video).
 */
export async function resumableSend(
  c: Ctx,
  sessionUri: string,
  bytes: Uint8Array,
  contentType: string
): Promise<{ id: string; attempts: number } | ToolResult> {
  const total = bytes.byteLength;
  let offset = 0;
  for (let attempt = 1; attempt <= MAX_UPLOAD_ATTEMPTS; attempt++) {
    let res: Response | null = null;
    try {
      res = await c.deps.fetch(sessionUri, {
        method: 'PUT',
        headers: {
          ...c.auth,
          'Content-Type': contentType,
          ...(offset > 0 ? { 'Content-Range': `bytes ${offset}-${total - 1}/${total}` } : {}),
        },
        body: bytes.slice(offset),
      });
    } catch {
      res = null;
    }
    if (res && (res.status === 200 || res.status === 201)) {
      const j = await res.json<{ id?: string }>();
      if (!j.id) return fail('Upload finished but YouTube returned no video ID.');
      return { id: j.id, attempts: attempt };
    }
    if (res && res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
      return fail(await apiError(res, c.token), {
        attempts: attempt,
        note: 'Non-retryable. No video was created by a retry.',
      });
    }
    // Retryable: ask the session for its committed range before resending anything.
    await c.deps.sleep(Math.min(16000, 1000 * 2 ** (attempt - 1)));
    let probe: Response;
    try {
      probe = await c.deps.fetch(sessionUri, {
        method: 'PUT',
        headers: { ...c.auth, 'Content-Range': `bytes */${total}` },
      });
    } catch {
      continue; // keep the same offset, retry
    }
    if (probe.status === 200 || probe.status === 201) {
      const j = await probe.json<{ id?: string }>();
      if (j.id) return { id: j.id, attempts: attempt };
    }
    if (probe.status === 308) {
      const range = probe.headers.get('range'); // e.g. "bytes=0-524287"
      offset = range ? Number(range.split('-')[1]) + 1 : 0;
      continue;
    }
    if (probe.status === 404 || probe.status === 410) {
      return fail(
        'The upload session expired. Nothing was published; start a new upload with the same idempotency_key after checking unfaded_upload_status.',
        { attempts: attempt }
      );
    }
  }
  return fail(
    `Upload did not complete after ${MAX_UPLOAD_ATTEMPTS} attempts. The session may still be resumable; no duplicate was created.`
  );
}

// ---------- tool registration ----------

type Registrar = {
  registerTool: (name: string, def: Record<string, unknown>, handler: (args: any) => Promise<ToolResult>) => unknown;
};

const IDEM_TAG = (key: string) => `unfaded-idem-${key}`;

export function registerWriteTools(server: Registrar, deps: WriteDeps) {
  /** Common guard: token + mcp:write scope. Returns a context or an error result. */
  const guard = (): Ctx | ToolResult => {
    if (!deps.hasWriteScope)
      return fail(
        'This tool needs the mcp:write permission, which this connection was not granted. Reconnect and approve mcp:write.'
      );
    if (!deps.token) return fail('Google access token is missing. Please reconnect Google.');
    return { deps, token: deps.token, auth: { Authorization: `Bearer ${deps.token}` } };
  };

  // 1. upload ---------------------------------------------------------------
  server.registerTool(
    'unfaded_upload_video',
    {
      description:
        'Upload ONE video to the connected UNFADED channel with a resumable upload. Only call this after the user explicitly asked to upload this specific video. ' +
        'Visibility defaults to PRIVATE; "unlisted" is allowed only if the user asked for it; PUBLIC IS NOT ACCEPTED here (use unfaded_publish_video separately). ' +
        'All metadata must come from the user or their approved SEO package; never invent it. ' +
        'Source: EITHER source_url (https download) OR source_object_key (an approved object in the private R2 staging bucket, verified by size, type and SHA-256).',
      inputSchema: {
        source_url: z.string().optional().describe('https URL of the video file (max 100 MB).'),
        source_object_key: z
          .string()
          .optional()
          .describe(`Approved R2 staging object key. Allowed: ${STAGING_VIDEO_KEYS.join(', ')}`),
        idempotency_key: z
          .string()
          .regex(/^[a-z0-9-]{8,40}$/)
          .describe(
            'Stable key for this upload (e.g. a slug). Re-calling with the same key returns the existing video instead of uploading again.'
          ),
        expected_channel_id: z
          .string()
          .describe('Channel ID the user expects (from unfaded_list_channels). Must match the connected channel.'),
        title: z.string().min(1).max(100),
        description: z.string().max(5000),
        tags: z.array(z.string()).max(60).optional(),
        category_id: z
          .string()
          .regex(/^\d+$/)
          .describe('YouTube category ID, e.g. "25" News & Politics, "27" Education.'),
        made_for_kids: z.boolean().describe('Audience declaration. Required; never assume.'),
        contains_synthetic_media: z.boolean().describe('Altered/synthetic content disclosure. Required; never assume.'),
        privacy_status: z.enum(['private', 'unlisted']).default('private'),
        default_language: z.string().optional(),
        sha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional()
          .describe('Optional checksum of the file; upload is refused on mismatch.'),
        allow_duplicate_title: z.boolean().default(false),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (a) => {
      const c = guard();
      if ('content' in c) return c;
      const src = sourceChoice(a);
      if (typeof src === 'string') return fail(src);
      if (src.kind === 'key' && a.sha256 && a.sha256 !== (c.deps.stagingManifest ?? STAGING_OBJECTS)[src.key]?.sha256)
        return fail('sha256 does not match the approved staging object. Nothing uploaded.');
      if ((a.privacy_status as string) === 'public')
        return fail('Public upload is not allowed. Upload private/unlisted, then use unfaded_publish_video.');
      const ch = await myChannel(c);
      if ('content' in ch) return ch;
      if (ch.id !== a.expected_channel_id)
        return fail('expected_channel_id does not match the connected channel. Refusing to upload.', {
          connectedChannel: ch.title,
        });
      const tags: string[] = [...(a.tags ?? [])];
      const tagChars = tags.reduce((n, t) => n + t.length + (t.includes(' ') ? 2 : 0) + 1, 0);
      if (tagChars + IDEM_TAG(a.idempotency_key).length > 500)
        return fail('Tags exceed YouTube’s 500-character limit.');

      // Layer 1+2: in-isolate lock and persistent KV record for (channel, idempotency_key).
      const store = new IdempotencyStore(c.deps.kv, c.deps.now, () => c.deps.sleep(250));
      const claim = await store.claim(ch.id, a.idempotency_key);
      if (claim.status === 'done')
        return ok({
          duplicatePrevented: true,
          reason: 'This idempotency_key already produced a video. Nothing uploaded.',
          videoId: claim.videoId,
          watchUrl: watchUrl(claim.videoId),
        });
      if (claim.status === 'busy')
        return fail(
          'An upload with this idempotency_key is already in progress. Nothing uploaded; check unfaded_upload_status later.',
          { since: new Date(claim.since).toISOString(), retryable: true }
        );
      const titleHash = await sha256Hex(a.title);
      let videoId: string | null = null;
      try {
        if (!a.allow_duplicate_title) {
          const prior = await store.recentTitle(ch.id, titleHash);
          if (prior)
            return fail(
              'A video with the same title was uploaded in the last 24 h. Refusing to create a possible duplicate.',
              { videoId: prior, watchUrl: watchUrl(prior) }
            );
        }
        const result = await (async (): Promise<ToolResult> => {
          // Duplicate prevention: look through recent uploads for the idempotency tag or the same title.
          const up = await c.deps.fetch(`${YT}/channels?part=contentDetails&id=${ch.id}`, { headers: c.auth });
          if (!up.ok) return fail(await apiError(up, c.token));
          const uploads = (await up.json<any>()).items?.[0]?.contentDetails?.relatedPlaylists?.uploads as
            | string
            | undefined;
          if (uploads) {
            const pl = await c.deps.fetch(
              `${YT}/playlistItems?part=contentDetails&maxResults=50&playlistId=${uploads}`,
              { headers: c.auth }
            );
            if (!pl.ok) return fail(await apiError(pl, c.token));
            const ids = ((await pl.json<any>()).items ?? []).map((i: any) => i.contentDetails?.videoId).filter(Boolean);
            if (ids.length) {
              const vr = await c.deps.fetch(`${YT}/videos?part=snippet,status&id=${ids.join(',')}`, {
                headers: c.auth,
              });
              if (!vr.ok) return fail(await apiError(vr, c.token));
              const vids = ((await vr.json<any>()).items ?? []) as VideoResource[];
              const same = vids.find((v) => (v.snippet.tags ?? []).includes(IDEM_TAG(a.idempotency_key)));
              if (same) {
                videoId = same.id;
                return ok({
                  duplicatePrevented: true,
                  reason: 'A video with this idempotency_key already exists. Nothing uploaded.',
                  videoId: same.id,
                  privacyStatus: same.status.privacyStatus,
                  watchUrl: watchUrl(same.id),
                });
              }
              const recent = vids.find(
                (v) =>
                  v.snippet.title === a.title &&
                  c.deps.now() - Date.parse(v.snippet.publishedAt ?? '0') < DUPLICATE_WINDOW_MS
              );
              if (recent && !a.allow_duplicate_title)
                return fail(
                  'A video with the same title was uploaded in the last 24 h. Refusing to create a possible duplicate.',
                  {
                    videoId: recent.id,
                    watchUrl: watchUrl(recent.id),
                    hint: 'Set allow_duplicate_title only if the user confirms a second copy is intended.',
                  }
                );
            }
          }

          const bytes =
            src.kind === 'key'
              ? await stagingSource(c, src.key, 'video', MAX_VIDEO_BYTES)
              : await fetchSource(c, src.url, MAX_VIDEO_BYTES);
          if (!(bytes instanceof Uint8Array)) return bytes;
          const mime = sniffVideo(bytes);
          if (!mime) return fail('The source file is not a recognised video container (MP4/MOV/WebM/AVI).');
          if (a.sha256 && (await sha256Hex(bytes.buffer as ArrayBuffer)) !== a.sha256)
            return fail('sha256 mismatch: the downloaded file is not the expected one. Nothing uploaded.');

          const metadata = {
            snippet: {
              title: a.title,
              description: a.description,
              tags: [...tags, IDEM_TAG(a.idempotency_key)],
              categoryId: a.category_id,
              ...(a.default_language
                ? { defaultLanguage: a.default_language, defaultAudioLanguage: a.default_language }
                : {}),
            },
            status: {
              privacyStatus: a.privacy_status ?? 'private',
              selfDeclaredMadeForKids: a.made_for_kids,
              containsSyntheticMedia: a.contains_synthetic_media,
            },
          };
          const init = await c.deps.fetch(`${YT_UPLOAD}/videos?uploadType=resumable&part=snippet,status`, {
            method: 'POST',
            headers: {
              ...c.auth,
              'Content-Type': 'application/json; charset=UTF-8',
              'X-Upload-Content-Length': String(bytes.byteLength),
              'X-Upload-Content-Type': mime,
            },
            body: JSON.stringify(metadata),
          });
          if (!init.ok)
            return fail(await apiError(init, c.token), { note: 'Upload session was not created. Nothing uploaded.' });
          const session = init.headers.get('location');
          if (!session || !isGoogleUploadSession(session))
            return fail('YouTube did not return a valid upload session. Nothing uploaded.');
          const done = await resumableSend(c, session, bytes, mime);
          if ('content' in done) return done;
          videoId = done.id;
          return ok({
            uploaded: true,
            videoId: done.id,
            privacyStatus: metadata.status.privacyStatus,
            channel: ch.title,
            bytes: bytes.byteLength,
            attempts: done.attempts,
            watchUrl: watchUrl(done.id),
            studioUrl: `https://studio.youtube.com/video/${done.id}/edit`,
            next: 'Processing continues on YouTube. Check unfaded_upload_status before setting a thumbnail. This upload is NOT approval to publish publicly.',
          });
        })();
        return result;
      } finally {
        if (videoId) {
          await store.complete(ch.id, a.idempotency_key, claim.owner, videoId);
          await store.rememberTitle(ch.id, titleHash, videoId);
        } else {
          await store.release(ch.id, a.idempotency_key, claim.owner);
        }
      }
    }
  );

  // 2. thumbnail ------------------------------------------------------------
  server.registerTool(
    'unfaded_set_thumbnail',
    {
      description:
        'Set a custom JPEG/PNG thumbnail (max 2 MB) on a video of the connected channel. Waits for processing if required. ' +
        'Source: EITHER source_url (https download) OR source_object_key (an approved object in the private R2 staging bucket, verified by size, type and SHA-256). Only on explicit user request.',
      inputSchema: {
        video_id: z.string(),
        source_url: z.string().optional(),
        source_object_key: z
          .string()
          .optional()
          .describe(`Approved R2 staging object key. Allowed: ${STAGING_THUMBNAIL_KEYS.join(', ')}`),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (a) => {
      const c = guard();
      if ('content' in c) return c;
      const src = sourceChoice(a);
      if (typeof src === 'string') return fail(src);
      const own = await ownedVideo(c, a.video_id);
      if ('content' in own) return own;
      const p = own.video.processingDetails?.processingStatus;
      if (own.video.status.uploadStatus === 'failed' || own.video.status.uploadStatus === 'rejected' || p === 'failed')
        return fail('The video failed processing on YouTube; a thumbnail cannot be set.', {
          uploadStatus: own.video.status.uploadStatus,
          processingStatus: p,
        });
      if (
        p &&
        p !== 'succeeded' &&
        p !== 'terminated' &&
        own.video.processingDetails?.thumbnailsAvailability !== 'available'
      )
        return fail(
          'The video is still processing. Try again after unfaded_upload_status shows processingStatus "succeeded".',
          { processingStatus: p, retryable: true }
        );
      const img =
        src.kind === 'key'
          ? await stagingSource(c, src.key, 'thumbnail', MAX_THUMB_BYTES)
          : await fetchSource(c, src.url, MAX_THUMB_BYTES);
      if (!(img instanceof Uint8Array)) return img;
      const mime = sniffImage(img);
      if (!mime) return fail('Thumbnail must be a JPEG or PNG file.');
      const res = await c.deps.fetch(`${YT_UPLOAD}/thumbnails/set?videoId=${a.video_id}&uploadType=media`, {
        method: 'POST',
        headers: { ...c.auth, 'Content-Type': mime },
        body: img,
      });
      if (!res.ok) {
        const msg = await apiError(res, c.token);
        const hint =
          res.status === 403
            ? 'The channel may need phone verification for custom thumbnails, or the scope may be insufficient.'
            : undefined;
        return fail(msg, { hint });
      }
      const j = await res.json<any>();
      return ok({
        thumbnailSet: true,
        videoId: a.video_id,
        mime,
        bytes: img.byteLength,
        url: j.items?.[0]?.maxres?.url ?? j.items?.[0]?.default?.url ?? null,
      });
    }
  );

  // 3. metadata ---------------------------------------------------------------
  server.registerTool(
    'unfaded_update_video_metadata',
    {
      description:
        'Change title, description, tags, category, language, audience declaration or synthetic-media disclosure of a connected-channel video. ' +
        'Two-phase: mode "preview" returns the current values, the full diff and a confirmation_token; show the diff to the user, and only after explicit approval call mode "execute" with the same fields and the token. ' +
        'Only fields you pass are changed. Descriptions that drop existing attribution/licence lines are refused. Never invent metadata.',
      inputSchema: {
        video_id: z.string(),
        mode: z.enum(['preview', 'execute']),
        confirmation_token: z.string().optional(),
        title: z.string().min(1).max(100).optional(),
        description: z.string().max(5000).optional(),
        tags: z.array(z.string()).max(60).optional(),
        category_id: z.string().regex(/^\d+$/).optional(),
        default_language: z.string().optional(),
        made_for_kids: z.boolean().optional(),
        contains_synthetic_media: z.boolean().optional(),
      },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (a) => {
      const c = guard();
      if ('content' in c) return c;
      const own = await ownedVideo(c, a.video_id);
      if ('content' in own) return own;
      const v = own.video;
      const change: Record<string, unknown> = {};
      for (const k of [
        'title',
        'description',
        'tags',
        'category_id',
        'default_language',
        'made_for_kids',
        'contains_synthetic_media',
      ])
        if (a[k] !== undefined) change[k] = a[k];
      if (!Object.keys(change).length) return fail('No fields to change were given.');

      const snippet = writableSnippet(v.snippet);
      const status = writableStatus(v.status);
      const before = {
        title: snippet.title,
        description: snippet.description,
        tags: snippet.tags,
        category_id: snippet.categoryId,
        default_language: snippet.defaultLanguage ?? null,
        made_for_kids: status.selfDeclaredMadeForKids ?? v.status.madeForKids ?? null,
        contains_synthetic_media: status.containsSyntheticMedia ?? 'not readable via API',
      };
      const diff = Object.fromEntries(
        Object.entries(change).map(([k, val]) => [k, { from: (before as any)[k], to: val }])
      );

      if (typeof change.description === 'string') {
        const lost = droppedAttribution(String(snippet.description ?? ''), change.description);
        if (lost.length)
          return fail('The new description removes attribution/licence text. Refusing; keep these lines verbatim.', {
            missingLines: lost,
          });
      }
      // Preserve the idempotency tag that guards against duplicate uploads.
      if (Array.isArray(change.tags)) {
        const idem = (v.snippet.tags ?? []).filter((t) => t.startsWith('unfaded-idem-'));
        change.tags = [...(change.tags as string[]).filter((t) => !t.startsWith('unfaded-idem-')), ...idem];
      }

      const token = await confirmationToken(c.token, 'metadata', v.id, v.etag, change, c.deps.now());
      if (a.mode === 'preview')
        return ok({
          preview: true,
          videoId: v.id,
          channel: own.channel.title,
          diff,
          confirmation_token: token,
          note: 'Show this diff to the user. Execute only after explicit approval, with identical fields.',
        });
      const bad = await verifyConfirmation(
        a.confirmation_token,
        c.token,
        'metadata',
        v.id,
        v.etag,
        change,
        c.deps.now()
      );
      if (bad) return fail(bad);

      if (change.title !== undefined) snippet.title = change.title;
      if (change.description !== undefined) snippet.description = change.description;
      if (change.tags !== undefined) snippet.tags = change.tags;
      if (change.category_id !== undefined) snippet.categoryId = change.category_id;
      if (change.default_language !== undefined) snippet.defaultLanguage = change.default_language;
      if (change.made_for_kids !== undefined) status.selfDeclaredMadeForKids = change.made_for_kids;
      if (change.contains_synthetic_media !== undefined)
        status.containsSyntheticMedia = change.contains_synthetic_media;
      const touchStatus = change.made_for_kids !== undefined || change.contains_synthetic_media !== undefined;
      const parts = touchStatus ? 'snippet,status' : 'snippet';
      const res = await c.deps.fetch(`${YT}/videos?part=${parts}`, {
        method: 'PUT',
        headers: { ...c.auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: v.id, snippet, ...(touchStatus ? { status } : {}) }),
      });
      if (!res.ok) return fail(await apiError(res, c.token));
      return ok({ updated: true, videoId: v.id, changed: Object.keys(change) });
    }
  );

  // 4. schedule ---------------------------------------------------------------
  server.registerTool(
    'unfaded_schedule_video',
    {
      description:
        'Schedule a connected-channel video to go public at a user-approved date, time and timezone. YouTube scheduling works by keeping the video PRIVATE with status.publishAt; YouTube makes it public at that moment. ' +
        'Two-phase: mode "preview" returns what will happen and a confirmation_token; execute only after the user explicitly approves that exact date/time/timezone/video. Past times (and times under 15 minutes away) are rejected.',
      inputSchema: {
        video_id: z.string(),
        publish_at_local: z.string().describe('Local wall-clock time, YYYY-MM-DDTHH:MM, as the user stated it.'),
        timezone: z.string().describe('IANA timezone the user stated, e.g. "Africa/Cairo".'),
        mode: z.enum(['preview', 'execute']),
        confirmation_token: z.string().optional(),
      },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (a) => {
      const c = guard();
      if ('content' in c) return c;
      let at: number;
      try {
        at = zonedToUtc(a.publish_at_local, a.timezone);
      } catch (e) {
        return fail((e as Error).message);
      }
      if (at <= c.deps.now()) return fail('That time is in the past. Refusing to schedule.');
      if (at - c.deps.now() < MIN_SCHEDULE_LEAD_MS)
        return fail('Scheduling must be at least 15 minutes in the future.');
      const own = await ownedVideo(c, a.video_id);
      if ('content' in own) return own;
      const v = own.video;
      if (v.status.privacyStatus === 'public') return fail('This video is already public; it cannot be scheduled.');
      const publishAt = new Date(at).toISOString().replace('.000Z', 'Z');
      const change = { publishAt, local: a.publish_at_local, timezone: a.timezone };
      const token = await confirmationToken(c.token, 'schedule', v.id, v.etag, change, c.deps.now());
      const summary = {
        videoId: v.id,
        title: v.snippet.title,
        channel: own.channel.title,
        currentVisibility: v.status.privacyStatus,
        willBecomePublicAt: { local: `${a.publish_at_local} (${a.timezone})`, utc: publishAt },
        mechanism: 'The video is set to PRIVATE with status.publishAt; YouTube switches it to PUBLIC at that time.',
      };
      if (a.mode === 'preview')
        return ok({
          preview: true,
          ...summary,
          confirmation_token: token,
          note: 'Scheduling = approval to go public at that time. Execute only after the user explicitly approves this exact schedule.',
        });
      const bad = await verifyConfirmation(
        a.confirmation_token,
        c.token,
        'schedule',
        v.id,
        v.etag,
        change,
        c.deps.now()
      );
      if (bad) return fail(bad);
      const status = { ...writableStatus(v.status), privacyStatus: 'private', publishAt };
      const res = await c.deps.fetch(`${YT}/videos?part=status`, {
        method: 'PUT',
        headers: { ...c.auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: v.id, status }),
      });
      if (!res.ok) return fail(await apiError(res, c.token));
      return ok({ scheduled: true, ...summary });
    }
  );

  // 5. publish ----------------------------------------------------------------
  server.registerTool(
    'unfaded_publish_video',
    {
      description:
        'Make ONE connected-channel video PUBLIC now. Separate from upload: approval to upload is never approval to publish. ' +
        'Two-phase: mode "preview" returns the final title, description, thumbnail, current and target visibility and the target channel, plus a confirmation_token. ' +
        'Show all of it to the user; call mode "execute" only after the user explicitly approves publishing THIS video publicly.',
      inputSchema: {
        video_id: z.string(),
        mode: z.enum(['preview', 'execute']),
        confirmation_token: z.string().optional(),
      },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (a) => {
      const c = guard();
      if ('content' in c) return c;
      const own = await ownedVideo(c, a.video_id);
      if ('content' in own) return own;
      const v = own.video;
      if (v.status.privacyStatus === 'public')
        return ok({ alreadyPublic: true, videoId: v.id, watchUrl: watchUrl(v.id) });
      if (v.status.uploadStatus !== 'processed')
        return fail(
          'The video has not finished processing; publish after unfaded_upload_status shows uploadStatus "processed".',
          { uploadStatus: v.status.uploadStatus }
        );
      const change = { privacyStatus: 'public' };
      const token = await confirmationToken(c.token, 'publish', v.id, v.etag, change, c.deps.now());
      const summary = {
        targetChannel: own.channel.title,
        targetChannelId: own.channel.id,
        videoId: v.id,
        title: v.snippet.title,
        description: v.snippet.description ?? '',
        thumbnail: bestThumb(v.snippet),
        currentVisibility: v.status.privacyStatus,
        scheduledPublishAt: v.status.publishAt ?? null,
        targetVisibility: 'public',
        madeForKids: v.status.selfDeclaredMadeForKids ?? v.status.madeForKids ?? null,
        containsSyntheticMedia:
          v.status.containsSyntheticMedia ??
          'not readable via API (videos.list does not return it); the value set at upload is preserved',
        watchUrl: watchUrl(v.id),
      };
      if (a.mode === 'preview')
        return ok({
          preview: true,
          ...summary,
          confirmation_token: token,
          note: 'Show every field above to the user. Execute only after explicit approval to publish this video publicly.',
        });
      const bad = await verifyConfirmation(
        a.confirmation_token,
        c.token,
        'publish',
        v.id,
        v.etag,
        change,
        c.deps.now()
      );
      if (bad) return fail(bad);
      const status = writableStatus(v.status);
      delete status.publishAt;
      status.privacyStatus = 'public';
      const res = await c.deps.fetch(`${YT}/videos?part=status`, {
        method: 'PUT',
        headers: { ...c.auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: v.id, status }),
      });
      if (!res.ok) return fail(await apiError(res, c.token));
      return ok({ published: true, ...summary, currentVisibility: 'public' });
    }
  );

  // 5b. staging diagnostics (temporary; R2 get() only, metadata + hashes only) --------
  server.registerTool(
    'unfaded_verify_staging_sources',
    {
      description:
        'TEMPORARY diagnostic. Checks that the two approved objects in the private R2 staging bucket exist and match their expected size, content type and SHA-256. ' +
        'Takes no input, reads only those two fixed keys, returns metadata and hashes only (never file contents or URLs), and makes no YouTube or Google calls. Requires mcp:write.',
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      // Server-side authorization: the same mcp:write gate as the write tools. Hints are not a control.
      const c = guard();
      if ('content' in c) return c;
      if (!c.deps.staging) return fail('The staging bucket binding is not configured on this server.');
      const manifest = c.deps.stagingManifest ?? STAGING_OBJECTS;
      const objects = [];
      for (const key of Object.keys(manifest)) {
        const max = manifest[key].kind === 'video' ? MAX_VIDEO_BYTES : MAX_THUMB_BYTES;
        objects.push(await inspectStagingObject(c.deps.staging, key, max, manifest));
      }
      return ok({ bucketBinding: 'UPLOAD_STAGING', allOk: objects.every((o) => o.ok), objects });
    }
  );

  // 6. status (read-only) -----------------------------------------------------
  server.registerTool(
    'unfaded_upload_status',
    {
      description:
        'Read upload/processing status, privacy, schedule, thumbnail and watch URL of a connected-channel video. Read-only.',
      inputSchema: { video_id: z.string() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (a) => {
      if (!deps.token) return fail('Google access token is missing. Please reconnect Google.');
      const c: Ctx = { deps, token: deps.token, auth: { Authorization: `Bearer ${deps.token}` } };
      const own = await ownedVideo(c, a.video_id);
      if ('content' in own) return own;
      const v = own.video;
      const pp = v.processingDetails?.processingProgress;
      const total = Number(pp?.partsTotal ?? 0);
      return ok({
        videoId: v.id,
        title: v.snippet.title,
        channel: own.channel.title,
        uploadStatus: v.status.uploadStatus ?? 'unknown',
        failureReason: v.status.failureReason ?? v.status.rejectionReason ?? null,
        processingStatus: v.processingDetails?.processingStatus ?? 'unknown',
        processingPercent: total ? Math.round((100 * Number(pp?.partsProcessed ?? 0)) / total) : null,
        processingTimeLeftMs: pp?.timeLeftMs ? Number(pp.timeLeftMs) : null,
        processingFailureReason: v.processingDetails?.processingFailureReason ?? null,
        privacyStatus: v.status.privacyStatus,
        publishAt: v.status.publishAt ?? null,
        thumbnail: bestThumb(v.snippet),
        watchUrl: watchUrl(v.id),
      });
    }
  );
}
