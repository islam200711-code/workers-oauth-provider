/**
 * Upload idempotency for unfaded_upload_video.
 *
 * Layer 1 (always on): an in-isolate lock map. Concurrent calls with the same key that land in
 * the same Worker isolate are serialised; the second one is refused while the first runs.
 *
 * Layer 2 (when the UPLOAD_IDEMPOTENCY KV binding exists): a persistent record per
 * channel + idempotency key that survives isolates, restarts and retries:
 *   in_progress -> done(videoId)        (30-day retention)
 *   in_progress -> released on failure  (key can be retried)
 * plus a 24 h title fingerprint per channel.
 *
 * KV is eventually consistent and has no compare-and-swap, so Layer 2 uses
 * write-then-read-back ownership. It closes the realistic duplicate cases (retries, re-calls,
 * a lost response) but is not a strict distributed lock across data centres; a Durable Object
 * is the strict alternative. YouTube-side checks (idempotency tag + same-title window) remain
 * as Layer 3.
 */

export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export type Claim =
  | { status: 'claimed'; owner: string }
  | { status: 'done'; videoId: string }
  | { status: 'busy'; since: number };

interface Rec {
  state: 'in_progress' | 'done';
  owner: string;
  at: number;
  videoId?: string;
}

export const IN_PROGRESS_TTL_S = 2 * 60 * 60; // a stuck upload frees the key after 2 h
export const DONE_TTL_S = 30 * 24 * 60 * 60;
export const TITLE_TTL_S = 24 * 60 * 60;

const local = new Map<string, string>(); // key -> owner (Layer 1)

export class IdempotencyStore {
  constructor(
    private kv: KvLike | undefined,
    private now: () => number,
    private settle: () => Promise<void> = async () => {}
  ) {}

  get persistent() {
    return !!this.kv;
  }

  private k(channelId: string, key: string) {
    return `idem:${channelId}:${key}`;
  }

  async claim(channelId: string, key: string): Promise<Claim> {
    const id = this.k(channelId, key);
    if (local.has(id)) return { status: 'busy', since: this.now() };
    const owner = crypto.randomUUID();
    local.set(id, owner);
    if (!this.kv) return { status: 'claimed', owner };
    try {
      const prev = await this.read(id);
      if (prev?.state === 'done' && prev.videoId) {
        local.delete(id);
        return { status: 'done', videoId: prev.videoId };
      }
      if (prev?.state === 'in_progress') {
        local.delete(id);
        return { status: 'busy', since: prev.at };
      }
      const rec: Rec = { state: 'in_progress', owner, at: this.now() };
      await this.kv.put(id, JSON.stringify(rec), { expirationTtl: IN_PROGRESS_TTL_S });
      await this.settle();
      const back = await this.read(id);
      if (!back || back.owner !== owner) {
        local.delete(id);
        return back?.state === 'done' && back.videoId
          ? { status: 'done', videoId: back.videoId }
          : { status: 'busy', since: back?.at ?? this.now() };
      }
      return { status: 'claimed', owner };
    } catch (e) {
      local.delete(id);
      throw e;
    }
  }

  async complete(channelId: string, key: string, owner: string, videoId: string) {
    const id = this.k(channelId, key);
    local.delete(id);
    if (this.kv)
      await this.kv.put(id, JSON.stringify({ state: 'done', owner, at: this.now(), videoId } satisfies Rec), {
        expirationTtl: DONE_TTL_S,
      });
  }

  /** Free the key after a failure that created no video, so the user can retry. */
  async release(channelId: string, key: string, owner: string) {
    const id = this.k(channelId, key);
    if (local.get(id) === owner) local.delete(id);
    if (!this.kv) return;
    const cur = await this.read(id);
    if (cur?.owner === owner && cur.state === 'in_progress') await this.kv.delete(id);
  }

  async recentTitle(channelId: string, titleHash: string): Promise<string | null> {
    return this.kv ? this.kv.get(`title:${channelId}:${titleHash}`) : null;
  }

  async rememberTitle(channelId: string, titleHash: string, videoId: string) {
    if (this.kv) await this.kv.put(`title:${channelId}:${titleHash}`, videoId, { expirationTtl: TITLE_TTL_S });
  }

  private async read(id: string): Promise<Rec | null> {
    const raw = await this.kv!.get(id);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as Rec;
    } catch {
      return null;
    }
  }
}

/** Test hook: clear Layer 1 between tests. */
export function _resetLocalLocks() {
  local.clear();
}
