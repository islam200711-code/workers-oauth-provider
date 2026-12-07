import { describe, it, expect } from 'vitest';
import { registerCommunityTools } from './channel-community';

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
function harness(respond: (url: URL, init?: RequestInit) => Response, hasWriteScope = false) {
  const tools = new Map<string, any>();
  const calls: Array<{ url: URL; init?: RequestInit }> = [];
  registerCommunityTools({ registerTool: (n: string, _d: unknown, h: any) => tools.set(n, h) }, {
    token: 'ya29.TEST', hasWriteScope,
    fetch: async (u: string, init?: RequestInit) => {
      expect((init?.headers as any).Authorization).toBe('Bearer ya29.TEST');
      const url = new URL(u); calls.push({ url, init }); return respond(url, init);
    },
  });
  return { tools, calls };
}
const parse = (r: any) => JSON.parse(r.content[0].text);

describe('unfaded_list_uploads', () => {
  it('walks the uploads playlist across pages, batches videos.list and separates unavailable items', async () => {
    const { tools, calls } = harness((u) => {
      const p = u.pathname.split('/').pop();
      if (p === 'channels') return json({ items: [{ id: 'UC1', snippet: { title: 'UNFADED' }, statistics: { videoCount: '2' }, contentDetails: { relatedPlaylists: { uploads: 'UU1' } } }] });
      if (p === 'playlistItems') return u.searchParams.get('pageToken')
        ? json({ items: [{ contentDetails: { videoId: 'gone1234567' }, snippet: { title: 'Deleted video' }, status: { privacyStatus: 'private' } }] })
        : json({ nextPageToken: 'P2', items: [{ contentDetails: { videoId: 'pub12345678' } }, { contentDetails: { videoId: 'prv12345678' } }] });
      if (p === 'videos') return json({ items: [
        { id: 'pub12345678', snippet: { title: 'A', tags: ['x'] }, contentDetails: { duration: 'PT5M7S', definition: 'hd' }, status: { privacyStatus: 'public', uploadStatus: 'processed' }, processingDetails: { processingStatus: 'succeeded' }, statistics: { commentCount: '3' } },
        { id: 'prv12345678', snippet: { title: 'B' }, contentDetails: { duration: 'PT45S' }, status: { privacyStatus: 'private', uploadStatus: 'uploaded' } },
      ] });
      throw new Error('unexpected ' + u);
    });
    const r = parse(await tools.get('unfaded_list_uploads')({}));
    expect(r.playlistItemCount).toBe(3);
    expect(r.videosWithMetadata).toBe(2);
    expect(r.byPrivacy).toEqual({ public: 1, private: 1 });
    expect(r.videos[0].durationSeconds).toBe(307);
    expect(r.unavailable).toEqual([{ videoId: 'gone1234567', playlistTitle: 'Deleted video', playlistItemPrivacy: 'private' }]);
    expect(calls.filter((c) => c.url.pathname.endsWith('/videos'))[0].url.searchParams.get('id')).toBe('pub12345678,prv12345678,gone1234567');
    expect(calls.every((c) => (c.init?.method ?? 'GET') === 'GET')).toBe(true);
  });
  it('returns Google errors verbatim', async () => {
    const { tools } = harness(() => json({ error: { code: 403, message: 'Insufficient Permission' } }, 403));
    const r = await tools.get('unfaded_list_uploads')({});
    expect(r.isError).toBe(true);
    expect(parse(r).error.message).toBe('Insufficient Permission');
  });
});

describe('unfaded_list_channel_comments', () => {
  it('lists channel threads, fetches extra replies and flags unanswered viewer comments', async () => {
    const { tools, calls } = harness((u) => {
      const p = u.pathname.split('/').pop();
      if (p === 'channels') return json({ items: [{ id: 'UC1' }] });
      if (p === 'commentThreads') return json({ items: [
        { id: 'T1', snippet: { videoId: 'v1', totalReplyCount: 2, topLevelComment: { id: 'C1', snippet: { textOriginal: 'Was this confirmed?', authorChannelId: { value: 'UCviewer' } } } }, replies: { comments: [{ id: 'R1', snippet: { parentId: 'C1', authorChannelId: { value: 'UCx' } } }] } },
        { id: 'T2', snippet: { videoId: 'v1', totalReplyCount: 0, topLevelComment: { id: 'C2', snippet: { textOriginal: 'Full episode: …', authorChannelId: { value: 'UC1' } } } } },
      ] });
      if (p === 'comments') return json({ items: [{ id: 'R1', snippet: { parentId: 'C1', authorChannelId: { value: 'UCx' } } }, { id: 'R2', snippet: { parentId: 'C1', authorChannelId: { value: 'UC1' } } }] });
      throw new Error('unexpected ' + u);
    });
    const r = parse(await tools.get('unfaded_list_channel_comments')({}));
    expect(calls.find((c) => c.url.pathname.endsWith('/commentThreads'))!.url.searchParams.get('allThreadsRelatedToChannelId')).toBe('UC1');
    expect(r.threads[0].replies).toHaveLength(2);
    expect(r.threads[0].channelHasReplied).toBe(true);
    expect(r.threads[1].isFromChannel).toBe(true);
    expect(r.unansweredFromViewers).toBe(0);
  });
  it('uses videoId when given', async () => {
    const { tools, calls } = harness((u) => u.pathname.endsWith('/channels') ? json({ items: [{ id: 'UC1' }] }) : json({ items: [] }));
    await tools.get('unfaded_list_channel_comments')({ videoId: 'abcDEF12345' });
    expect(calls[1].url.searchParams.get('videoId')).toBe('abcDEF12345');
  });
});

describe('unfaded_reply_to_comment', () => {
  it('refuses without mcp:write and makes no request', async () => {
    const { tools, calls } = harness(() => json({}), false);
    const r = await tools.get('unfaded_reply_to_comment')({ parentCommentId: 'Ugx123456789', text: 'Thanks', policyCategory: 'appreciation' });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
  it('posts one comments.insert with the parent ID and reports the new ID', async () => {
    const { tools, calls } = harness((_u, init) => {
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ snippet: { parentId: 'Ugx123456789', textOriginal: 'Good question.' } });
      return json({ id: 'Ugx123456789.NEW', snippet: { textOriginal: 'Good question.' } });
    }, true);
    const r = parse(await tools.get('unfaded_reply_to_comment')({ parentCommentId: 'Ugx123456789', text: 'Good question.', policyCategory: 'factual_question' }));
    expect(calls).toHaveLength(1);
    expect(r).toMatchObject({ posted: true, replyCommentId: 'Ugx123456789.NEW' });
  });
  it('reports posted:false with Google\'s error', async () => {
    const { tools } = harness(() => json({ error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } }, 403), true);
    const r = await tools.get('unfaded_reply_to_comment')({ parentCommentId: 'Ugx123456789', text: 'Hi there', policyCategory: 'appreciation' });
    expect(parse(r).posted).toBe(false);
  });
});
