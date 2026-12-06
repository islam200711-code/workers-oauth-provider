/**
 * Read-only source resolver for the private R2 staging bucket (binding UPLOAD_STAGING,
 * bucket `unfaded-upload-staging`).
 *
 * Security model
 * - The R2 binding itself is NOT read-only: Worker code holding it could put/delete/list.
 *   This module therefore only ever calls `get()`, and the type it accepts (`StagingBucket`)
 *   exposes nothing else, so other operations do not type-check here.
 * - Only exact keys present in the manifest are readable. There is no prefix matching, no
 *   normalisation and no user-built path: anything that is not byte-for-byte one of the
 *   approved keys (including traversal such as `nvidia-11-days/../x`) is refused before R2
 *   is touched.
 * - Every object is checked for existence, exact size, expected content type and SHA-256
 *   before its bytes are returned. Nothing is exposed over HTTP; the bytes only flow into
 *   the YouTube upload/thumbnail calls of the write tools.
 */

export interface StagingObjectSpec {
  /** Exact size in bytes. */
  size: number;
  /** Lower-case hex SHA-256 of the full object. */
  sha256: string;
  /** Content type the object must carry in R2 (httpMetadata.contentType). */
  contentType: string;
  /** Which tool may use the object. */
  kind: 'video' | 'thumbnail';
}

/** Minimal shape of an R2 object body (subset of R2ObjectBody). */
export interface StagingObject {
  size: number;
  httpMetadata?: { contentType?: string };
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** Only `get` is exposed on purpose (subset of R2Bucket). */
export interface StagingBucket {
  get(key: string): Promise<StagingObject | null>;
}

/** Approved staging objects (owner-confirmed manifest, SHA256_MANIFEST.txt, 2026-12-06). */
export const STAGING_OBJECTS: Readonly<Record<string, StagingObjectSpec>> = Object.freeze({
  'nvidia-11-days/WHY_NVIDIA_TOOK_BACK_ITS_CEO_AFTER_11_DAYS.mp4': {
    size: 18_161_636,
    sha256: 'e2e56a6724fcb9fb53d1b129a4e10f428aadce689287913c57834851f99cc490',
    contentType: 'video/mp4',
    kind: 'video',
  },
  'nvidia-11-days/THUMBNAIL_1280x720.jpg': {
    size: 158_532,
    sha256: 'b1d12c5a7843ab6f7b3756824d03c0bdcfe3566bb07d3b4aaad5e502f3f9deb0',
    contentType: 'image/jpeg',
    kind: 'thumbnail',
  },
});

export const STAGING_VIDEO_KEYS = Object.keys(STAGING_OBJECTS).filter((k) => STAGING_OBJECTS[k].kind === 'video');
export const STAGING_THUMBNAIL_KEYS = Object.keys(STAGING_OBJECTS).filter(
  (k) => STAGING_OBJECTS[k].kind === 'thumbnail'
);

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Read one approved object. Returns the bytes, or an error message (never throws for
 * expected failures). `manifest` is injectable for tests; production uses STAGING_OBJECTS.
 */
export async function readStagingObject(
  bucket: StagingBucket | undefined,
  key: string,
  kind: StagingObjectSpec['kind'],
  maxBytes: number,
  manifest: Readonly<Record<string, StagingObjectSpec>> = STAGING_OBJECTS
): Promise<Uint8Array | string> {
  if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(manifest, key))
    return 'source_object_key is not an approved staging object.';
  const spec = manifest[key];
  if (spec.kind !== kind) return `source_object_key is not an approved ${kind} object.`;
  if (spec.size > maxBytes) return `Staging object is ${spec.size} bytes; the limit is ${maxBytes}.`;
  if (!bucket) return 'The staging bucket binding is not configured on this server.';

  let obj: StagingObject | null;
  try {
    obj = await bucket.get(key);
  } catch {
    return 'Could not read the staging object.';
  }
  if (!obj) return 'Staging object not found.';
  if (obj.size !== spec.size)
    return `Staging object size mismatch (expected ${spec.size} bytes, found ${obj.size}). Nothing uploaded.`;
  const ct = (obj.httpMetadata?.contentType ?? '').split(';')[0].trim().toLowerCase();
  if (ct !== spec.contentType)
    return `Staging object content type mismatch (expected ${spec.contentType}, found ${ct || 'none'}). Nothing uploaded.`;

  const buf = await obj.arrayBuffer();
  if (buf.byteLength !== spec.size) return 'Staging object was truncated while reading. Nothing uploaded.';
  if ((await sha256Hex(buf)) !== spec.sha256)
    return 'Staging object sha256 mismatch: it is not the approved file. Nothing uploaded.';
  return new Uint8Array(buf);
}

/** Metadata-only report for one approved key. Never contains object bytes or URLs. */
export interface StagingInspection {
  key: string;
  exists: boolean;
  expected: { size: number; contentType: string; sha256: string };
  found: { size: number | null; contentType: string | null; sha256: string | null };
  match: { size: boolean; contentType: boolean; sha256: boolean };
  ok: boolean;
  error?: string;
}

/**
 * Diagnostic: read one approved key with get() and report size, content type and SHA-256.
 * Unlike readStagingObject it keeps going after a mismatch so the report shows every field,
 * but it never returns the bytes. Objects larger than `maxBytes` are not read (hash = null).
 */
export async function inspectStagingObject(
  bucket: StagingBucket,
  key: string,
  maxBytes: number,
  manifest: Readonly<Record<string, StagingObjectSpec>> = STAGING_OBJECTS
): Promise<StagingInspection> {
  if (!Object.prototype.hasOwnProperty.call(manifest, key)) throw new Error('not an approved staging object');
  const spec = manifest[key];
  const report: StagingInspection = {
    key,
    exists: false,
    expected: { size: spec.size, contentType: spec.contentType, sha256: spec.sha256 },
    found: { size: null, contentType: null, sha256: null },
    match: { size: false, contentType: false, sha256: false },
    ok: false,
  };
  let obj: StagingObject | null;
  try {
    obj = await bucket.get(key);
  } catch {
    return { ...report, error: 'Could not read the staging object.' };
  }
  if (!obj) return { ...report, error: 'Staging object not found.' };
  report.exists = true;
  report.found.size = obj.size;
  report.found.contentType = (obj.httpMetadata?.contentType ?? '').split(';')[0].trim().toLowerCase() || null;
  if (obj.size <= maxBytes) {
    const buf = await obj.arrayBuffer();
    report.found.sha256 = await sha256Hex(buf);
    if (buf.byteLength !== obj.size) report.error = 'Object was truncated while reading.';
  } else {
    report.error = `Object exceeds ${maxBytes} bytes; not read.`;
  }
  report.match = {
    size: report.found.size === spec.size,
    contentType: report.found.contentType === spec.contentType,
    sha256: report.found.sha256 === spec.sha256,
  };
  report.ok = report.match.size && report.match.contentType && report.match.sha256 && !report.error;
  return report;
}
