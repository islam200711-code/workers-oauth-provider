// UNFADED channel inventory + community tools (v1.4.0, 2026-12-07).
//   unfaded_list_uploads           READ-ONLY  full upload inventory via the uploads playlist (public, private, unlisted)
//   unfaded_list_channel_comments  READ-ONLY  comment threads (channel-wide or one video) + all replies, paginated
//   unfaded_reply_to_comment       WRITE      one reply via comments.insert; needs mcp:write; never deletes/hides/moderates
// Uses the existing Google grant only. Google errors are returned verbatim (e.g. 403 insufficientPermissions
// if the grant lacks youtube.force-ssl, which Google documents for the comments endpoints).
import { z } from 'zod';

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
export interface CommunityDeps {
  token?: string;
  hasWriteScope: boolean;
  fetch: Fetch;
}
interface ToolServer {
  registerTool(name: string, def: unknown, handler: (args: any) => Promise<any>): unknown;
}

const YT = 'https://www.googleapis.com/youtube/v3';
const out = (obj: unknown, isError = false) => ({
  ...(isError ? { isError: true } : {}),
  content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
});

type ApiResult = { ok: true; body: any } | { ok: false; status: number; error: unknown; endpoint: string };

async function call(
  deps: CommunityDeps,
  path: string,
  params: Record<string, string>,
  init?: RequestInit
): Promise<ApiResult> {
  const endpoint = `${YT}/${path}?${new URLSearchParams(params)}`;
  const res = await deps.fetch(endpoint, {
    ...init,
    headers: { Authorization: `Bearer ${deps.token}`, ...(init?.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  const raw = await res.text();
  let body: any = raw;
  try {
    body = JSON.parse(raw);
  } catch {
    /* keep raw */
  }
  if (!res.ok) return { ok: false, status: res.status, error: body?.error ?? body, endpoint: `${YT}/${path}` };
  return { ok: true, body };
}

/** Page through a list endpoint until no nextPageToken or maxPages reached. */
async function pages(deps: CommunityDeps, path: string, params: Record<string, string>, maxPages: number) {
  const items: any[] = [];
  let token: string | undefined;
  for (let i = 0; i < maxPages; i++) {
    const r = await call(deps, path, { ...params, ...(token ? { pageToken: token } : {}) });
    if (!r.ok) return { items, error: r, truncated: false };
    items.push(...(r.body.items ?? []));
    token = r.body.nextPageToken;
    if (!token) return { items, truncated: false };
  }
  return { items, truncated: true };
}

const iso8601ToSeconds = (d?: string) => {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(d ?? '');
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : null;
};

const mapComment = (c: any) => ({
  commentId: c.id,
  parentId: c.snippet?.parentId ?? null,
  videoId: c.snippet?.videoId ?? null,
  author: c.snippet?.authorDisplayName,
  authorChannelId: c.snippet?.authorChannelId?.value ?? null,
  text: c.snippet?.textOriginal ?? c.snippet?.textDisplay,
  publishedAt: c.snippet?.publishedAt,
  updatedAt: c.snippet?.updatedAt,
  likeCount: c.snippet?.likeCount ?? 0,
});

export function registerCommunityTools(server: ToolServer, deps: CommunityDeps) {
  const noToken = () => out({ error: 'Google access token is missing. Please reconnect Google.' }, true);

  server.registerTool(
    'unfaded_list_uploads',
    {
      description:
        'READ-ONLY. Complete upload inventory of the connected UNFADED channel through its uploads playlist (channels.list mine → playlistItems.list, paginated → videos.list). Includes public, private and unlisted videos the owner can see, with privacy, upload/processing status, duration, definition, tags, description, thumbnails and public statistics. Playlist items whose video no longer returns metadata are listed separately as unavailable.',
      inputSchema: {
        includeDescription: z.boolean().optional().describe('Include full descriptions (default true)'),
      },
    },
    async ({ includeDescription = true }) => {
      if (!deps.token) return noToken();
      const ch = await call(deps, 'channels', { part: 'id,snippet,contentDetails,statistics', mine: 'true' });
      if (!ch.ok) return out({ step: 'channels.list', ...ch }, true);
      const channel = ch.body.items?.[0];
      const uploads = channel?.contentDetails?.relatedPlaylists?.uploads;
      if (!uploads) return out({ error: 'No uploads playlist returned for the authenticated channel.' }, true);
      const pl = await pages(
        deps,
        'playlistItems',
        { part: 'contentDetails,snippet,status', playlistId: uploads, maxResults: '50' },
        40
      );
      if (pl.error) return out({ step: 'playlistItems.list', ...pl.error }, true);
      const ids = [...new Set(pl.items.map((i) => i.contentDetails?.videoId).filter(Boolean))] as string[];
      const videos: any[] = [];
      for (let i = 0; i < ids.length; i += 50) {
        const v = await call(deps, 'videos', {
          part: 'snippet,contentDetails,status,statistics,processingDetails',
          id: ids.slice(i, i + 50).join(','),
          maxResults: '50',
        });
        if (!v.ok) return out({ step: 'videos.list', ...v }, true);
        videos.push(...(v.body.items ?? []));
      }
      const found = new Set(videos.map((v) => v.id));
      const rows = videos.map((v) => ({
        videoId: v.id,
        url: `https://www.youtube.com/watch?v=${v.id}`,
        title: v.snippet?.title,
        publishedAt: v.snippet?.publishedAt,
        privacyStatus: v.status?.privacyStatus,
        publishAt: v.status?.publishAt ?? null,
        uploadStatus: v.status?.uploadStatus,
        processingStatus: v.processingDetails?.processingStatus ?? null,
        durationSeconds: iso8601ToSeconds(v.contentDetails?.duration),
        definition: v.contentDetails?.definition,
        caption: v.contentDetails?.caption,
        madeForKids: v.status?.madeForKids,
        tags: v.snippet?.tags ?? [],
        ...(includeDescription ? { description: v.snippet?.description } : {}),
        thumbnails: Object.fromEntries(Object.entries(v.snippet?.thumbnails ?? {}).map(([k, t]: any) => [k, t.url])),
        viewCount: v.statistics?.viewCount ?? null,
        likeCount: v.statistics?.likeCount ?? null,
        commentCount: v.statistics?.commentCount ?? null,
      }));
      const unavailable = pl.items
        .filter((i) => !found.has(i.contentDetails?.videoId))
        .map((i) => ({
          videoId: i.contentDetails?.videoId,
          playlistTitle: i.snippet?.title,
          playlistItemPrivacy: i.status?.privacyStatus,
        }));
      const byPrivacy = rows.reduce<Record<string, number>>(
        (a, r) => ((a[r.privacyStatus ?? 'unknown'] = (a[r.privacyStatus ?? 'unknown'] ?? 0) + 1), a),
        {}
      );
      return out({
        tool: 'UNFADED Upload Inventory',
        channelId: channel.id,
        channelTitle: channel.snippet?.title,
        channelVideoCount: channel.statistics?.videoCount ?? null,
        uploadsPlaylistId: uploads,
        playlistItemCount: pl.items.length,
        uniqueVideoIds: ids.length,
        videosWithMetadata: rows.length,
        byPrivacy,
        truncated: pl.truncated,
        videos: rows,
        unavailable,
        notes: [
          'channelVideoCount (channels.list) counts public videos only; the uploads playlist includes private and unlisted uploads for the owner.',
          'definition "hd" does not distinguish 1080p from 2160p; verify 2160p in the player or Studio.',
          'Resolution, end screens, cards and Related video are not exposed by the Data API.',
        ],
      });
    }
  );

  server.registerTool(
    'unfaded_list_channel_comments',
    {
      description:
        'READ-ONLY. Comment threads on the connected UNFADED channel (all videos) or on ONE video, with top-level comments and replies (commentThreads.list + comments.list for threads with more replies than the thread returns). Paginated. Returns comment ID, parent ID, video ID, author, text, dates, likes, reply count and whether the channel has already replied. Google errors are returned verbatim.',
      inputSchema: {
        videoId: z.string().min(6).optional().describe('Restrict to one video; omit for the whole channel'),
        maxThreads: z.number().int().min(1).max(500).optional().describe('Maximum threads to return (default 100)'),
        order: z.enum(['time', 'relevance']).optional().describe('Default time (newest first)'),
      },
    },
    async ({ videoId, maxThreads = 100, order = 'time' }) => {
      if (!deps.token) return noToken();
      let channelId: string | undefined;
      const ch = await call(deps, 'channels', { part: 'id', mine: 'true' });
      if (!ch.ok) return out({ step: 'channels.list', ...ch }, true);
      channelId = ch.body.items?.[0]?.id;
      const params: Record<string, string> = {
        part: 'id,snippet,replies',
        maxResults: '100',
        order,
        textFormat: 'plainText',
        ...(videoId ? { videoId } : { allThreadsRelatedToChannelId: channelId ?? '' }),
      };
      const res = await pages(deps, 'commentThreads', params, Math.ceil(maxThreads / 100));
      if (res.error) return out({ step: 'commentThreads.list', ...res.error }, true);
      const threads = [];
      for (const t of res.items.slice(0, maxThreads)) {
        const top = t.snippet?.topLevelComment;
        const total = t.snippet?.totalReplyCount ?? 0;
        let replies = (t.replies?.comments ?? []).map(mapComment);
        if (total > replies.length) {
          const more = await pages(
            deps,
            'comments',
            { part: 'id,snippet', parentId: top.id, maxResults: '100', textFormat: 'plainText' },
            10
          );
          if (!more.error) replies = more.items.map(mapComment);
        }
        threads.push({
          threadId: t.id,
          ...mapComment({ ...top, snippet: { ...top?.snippet, videoId: t.snippet?.videoId } }),
          totalReplyCount: total,
          channelHasReplied: replies.some((r: any) => r.authorChannelId && r.authorChannelId === channelId),
          isFromChannel: top?.snippet?.authorChannelId?.value === channelId,
          replies,
        });
      }
      return out({
        tool: 'UNFADED Channel Comments',
        scope: videoId ? `video ${videoId}` : 'whole channel',
        channelId,
        threadCount: threads.length,
        truncated: res.truncated || res.items.length > maxThreads,
        unansweredFromViewers: threads.filter((t) => !t.isFromChannel && !t.channelHasReplied).length,
        threads,
      });
    }
  );

  server.registerTool(
    'unfaded_reply_to_comment',
    {
      description:
        'WRITE. Post ONE public reply to ONE existing top-level comment on the UNFADED channel (comments.insert). Only for comments that fall in the owner-approved autonomous categories (appreciation, factual question answered by the video sources, clarification, neutral discussion of established facts, constructive non-sensitive feedback) or a reply the owner explicitly approved. Never posts test comments; never deletes, hides, reports or moderates. A reply counts as posted only when this tool returns the new comment ID.',
      inputSchema: {
        parentCommentId: z.string().min(10).describe('ID of the top-level comment being answered'),
        text: z.string().min(2).max(1500).describe('Reply text, written for this specific comment'),
        policyCategory: z
          .enum([
            'appreciation',
            'factual_question',
            'clarification',
            'neutral_discussion',
            'constructive_feedback',
            'owner_approved',
          ])
          .describe('Why this reply may be posted under the UNFADED community policy'),
      },
    },
    async ({ parentCommentId, text, policyCategory }) => {
      if (!deps.hasWriteScope)
        return out({ error: 'This tool needs the mcp:write permission, which this connection was not granted.' }, true);
      if (!deps.token) return noToken();
      const reply = text.trim();
      if (reply.length < 2) return out({ posted: false, error: 'Reply text is empty.' }, true);
      // Server-side guard 1: the parent must be an existing TOP-LEVEL comment on a video of the connected channel.
      const ch = await call(deps, 'channels', { part: 'id', mine: 'true' });
      if (!ch.ok) return out({ posted: false, step: 'channels.list', ...ch }, true);
      const myChannel = ch.body.items?.[0]?.id;
      const th = await call(deps, 'commentThreads', { part: 'snippet', id: parentCommentId, textFormat: 'plainText' });
      if (!th.ok) return out({ posted: false, step: 'commentThreads.list', ...th }, true);
      const thread = th.body.items?.[0];
      if (!thread)
        return out(
          { posted: false, error: 'Parent is not an existing top-level comment thread; nothing was posted.' },
          true
        );
      const owner = thread.snippet?.channelId ?? thread.snippet?.topLevelComment?.snippet?.channelId;
      if (!myChannel || owner !== myChannel)
        return out(
          {
            posted: false,
            error: 'Parent comment is not on a video of the connected UNFADED channel; nothing was posted.',
          },
          true
        );
      // Server-side guard 2: no duplicate reply (same text already posted by the channel under this parent).
      const existing = await pages(
        deps,
        'comments',
        { part: 'snippet', parentId: parentCommentId, maxResults: '100', textFormat: 'plainText' },
        10
      );
      if (existing.error) return out({ posted: false, step: 'comments.list', ...existing.error }, true);
      const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
      if (
        existing.items.some(
          (c) => c.snippet?.authorChannelId?.value === myChannel && norm(c.snippet?.textOriginal ?? '') === norm(reply)
        )
      )
        return out(
          {
            posted: false,
            error: 'Duplicate: the channel already posted this reply under this comment; nothing was posted.',
          },
          true
        );
      const r = await call(
        deps,
        'comments',
        { part: 'snippet' },
        {
          method: 'POST',
          body: JSON.stringify({ snippet: { parentId: parentCommentId, textOriginal: reply } }),
        }
      );
      if (!r.ok) return out({ posted: false, step: 'comments.insert', ...r }, true);
      return out({
        posted: true,
        replyCommentId: r.body.id,
        parentCommentId,
        policyCategory,
        publishedAt: r.body.snippet?.publishedAt ?? null,
        text: r.body.snippet?.textOriginal ?? reply,
        videoId: thread.snippet?.videoId ?? null,
        apiResponse: r.body,
      });
    }
  );
}
