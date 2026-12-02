// A minimal MCP client over streamable HTTP (JSON-RPC): initialize, notifications/initialized, then tools/call, all on
// one session for the client's life. It sends nothing else, holds no other credential than the gateway key, and never lets
// the key into a message.
import { assertAllowed } from './allowlist.js';
import { makeScrubber, oneLine } from './text.js';

const PROTOCOL_VERSION = '2025-03-26';
const TOO_MANY_SESSIONS = /too many.{0,20}sessions/i;
const RETRY_STATUS = new Set([429, 502, 503, 504]);
const MAX_DELAY_MS = 30000;
const END_TIMEOUT_MS = 5000;

export class GatewayError extends Error {}

// The first JSON-RPC message with this id in an SSE body.
function fromEventStream(text, id) {
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data) continue;
    try {
      const message = JSON.parse(data);
      if (message && message.id === id) return message;
    } catch {
      // not a JSON event
    }
  }
  return null;
}

function outputText(result) {
  return (result?.content ?? []).filter((c) => c?.type === 'text').map((c) => c.text).join('');
}

// How long to wait before retrying: the gateway's Retry-After (seconds or an HTTP date) when it sends one, else
// exponential backoff, never more than MAX_DELAY_MS.
function retryDelay(res, attempt, baseDelayMs) {
  const header = (res.headers.get('retry-after') ?? '').trim();
  let wanted = null;
  if (/^\d+$/.test(header)) wanted = Number(header) * 1000;
  else if (header !== '' && !Number.isNaN(Date.parse(header))) wanted = Math.max(0, Date.parse(header) - Date.now());
  return Math.min(wanted ?? baseDelayMs * 2 ** attempt, MAX_DELAY_MS);
}

export class McpClient {
  #sessionId = null;
  #version = PROTOCOL_VERSION;
  #ready = null;
  #nextId = 1;
  #closed = false;
  #scrub;

  // `auth` is { name, value }: the key header, built by the caller. `secrets` are strings to scrub from every error.
  constructor({ url, auth, fetch = globalThis.fetch, sleep, secrets = [], retries = 4, baseDelayMs = 1000, timeoutMs = 30000 }) {
    this.url = url;
    this.auth = auth;
    this.fetch = fetch;
    this.sleep = sleep;
    this.#scrub = makeScrubber([auth.value, ...secrets]);
    this.retries = retries;
    this.baseDelayMs = baseDelayMs;
    this.timeoutMs = timeoutMs;
  }

  #fail(message) {
    return new GatewayError(this.#scrub(message));
  }

  // Server-written text that is still worth showing: scrubbed whole first, then cut, so a key cannot straddle the cut.
  #said(text) {
    return oneLine(this.#scrub(text));
  }

