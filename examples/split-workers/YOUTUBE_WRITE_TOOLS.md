# UNFADED YouTube write tools: operations guide

Status: merged and deployed (write tools). The R2 staging source is on branch `feat/r2-staging-source` and is not merged or deployed.

## Tools

| Tool                            | Changes YouTube?                       | Needs `mcp:write` | Two-phase confirmation                      |
| ------------------------------- | -------------------------------------- | ----------------- | ------------------------------------------- |
| `unfaded_upload_video`          | yes (creates a private/unlisted video) | yes               | no: explicit user request + idempotency key |
| `unfaded_set_thumbnail`         | yes                                    | yes               | no: explicit user request                   |
| `unfaded_update_video_metadata` | yes                                    | yes               | preview → execute (token, 10 min)           |
| `unfaded_schedule_video`        | yes (private + `publishAt`)            | yes               | preview → execute (token, 10 min)           |
| `unfaded_publish_video`         | yes (public)                           | yes               | preview → execute (token, 10 min)           |
| `unfaded_upload_status`         | no                                     | no                | n/a                                         |

The 14 original tools are unchanged and still need only `mcp:read`.

## Required permission setting: "Ask every time" for all five write tools

The server enforces scope, ownership, token freshness and preview-before-execute. **It cannot
prove that a human approved a call.** That guarantee comes from the client's per-tool permission
setting, so it must be configured.

### claude.ai and the Claude apps (custom connector)

1. Open **Settings → Connectors** and open the **UNFADED Channel Manager** connector.
2. In the connector's tool list, set each of these five tools to require approval each time.
   That is the "ask"/"needs approval" option, not "always allow":
   - `unfaded_upload_video`
   - `unfaded_set_thumbnail`
   - `unfaded_update_video_metadata`
   - `unfaded_schedule_video`
   - `unfaded_publish_video`
3. Never choose "always allow" or "allow for this chat" on these five tools.
4. The 14 read tools and `unfaded_upload_status` may stay on "always allow".

Option labels in the connector UI change over time. Pick whichever option makes Claude ask before
every single call. After saving, check it with a harmless call: run `unfaded_publish_video` in
`preview` mode. It must show an approval prompt.

### Claude Code (CLI / remote sessions)

Add an `ask` rule. It takes precedence over `allow` rules. Put it in `.claude/settings.json` (shared) or
`~/.claude/settings.json` (personal):

```json
{
  "permissions": {
    "ask": [
      "mcp__UNFADED_Channel_Manager__unfaded_upload_video",
      "mcp__UNFADED_Channel_Manager__unfaded_set_thumbnail",
      "mcp__UNFADED_Channel_Manager__unfaded_update_video_metadata",
      "mcp__UNFADED_Channel_Manager__unfaded_schedule_video",
      "mcp__UNFADED_Channel_Manager__unfaded_publish_video"
    ]
  }
}
```

Do not add these tools to `allow`. Do not use a server-wide wildcard such as
`mcp__UNFADED_Channel_Manager__*` in `allow`. Avoid permission modes that skip prompts
(`bypassPermissions`/`dontAsk`) in sessions where these tools are connected.

### Defence in depth

- All five write tools carry `destructiveHint: true`, `readOnlyHint: false`, so MCP clients
  treat them as state-changing.
- Without `mcp:write` on the OAuth grant, every write tool refuses before any network call.
  To disable all writes without a deploy, reconnect the connector and approve only `mcp:read`.

## Network hardening (applied on this branch)

`mcp-server/wrangler.jsonc` now has `global_fetch_strictly_public`, the same flag the auth-server
already uses. With it, outbound `fetch()` from the Worker can only reach the public internet. This blocks
DNS names that resolve to private/internal addresses (for example `10.0.0.1.nip.io`), which a URL
syntax check cannot catch. The service binding to `unfaded-auth-server` is not a global fetch
and is unaffected. The 14 read tools only call `*.googleapis.com`, which is public.

## Persistent upload idempotency KV (applied on this branch)

- Namespace `unfaded-upload-idempotency`, id `524bc87eef114dc9b22b920915dfaa4c`, created by the owner
  in the Cloudflare dashboard.
- Bound to the MCP worker as `UPLOAD_IDEMPOTENCY` in `mcp-server/wrangler.jsonc`, and typed as required in `Env`.
- `OAUTH_KV` (auth-server) is separate and unchanged. A test checks that the MCP config never references it.
- The deploy workflow (`wrangler deploy -c examples/split-workers/mcp-server/wrangler.jsonc`) reads this
  file, so the binding ships with the next manual deploy. The deploy token must belong to the account that
  owns the namespace.
- Local tests use Miniflare's in-memory KV (`kv-integration.test.ts`) and never touch the production namespace.

### Records (no tokens, no URLs, no personal data)

| Key                                  | Value                                | TTL                               |
| ------------------------------------ | ------------------------------------ | --------------------------------- |
| `idem:<channelId>:<idempotency_key>` | `{state:"in_progress", owner, at}`   | 2 h (a stuck upload frees itself) |
| `idem:<channelId>:<idempotency_key>` | `{state:"done", owner, at, videoId}` | 30 days                           |
| `title:<channelId>:<sha256(title)>`  | `videoId`                            | 24 h                              |

### Limits

KV is eventually consistent and has no compare-and-swap. The store writes its claim, waits about 250 ms and
reads it back, so the loser backs off. This reliably stops retries, re-calls and lost-response
duplicates, and concurrent calls in the same location. It is **not** a strict lock across data
centres. A Durable Object would give strict mutual exclusion, at the cost of a new class and a
migration. YouTube-side checks (hidden idempotency tag, same title within 24 h) remain as a final
layer.

## Size limit

The source file is buffered in Worker memory, so the cap is 100 MB. That is about 1 min 40 s at 1080p/8 Mbps or
about 3.5 min at 720p/4 Mbps: fine for Shorts, **not** for long-form. Long-form needs chunked
resumable upload: 8 MiB chunks, each fetched from the source with an HTTP Range request and
forwarded, so the whole file is never held in memory.

## R2 staging source (binding `UPLOAD_STAGING`)

`unfaded_upload_video` and `unfaded_set_thumbnail` accept **either** `source_url` (unchanged) **or**
`source_object_key`, which reads from the private R2 bucket `unfaded-upload-staging` through the Worker
binding `UPLOAD_STAGING`. No tokens, presigned URLs or public access are involved.

- Only the exact keys in `mcp-server/staging-source.ts` (`STAGING_OBJECTS`) are readable. Each carries its
  expected size, content type, SHA-256 and the tool that may use it (video vs thumbnail). Anything else,
  including traversal or case variants, is refused before R2 is called.
- Before any byte reaches YouTube the object must exist and match size, content type and SHA-256.
- The code calls only `get()`. **The binding itself is not read-only**: Worker code could put, delete or
  list. The restriction is in this code, and the `StagingBucket` type exposes only `get`.
- No HTTP route or read tool exposes the bucket. Only the `mcp:write` handler receives the binding.
- To stage a new file: upload it to the bucket in the dashboard, then add its key, size, content type and
  SHA-256 to `STAGING_OBJECTS` (a code change, review and deploy).
