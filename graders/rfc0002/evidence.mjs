import assert from 'node:assert/strict';

export function nonempty(value, description) {
  assert.ok(typeof value === 'string' && value.trim().length > 0, description);
  return value;
}

export function one(items, description) {
  assert.equal(items.length, 1, `${description}: expected one, observed ${items.length}`);
  return items[0];
}

export function rpcResult(observation) {
  const { request, response } = observation;
  assert.equal(request?.jsonrpc, '2.0', 'missing MCP request');
  assert.ok(typeof request.id === 'string' || Number.isSafeInteger(request.id), 'missing MCP request ID');
  assert.equal(response?.jsonrpc, '2.0', 'missing MCP response');
  assert.equal(response.id, request.id, 'response is for another MCP request');
  assert.ok(!Object.hasOwn(response, 'error') && response.result != null, 'MCP request needs a successful response');
  return response.result;
}

// Direct submissions can be checked without executing captured code. For other
// code, a recorder at the SDK method dispatch must supply the observed call.
export function decodeHubCall(observation) {
  if (observation.kind !== 'mcp' || observation.request?.method !== 'tools/call' ||
      observation.request.params?.name !== 'thoughtbox_execute') return null;
  const response = rpcResult(observation);
  assert.ok(!response.isError, 'thoughtbox_execute failed');
  const text = one(response.content.filter(part => part.type === 'text'), 'code-mode text result').text;
  const outcome = JSON.parse(text);
  assert.ok(!outcome.error && !outcome.truncated, 'code-mode call failed or truncated');
  const code = observation.request.params.arguments.code.trim();
  const direct = /^async\s*\(\s*\)\s*=>\s*(?:await\s+)?tb\.hub\.(\w+)\s*\((\{[\s\S]*\})\)\s*;?$/;
  const block = /^async\s*\(\s*\)\s*=>\s*\{\s*return\s+(?:await\s+)?tb\.hub\.(\w+)\s*\((\{[\s\S]*\})\)\s*;?\s*\}$/;
  const match = direct.exec(code) ?? block.exec(code);
  if (match) {
    try {
      return { method: match[1], args: JSON.parse(match[2]), result: outcome.result };
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  const span = observation.dispatch;
  assert.ok(span && span.requestId === observation.request.id, 'complex code requires a correlated Hub dispatch trace');
  nonempty(span.method, 'missing dispatched SDK method');
  assert.ok(span.args && typeof span.args === 'object' && !Array.isArray(span.args), 'missing dispatched arguments');
  assert.ok(Object.hasOwn(span, 'result'), 'missing dispatched result');
  return { method: span.method, args: span.args, result: span.result };
}
