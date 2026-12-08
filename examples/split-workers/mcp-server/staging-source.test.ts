import { describe, it, expect } from 'vitest';
import {
  readStagingObject,
  STAGING_OBJECTS,
  STAGING_VIDEO_KEYS,
  STAGING_THUMBNAIL_KEYS,
  type StagingBucket,
  type StagingObjectSpec,
} from './staging-source';

const VKEY = 'nvidia-11-days/WHY_NVIDIA_TOOK_BACK_ITS_CEO_AFTER_11_DAYS.mp4';
const TKEY = 'nvidia-11-days/THUMBNAIL_1280x720.jpg';
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 1, 2, 3, 4]);
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

const hex = async (b: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');

async function manifest(): Promise<Record<string, StagingObjectSpec>> {
  return {
    [VKEY]: { size: MP4.byteLength, sha256: await hex(MP4), contentType: 'video/mp4', kind: 'video' },
    [TKEY]: { size: JPG.byteLength, sha256: await hex(JPG), contentType: 'image/jpeg', kind: 'thumbnail' },
  };
}

type Stored = { bytes: Uint8Array; contentType?: string; size?: number };

/** Fake bucket that only implements get(); any other property access fails the test. */
function bucket(objects: Record<string, Stored>, log: string[] = []): StagingBucket {
  const impl = {
    async get(key: string) {
      log.push(key);
      const o = objects[key];
      if (!o) return null;
      return {
        size: o.size ?? o.bytes.byteLength,
        httpMetadata: o.contentType === undefined ? {} : { contentType: o.contentType },
        arrayBuffer: async () => o.bytes.slice().buffer,
      };
    },
  };
  return new Proxy(impl, {
    get(t, p) {
      if (p !== 'get' && p !== 'then') throw new Error(`forbidden R2 operation: ${String(p)}`);
      return (t as any)[p];
    },
  }) as StagingBucket;
}

const good = () => ({
  [VKEY]: { bytes: MP4, contentType: 'video/mp4' },
  [TKEY]: { bytes: JPG, contentType: 'image/jpeg' },
});

describe('staging manifest (production values)', () => {
  it('lists exactly the two approved keys with the owner-confirmed sizes and hashes', () => {
    expect(Object.keys(STAGING_OBJECTS).sort()).toEqual([TKEY, VKEY].sort());
    expect(STAGING_OBJECTS[VKEY]).toEqual({
      size: 18161636,
      sha256: 'e2e56a6724fcb9fb53d1b129a4e10f428aadce689287913c57834851f99cc490',
      contentType: 'video/mp4',
      kind: 'video',
    });
    expect(STAGING_OBJECTS[TKEY]).toEqual({
      size: 158532,
      sha256: 'b1d12c5a7843ab6f7b3756824d03c0bdcfe3566bb07d3b4aaad5e502f3f9deb0',
      contentType: 'image/jpeg',
      kind: 'thumbnail',
    });
    expect(STAGING_VIDEO_KEYS).toEqual([VKEY]);
    expect(STAGING_THUMBNAIL_KEYS).toEqual([TKEY]);
    expect(Object.isFrozen(STAGING_OBJECTS)).toBe(true);
  });
});

describe('readStagingObject', () => {
  it('reads both exact keys (get only) and returns verified bytes', async () => {
    const log: string[] = [];
    const m = await manifest();
    const b = bucket(good(), log);
    expect(await readStagingObject(b, VKEY, 'video', 1e8, m)).toEqual(MP4);
    expect(await readStagingObject(b, TKEY, 'thumbnail', 2e6, m)).toEqual(JPG);
    expect(log).toEqual([VKEY, TKEY]);
  });

  it('rejects unknown keys and path traversal without touching R2', async () => {
    const log: string[] = [];
    const m = await manifest();
    const b = bucket(good(), log);
    for (const k of [
      'nvidia-11-days/other.mp4',
      'nvidia-11-days/../secret.mp4',
      '../nvidia-11-days/THUMBNAIL_1280x720.jpg',
      'nvidia-11-days/./THUMBNAIL_1280x720.jpg',
      '/nvidia-11-days/THUMBNAIL_1280x720.jpg',
      'nvidia-11-days//THUMBNAIL_1280x720.jpg',
      'NVIDIA-11-DAYS/THUMBNAIL_1280x720.jpg',
      'nvidia-11-days%2FTHUMBNAIL_1280x720.jpg',
      ` ${TKEY}`,
      `${TKEY}\u0000`,
      'nvidia-11-days/',
      '',
      '__proto__',
      'constructor',
      'toString',
    ])
      expect(await readStagingObject(b, k, 'thumbnail', 2e6, m)).toMatch(/not an approved/);
    expect(await readStagingObject(b, 123 as any, 'video', 1e8, m)).toMatch(/not an approved/);
    expect(log).toEqual([]);
  });

  it('refuses a key used by the wrong tool (video key as thumbnail and vice versa)', async () => {
    const m = await manifest();
    const b = bucket(good());
    expect(await readStagingObject(b, VKEY, 'thumbnail', 2e6, m)).toMatch(/approved thumbnail/);
    expect(await readStagingObject(b, TKEY, 'video', 1e8, m)).toMatch(/approved video/);
  });

  it('rejects missing objects and a missing binding', async () => {
    const m = await manifest();
    expect(await readStagingObject(bucket({}), VKEY, 'video', 1e8, m)).toMatch(/not found/);
    expect(await readStagingObject(undefined, VKEY, 'video', 1e8, m)).toMatch(/binding is not configured/);
  });

  it('rejects wrong size, wrong content type and wrong SHA-256', async () => {
    const m = await manifest();
    const tampered = new Uint8Array(MP4);
    tampered[15] = 9;
    expect(
      await readStagingObject(
        bucket({ [VKEY]: { bytes: MP4, contentType: 'video/mp4', size: 99 } }),
        VKEY,
        'video',
        1e8,
        m
      )
    ).toMatch(/size mismatch/);
    expect(
      await readStagingObject(
        bucket({ [VKEY]: { bytes: MP4.slice(0, 10), contentType: 'video/mp4', size: MP4.byteLength } }),
        VKEY,
        'video',
        1e8,
        m
      )
    ).toMatch(/truncated/);
    expect(
      await readStagingObject(
        bucket({ [VKEY]: { bytes: MP4, contentType: 'application/octet-stream' } }),
        VKEY,
        'video',
        1e8,
        m
      )
    ).toMatch(/content type mismatch/);
    expect(await readStagingObject(bucket({ [VKEY]: { bytes: MP4 } }), VKEY, 'video', 1e8, m)).toMatch(
      /content type mismatch/
    );
    expect(
      await readStagingObject(bucket({ [VKEY]: { bytes: tampered, contentType: 'video/mp4' } }), VKEY, 'video', 1e8, m)
    ).toMatch(/sha256 mismatch/);
    expect(
      await readStagingObject(
        bucket({ [VKEY]: { bytes: MP4, contentType: 'video/mp4; charset=binary' } }),
        VKEY,
        'video',
        1e8,
        m
      )
    ).toEqual(MP4);
  });

  it('enforces the byte limit before reading', async () => {
    const log: string[] = [];
    const m = await manifest();
    expect(await readStagingObject(bucket(good(), log), VKEY, 'video', 4, m)).toMatch(/limit is 4/);
    expect(log).toEqual([]);
  });

  it('turns an R2 error into a plain refusal', async () => {
    const m = await manifest();
    const b = {
      get: async () => {
        throw new Error('boom internal detail');
      },
    } as StagingBucket;
    expect(await readStagingObject(b, VKEY, 'video', 1e8, m)).toBe('Could not read the staging object.');
  });

  it('matches the real local Nvidia files when they are present', async () => {
    const fsMod = 'node:fs'; // dynamic: node types are not part of this package's tsconfig
    const fs = (await import(fsMod)) as { existsSync: (p: string) => boolean; readFileSync: (p: string) => Uint8Array };
    const files: Record<string, string> = {
      [VKEY]: '/home/user/productions/short-nvidia-11-days/Final/WHY_NVIDIA_TOOK_BACK_ITS_CEO_AFTER_11_DAYS.mp4',
      [TKEY]: '/home/user/productions/short-nvidia-11-days/Metadata/THUMBNAIL_1280x720.jpg',
    };
    if (!Object.values(files).every((p) => fs.existsSync(p))) return; // CI: files not available
    const store: Record<string, Stored> = {};
    for (const [k, p] of Object.entries(files))
      store[k] = { bytes: new Uint8Array(fs.readFileSync(p)), contentType: STAGING_OBJECTS[k].contentType };
    const v = await readStagingObject(bucket(store), VKEY, 'video', 100 * 1024 * 1024);
    const t = await readStagingObject(bucket(store), TKEY, 'thumbnail', 2 * 1024 * 1024);
    expect(v).toBeInstanceOf(Uint8Array);
    expect(t).toBeInstanceOf(Uint8Array);
  });
});

describe('inspectStagingObject', () => {
  it('refuses keys outside the manifest without calling R2', async () => {
    const { inspectStagingObject } = await import('./staging-source');
    const log: string[] = [];
    for (const k of [
      'nvidia-11-days/x.jpg',
      '../' + TKEY,
      '__proto__',
      'nvidia-11-days/../' + 'THUMBNAIL_1280x720.jpg',
    ])
      await expect(inspectStagingObject(bucket(good(), log), k, 1e8, await manifest())).rejects.toThrow(
        /not an approved/
      );
    expect(log).toEqual([]);
  });
  it('does not read objects over the size limit', async () => {
    const { inspectStagingObject } = await import('./staging-source');
    const r = await inspectStagingObject(bucket(good()), VKEY, 4, await manifest());
    expect(r.found.sha256).toBeNull();
    expect(r.ok).toBe(false);
  });
  it('verifies the real local Nvidia files against the production definitions when present', async () => {
    const { inspectStagingObject } = await import('./staging-source');
    const fsMod = 'node:fs';
    const fs = (await import(fsMod)) as { existsSync: (p: string) => boolean; readFileSync: (p: string) => Uint8Array };
    const files: Record<string, string> = {
      [VKEY]: '/home/user/productions/short-nvidia-11-days/Final/WHY_NVIDIA_TOOK_BACK_ITS_CEO_AFTER_11_DAYS.mp4',
      [TKEY]: '/home/user/productions/short-nvidia-11-days/Metadata/THUMBNAIL_1280x720.jpg',
    };
    if (!Object.values(files).every((p) => fs.existsSync(p))) return;
    const store: Record<string, Stored> = {};
    for (const [k, p] of Object.entries(files))
      store[k] = { bytes: new Uint8Array(fs.readFileSync(p)), contentType: STAGING_OBJECTS[k].contentType };
    for (const k of [VKEY, TKEY])
      expect((await inspectStagingObject(bucket(store), k, 100 * 1024 * 1024)).ok).toBe(true);
  });
});