  #headers() {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      [this.auth.name]: this.auth.value,
    };
    if (this.#sessionId) {
      headers['mcp-session-id'] = this.#sessionId;
      headers['mcp-protocol-version'] = this.#version;
    }
    return headers;
  }

  // One JSON-RPC POST, retried with backoff on HTTP 429/502/503/504 and on "too many MCP sessions". Returns the response
  // message (null for a notification). Redirects are never followed: a 307 would re-send the body and the key header to
  // wherever it points (fetch only strips `Authorization` across origins).
  async #post(message) {
    for (let attempt = 0; ; attempt += 1) {
      let res;
      let text;
      try {
        res = await this.fetch(this.url, {
          method: 'POST',
          headers: this.#headers(),
          body: JSON.stringify(message),
          signal: AbortSignal.timeout(this.timeoutMs),
          redirect: 'error',
        });
        text = await res.text();
      } catch (err) {
        throw this.#fail(`gateway request failed: ${err?.cause?.code ?? err?.message ?? err}`);
      }
      let reply = null;
      let busy = RETRY_STATUS.has(res.status) || (!res.ok && TOO_MANY_SESSIONS.test(text));
      if (res.ok && message.id !== undefined) {
        reply = this.#parse(res, text, message.id);
        const errorText = reply.error?.message ?? (reply.result?.isError ? outputText(reply.result) : '');
        busy = TOO_MANY_SESSIONS.test(errorText);
      }
      if (busy) {
        if (attempt >= this.retries) throw this.#fail(`gateway is busy (HTTP ${res.status}); gave up after ${attempt + 1} attempts`);
        await this.sleep(retryDelay(res, attempt, this.baseDelayMs));
        continue;
      }
      if (res.status === 404 && this.#sessionId) throw Object.assign(this.#fail('gateway session expired'), { sessionLost: true });
      if (res.status === 401 || res.status === 403) throw this.#fail(`gateway rejected the key (HTTP ${res.status})`);
      // The body of a failed response is not shown at all: it is whatever the server or something in front of it sent.
      if (!res.ok) throw this.#fail(`gateway returned HTTP ${res.status}`);
      if (message.id === undefined) return null;
      if (reply.error) throw this.#fail(`gateway error ${reply.error.code}: ${this.#said(reply.error.message)}`);
      if (message.method === 'initialize') this.#sessionId = res.headers.get('mcp-session-id');
      return reply;
    }
  }

  #parse(res, text, id) {
    const type = res.headers.get('content-type') ?? '';
    let reply = null;
    if (type.includes('text/event-stream')) reply = fromEventStream(text, id);
    else {
      try {
        reply = JSON.parse(text);
      } catch {
        // falls through to the error below
      }
    }
    if (!reply || typeof reply !== 'object') throw this.#fail('gateway sent no JSON-RPC reply');
    return reply;
  }

  // Ends the session in use, if any, and forgets it. Failures do not matter: the gateway expires idle sessions itself,
  // but its session cap is small, so a session that can be ended is.
  async #end() {
    if (!this.#sessionId) return;
    const headers = this.#headers();
    this.#sessionId = null;
    try {
      await this.fetch(this.url, { method: 'DELETE', headers, signal: AbortSignal.timeout(END_TIMEOUT_MS), redirect: 'error' });
    } catch {
      // see above
    }
  }

  // A session left over from an open that failed after `initialize` (or from one the caller replaces) is ended first.
  async #open() {
    await this.#end();
    const init = await this.#post({
      jsonrpc: '2.0',
      id: this.#nextId++,
      method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'pr-watch', version: '1' } },
    });
    this.#version = init.result?.protocolVersion ?? PROTOCOL_VERSION;
    await this.#post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  #session() {
    this.#ready ??= this.#open().catch((err) => {
      this.#ready = null;
      throw err;
    });
    return this.#ready;
  }

  // Calls a read tool and returns its parsed JSON output. Refuses anything off the allowlist before touching the network.
  async callTool(name, args) {
    assertAllowed(name, args);
    if (this.#closed) throw this.#fail('the gateway client is closed');
    for (let again = true; ; again = false) {
      await this.#session();
      // A close that came while the session was still opening: nothing goes out after it.
      if (this.#closed) throw this.#fail('the gateway client is closed');
      try {
        const reply = await this.#post({ jsonrpc: '2.0', id: this.#nextId++, method: 'tools/call', params: { name, arguments: args } });
        return this.#output(reply.result, args.method);
      } catch (err) {
        if (!err.sessionLost || !again) throw err;
        this.#sessionId = null;
        this.#ready = null;
      }
    }
  }

  #output(result, method) {
    if (!result || typeof result !== 'object') throw this.#fail(`gateway returned no result for ${method}`);
    if (result.isError) throw this.#fail(`gateway tool error for ${method}: ${this.#said(outputText(result))}`);
    if (result.structuredContent !== undefined) return result.structuredContent;
    try {
      return JSON.parse(outputText(result));
    } catch {
      throw this.#fail(`gateway returned non-JSON for ${method}`);
    }
  }

  // Ends the session politely and for good. A session still opening is waited for, so it is ended too.
  async close() {
    this.#closed = true;
    try {
      await this.#ready;
    } catch {
      // a failed open may still have left a session to end
    }
    this.#ready = null;
    await this.#end();
  }
}
