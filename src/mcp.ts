/**
 * Enough of MCP to ask a server one question.
 *
 * The query API is not a REST service — it is an MCP server over streamable
 * HTTP, so the only way to read a tool's answer is to speak JSON-RPC 2.0 to it:
 * `initialize`, the `notifications/initialized` acknowledgement, then
 * `tools/call`. A plain GET tells you the port is open and nothing else, which
 * is exactly the gap `sdd doctor` exists to close.
 *
 * It is hand-rolled rather than taken from the official SDK on purpose: the
 * only runtime dependency this package has is `yaml`, and a diagnostic that
 * makes three POSTs does not justify a dependency tree in every repo sdd is
 * installed into. This is a client for one call, not an MCP implementation —
 * no streaming, no server-initiated requests, no session resumption.
 */

import { packageVersion } from './paths.js';

/** Anything that stops the call reaching a readable answer. Never thrown for a
 *  tool that answered — an answer we dislike is the caller's to judge. */
export class McpError extends Error {}

const DEFAULT_TIMEOUT_MS = 5000;
/** The revision of the spec this client implements; servers negotiate down. */
const PROTOCOL_VERSION = '2025-06-18';

interface RpcResponse {
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface ToolResult {
  structuredContent?: unknown;
  content?: { type?: string; text?: string }[];
}

/**
 * SSE is a legal response to any of these POSTs (that is what "streamable HTTP"
 * means), so the body may be a JSON document or a `data:` frame carrying one.
 */
function payloadOf(text: string, contentType: string): string {
  if (!contentType.toLowerCase().includes('text/event-stream')) return text;
  const frame = /^data:[ \t]?(.*)$/m.exec(text)?.[1];
  if (frame === undefined) throw new McpError('the event stream carried no data frame');
  return frame;
}

/** One line of it, so a 4KB HTML error page does not become the check's detail. */
function excerpt(text: string): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > 120 ? `${line.slice(0, 120)}…` : line;
}

async function post(
  endpoint: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number
): Promise<Response> {
  try {
    return await fetch(endpoint, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    // DNS, refused connection, TLS, timeout: the cause code is the useful half.
    const err = e as Error & { cause?: { code?: string } };
    throw new McpError(err.cause?.code ?? err.message);
  }
}

/** The `result` member, or an McpError naming why there is not one. */
async function result(res: Response, what: string): Promise<unknown> {
  let text: string;
  try {
    text = await res.text();
  } catch (e) {
    throw new McpError(`${what}: the response body was truncated (${(e as Error).message})`);
  }
  let body: RpcResponse | undefined;
  try {
    body = JSON.parse(payloadOf(text, res.headers.get('content-type') ?? '')) as RpcResponse;
  } catch (e) {
    if (e instanceof McpError && res.ok) throw e;
    body = undefined;
  }
  if (!res.ok) {
    const why = body?.error?.message ?? excerpt(text);
    const suffix = why ? `: ${why}` : '';
    throw new McpError(`${what} returned HTTP ${res.status}${suffix}`);
  }
  if (body === undefined) throw new McpError(`${what}: the response is not JSON (${excerpt(text)})`);
  if (body.error) {
    const reason = body.error.message ?? `error ${body.error.code}`;
    throw new McpError(`${what}: ${reason}`);
  }
  return body.result;
}

/** `structuredContent` when the server offers it, else the JSON its first text
 *  block carries — FastMCP emits both, older servers only the second. */
function readToolResult(raw: unknown): unknown {
  const payload = (raw ?? {}) as ToolResult;
  if (payload.structuredContent !== undefined && payload.structuredContent !== null) {
    return payload.structuredContent;
  }
  const text = payload.content?.[0]?.text;
  if (typeof text === 'string') {
    try {
      return JSON.parse(text);
    } catch {
      // fall through — an unparseable block is the same finding as no block
    }
  }
  throw new McpError('tool returned no readable result');
}

/** Call one MCP tool over streamable HTTP and return its result payload. */
export async function callTool(
  endpoint: string,
  tool: string,
  opts: { token?: string; timeoutMs?: number } = {}
): Promise<unknown> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const headers: Record<string, string> = { accept: 'application/json, text/event-stream' };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;

  const hello = await post(
    endpoint,
    headers,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'sdd', version: packageVersion() }
      }
    },
    timeoutMs
  );
  // Some servers require the session id on every later request, some issue none
  // at all. Echoing whatever we were given satisfies both without a probe.
  const session = hello.headers.get('mcp-session-id');
  await result(hello, 'initialize');
  if (session) headers['mcp-session-id'] = session;

  // A notification: no id, therefore no reply worth reading. Servers answer it
  // 200 or 202 and either is fine; only an unreachable server matters here.
  const ack = await post(
    endpoint,
    headers,
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    timeoutMs
  );
  await ack.text().catch(() => '');

  const call = await post(
    endpoint,
    headers,
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: {} } },
    timeoutMs
  );
  return readToolResult(await result(call, `tools/call ${tool}`));
}
