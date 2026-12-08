// e2e-only: forwards a request to unfaded-mcp-server over a Service Binding, so the request reaches the
// MCP server with the real workers.dev Host header (the test harness's loopback dispatch rewrites Host).
interface Env {
  MCP: Fetcher;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const headers = new Headers(request.headers);
    headers.set('Host', new URL(request.url).host); // what a real client sends for the workers.dev URL
    return env.MCP.fetch(request.url, { method: request.method, headers, body: request.body });
  },
};
