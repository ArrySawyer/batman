// The gateway serves one MCP route per GitHub owner (`<base>/mcp/<owner>`) and each route acts only on its own owner,
// so a PR is read through the client of its owner. Clients (and their sessions) are made on first use, reused for that
// owner's PRs and all closed together. The same key goes to every route.
import { GatewayError, McpClient } from './mcp.js';

// A GitHub owner name: letters, digits and hyphens. It becomes a URL path segment, so nothing else (and never "." or "..",
// which a URL resolves away) may reach the URL.
const OWNER = /^[A-Za-z0-9-]+$/;

export class OwnerClients {
  #clients = new Map();
  #closed = false;

  // `base` is scheme, host, port and an optional path prefix; the rest is what McpClient takes (minus `url`).
  constructor({ base, ...clientOptions }) {
    this.base = base;
    this.clientOptions = clientOptions;
  }

  // Same shape as McpClient#callTool; `args.owner` picks the route.
  async callTool(name, args) {
    const owner = args?.owner;
    if (typeof owner !== 'string' || !OWNER.test(owner)) throw new GatewayError('a gateway read needs a valid PR owner');
    if (this.#closed) throw new GatewayError('the gateway client is closed');
    let client = this.#clients.get(owner);
    if (!client) {
      client = new McpClient({ ...this.clientOptions, url: `${this.base}/mcp/${owner}` });
      this.#clients.set(owner, client);
    }
    return client.callTool(name, args);
  }

  // Ends every session; one that fails to end does not matter (McpClient#close swallows it).
  async close() {
    this.#closed = true;
    await Promise.all([...this.#clients.values()].map((client) => client.close()));
  }
}
