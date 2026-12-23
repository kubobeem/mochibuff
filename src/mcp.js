// Minimal MCP (Model Context Protocol) client over stdio.
// JSON-RPC 2.0, newline-delimited. No dependencies, Termux-safe.
// Config: { "mcpServers": { "name": { "command": "...", "args": [...], "env": {...} } } }
import { spawn } from 'node:child_process';

export class McpServer {
  constructor(name, spec) {
    this.name = name;
    this.spec = spec;
    this.id = 0;
    this.pending = new Map();
    this.buffer = '';
    this.tools = [];
  }

  async start() {
    this.proc = spawn(this.spec.command, this.spec.args || [], {
      env: { ...process.env, ...(this.spec.env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', chunk => this.onData(chunk));
    this.proc.stderr.on('data', () => {}); // server logs; keep terminal clean
    this.proc.on('exit', () => {
      for (const { reject } of this.pending.values()) reject(new Error(`MCP server ${this.name} exited`));
      this.pending.clear();
    });
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'mochibuff', version: '0.2.0' },
    });
    this.notify('notifications/initialized', {});
    const listed = await this.request('tools/list', {});
    this.tools = listed.tools || [];
    return this.tools;
  }

  onData(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const waiter = this.pending.get(msg.id);
      if (!waiter) continue;
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else waiter.resolve(msg.result);
    }
  }

  request(method, params) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`MCP ${this.name} ${method} timed out`));
      }, 60000).unref?.();
    });
  }

  notify(method, params) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async call(toolName, args) {
    const result = await this.request('tools/call', { name: toolName, arguments: args || {} });
    const parts = (result.content || [])
      .filter(c => c.type === 'text')
      .map(c => c.text);
    const text = parts.join('\n') || JSON.stringify(result).slice(0, 5000);
    return result.isError ? `ERROR: ${text}` : text.slice(0, 20000);
  }

  stop() {
    try { this.proc?.kill(); } catch { /* already gone */ }
  }
}

export class McpHub {
  constructor(servers = {}) {
    this.specs = servers;
    this.servers = new Map();
    this.errors = [];
  }

  async start() {
    for (const [name, spec] of Object.entries(this.specs)) {
      const server = new McpServer(name, spec);
      try {
        await server.start();
        this.servers.set(name, server);
      } catch (e) {
        this.errors.push(`${name}: ${e.message}`);
        server.stop();
      }
    }
    return this;
  }

  // OpenAI-style tool schemas, namespaced mcp__<server>__<tool>.
  toolSchemas() {
    const out = [];
    for (const [name, server] of this.servers) {
      for (const tool of server.tools) {
        out.push({
          type: 'function',
          function: {
            name: `mcp__${name}__${tool.name}`,
            description: tool.description || `MCP tool ${tool.name} from ${name}`,
            parameters: tool.inputSchema || { type: 'object', properties: {} },
          },
        });
      }
    }
    return out;
  }

  async callTool(fullName, args) {
    const match = fullName.match(/^mcp__([^_]+)__(.+)$/);
    if (!match) return 'ERROR: bad MCP tool name ' + fullName;
    const server = this.servers.get(match[1]);
    if (!server) return 'ERROR: MCP server not running: ' + match[1];
    try {
      return await server.call(match[2], args);
    } catch (e) {
      return 'ERROR: ' + e.message;
    }
  }

  describe() {
    const lines = [];
    for (const [name, server] of this.servers) {
      lines.push(`${name}: ${server.tools.length} tools (${server.tools.map(t => t.name).join(', ')})`);
    }
    for (const err of this.errors) lines.push(`failed: ${err}`);
    return lines.length ? lines.join('\n') : '(no MCP servers configured)';
  }

  stop() {
    for (const server of this.servers.values()) server.stop();
  }
}
