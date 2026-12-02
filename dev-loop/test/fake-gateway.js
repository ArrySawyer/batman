// A local stand-in for the company gateway: MCP over streamable HTTP with a `pull_request_read` tool backed by plain
// objects the test can change between polls. It records every JSON-RPC call so tests can check what was (not) sent.
// Like the real gateway it has one route per GitHub owner: `/mcp/<owner>`, and `/mcp` for `acme`. By default
// any `/mcp/...` path is accepted for any owner; with `owners` only those routes exist (others are 404) and a route only
// serves PRs of its own owner.
import { createServer } from 'node:http';

export const KEY = 'test-key-5f2a9c0e7b1d4a63';

export function fakePr(overrides = {}) {
  return {
    pr: { number: 1, state: 'open', merged: false, mergeable_state: 'clean', html_url: 'https://github.com/o/r/pull/1', updated_at: '2026-11-23T10:00:00Z', head: { sha: 'a'.repeat(40) } },
    reviews: [],
    comments: [],
    threads: [],
    checkRuns: [],
    ...overrides,
  };
}

export const DEFAULT_OWNER = 'acme';

export async function startGateway({ data, owners = null, header = 'authorization', value = `Bearer ${KEY}`, sse = false, busy = 0, busyStatus = 503, retryAfter = null, tooManySessions = 0 }) {
  // `routes` counts, per path, the sessions opened, sessions ended (DELETE) and tool calls received.
  const log = { rpc: [], calls: [], deletes: 0, posts: 0, sessions: 0, sessionIds: new Map(), routes: {} };
  const route = (path) => (log.routes[path] ??= { sessions: 0, deletes: 0, calls: 0 });
  const state = { busy, busyStatus, retryAfter, tooManySessions, dropSession: false, echoError: false, toolError: null };
  let counter = 0;

  // The real gateway honours `page` and `perPage`.
  const slice = (rows, page, perPage = 100) => rows.slice((page - 1) * perPage, page * perPage);

  function tool(args, owner) {
    if (owners && args.owner !== owner) return { isError: true, content: [{ type: 'text', text: `this route serves ${owner}, not ${args.owner}` }] };
    const entry = data[`${args.owner}/${args.repo}#${args.pullNumber}`];
    if (state.toolError) return { isError: true, content: [{ type: 'text', text: state.toolError }] };
    if (!entry) return { isError: true, content: [{ type: 'text', text: 'not found' }] };
    let out;
    switch (args.method) {
      case 'get':
        out = entry.pr;
        break;
      case 'get_reviews':
        out = slice(entry.reviews, args.page ?? 1, args.perPage);
        break;
      case 'get_comments':
        out = slice(entry.comments, args.page ?? 1, args.perPage);
        break;
      case 'get_check_runs': {
        const runs = slice(entry.checkRuns, args.page ?? 1, args.perPage);
        out = { total_count: entry.checkRuns.length, check_runs: runs };
        break;
      }
      case 'get_review_comments': {
        const size = args.perPage ?? 100;
        const from = args.after ? Number(args.after) : 0;
        const threads = entry.threads.slice(from, from + size);
        const more = from + size < entry.threads.length;
        out = { review_threads: threads, pageInfo: { hasNextPage: more, endCursor: more ? String(from + size) : null }, totalCount: entry.threads.length };
        break;
      }
      default:
        return { isError: true, content: [{ type: 'text', text: `unknown method ${args.method}` }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify(out) }] };
  }

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const send = (status, body, headers = {}) => {
        const type = sse && body ? 'text/event-stream' : 'application/json';
        const text = body ? (sse ? `event: message\ndata: ${JSON.stringify(body)}\n\n` : JSON.stringify(body)) : '';
        res.writeHead(status, { 'content-type': type, ...headers });
        res.end(text);
      };
      if (req.headers[header] !== value) return send(401, { error: `bad key, got ${req.headers[header]}` });
      const path = new URL(req.url, 'http://x').pathname.replace(/\/+$/, '');
      const owner = path === '/mcp' ? DEFAULT_OWNER : /^\/mcp\/[^/]+$/.test(path) ? decodeURIComponent(path.slice(5)) : null;
      if (owner === null || (owners && !owners.includes(owner))) return send(404, { error: `no route ${path}` });
      if (req.method === 'DELETE') {
        log.deletes += 1;
        route(path).deletes += 1;
        return send(200);
      }
      log.posts += 1;
      if (state.echoError) return send(500, { error: `server blew up for ${req.headers[header]}` });
      const msg = JSON.parse(raw);
      log.rpc.push(msg.method);
      if (state.busy > 0) {
        state.busy -= 1;
        return send(state.busyStatus, { error: 'busy' }, state.retryAfter === null ? {} : { 'retry-after': String(state.retryAfter) });
      }
      if (msg.method === 'initialize') {
        if (state.tooManySessions > 0) {
          state.tooManySessions -= 1;
          return send(200, { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Too many MCP sessions' } });
        }
        log.sessions += 1;
        route(path).sessions += 1;
        const id = `session-${(counter += 1)}`;
        log.sessionIds.set(id, path);
        return send(200, { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } }, { 'mcp-session-id': id });
      }
      if (log.sessionIds.get(req.headers['mcp-session-id']) !== path || state.dropSession) {
        state.dropSession = false;
        log.sessionIds.clear();
        return send(404, { error: 'unknown session' });
      }
      if (msg.method === 'notifications/initialized') return send(202);
      if (msg.method === 'tools/call') {
        log.calls.push({ name: msg.params.name, args: msg.params.arguments, path });
        route(path).calls += 1;
        return send(200, { jsonrpc: '2.0', id: msg.id, result: tool(msg.params.arguments, owner) });
      }
      return send(200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    log,
    state,
    data,
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}
