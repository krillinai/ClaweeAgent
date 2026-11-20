import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createCodexAppServerHost } from '../../src/codex/app-server-host-2026-07-28.js';

// 只连接隔离模拟上游；显式指定实际打包 Runtime 时运行。
it.skipIf(!process.env.CLAWEE_P2_CODEX_BIN)('实际 Runtime 稳定 Header、原生轮次、重试、复用及并发兼容', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'clawee-p2-runtime-'));
  const requests: Array<{ agent: string; session: string; turn: string; existing: string }> = [];
  let retried = false;
  let responseNumber = 0;
  let toolRequested = false;
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { tools?: Array<{ name?: string }> };
    const metadata = JSON.parse(String(req.headers['x-codex-turn-metadata'] ?? '{}'));
    requests.push({ agent: String(req.headers['x-claw-agent-id'] ?? ''), session: String(req.headers['x-claw-session-id'] ?? ''), turn: metadata.turn_id ?? '', existing: String(req.headers.existing ?? '') });
    if (!retried) { retried = true; res.writeHead(503, { 'Content-Type': 'application/json' }); res.end('{"error":{"message":"synthetic retry"}}'); return; }
    const id = `resp_${++responseNumber}`;
    const tool = body.tools?.find(item => item.name === 'exec_command' || item.name === 'shell_command');
    const useTool = !toolRequested && tool !== undefined;
    if (useTool) toolRequested = true;
    const item = { type: 'message', id: `msg_${responseNumber}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '完成', annotations: [] }] };
    const toolItem = { type: 'function_call', id: `fc_${responseNumber}`, call_id: `call_${responseNumber}`, name: tool?.name, arguments: JSON.stringify(tool?.name === 'exec_command' ? { cmd: 'true' } : { command: 'true' }) };
    const output = useTool ? toolItem : item;
    const response = { id, object: 'response', status: 'completed', output: [output], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: useTool ? toolItem : { ...item, status: 'in_progress', content: [] } },
      { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: '完成' },
      { type: 'response.output_text.done', item_id: item.id, output_index: 0, content_index: 0, text: '完成' },
      { type: 'response.output_item.done', output_index: 0, item: output },
      { type: 'response.completed', response }
    ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  if (address === null || typeof address === 'string') throw new Error('模拟上游地址不可用');
  const home = join(directory, 'runtime'); mkdirSync(home);
  writeFileSync(join(home, 'config.toml'), `model = "p2-model"\nmodel_provider = "provider_alias"\n[model_providers.provider_alias]\nname = "P2 test"\nbase_url = "http://127.0.0.1:${address.port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nhttp_headers = { Existing = "preserved" }\n[profiles.default]\nmodel = "p2-model"\nmodel_provider = "provider_alias"\n`);
  const createHost = () => createCodexAppServerHost({ codexBin: process.env.CLAWEE_P2_CODEX_BIN!, codexHome: home, cwd: directory, profile: 'default', env: { ...process.env } as Record<string, string> });
  const firstHost = createHost();
  const hosts = [firstHost];
  const stderr: string[] = [];
  const input = (sessionId: string) => ({ onStderrChunk: (chunk: string) => { stderr.push(chunk); }, cwd: directory, sandbox: 'read-only' as const, prompt: '只回复完成，不调用工具', modelActivity: { agentId: 'stable-agent', sessionId }, timeoutMs: 30_000 });
  try {
    const first = await firstHost.run(input('session-a')).result;
    expect(first.turnStatus, first.stderr).toBe('completed');
    const second = await firstHost.run({ ...input('session-a'), codexThreadId: first.threadId }).result;
    expect(second.turnStatus, second.stderr).toBe('completed');
    const otherHost = createHost();
    hosts.push(otherHost);
    const [third, other] = await Promise.all([
      firstHost.run({ ...input('session-a'), codexThreadId: first.threadId }).result,
      otherHost.run(input('session-b')).result
    ]);
    expect(new Set([first.turnId, second.turnId, third.turnId, other.turnId]).size).toBe(4);
    expect(toolRequested).toBe(true);
    expect(requests.filter(r => r.turn === first.turnId).length).toBe(3);
    for (const run of [first, second, third]) expect(requests.filter(r => r.turn === run.turnId).every(r => r.session === 'session-a')).toBe(true);
    expect(requests.some(r => r.turn === other.turnId && r.session === 'session-b')).toBe(true);
    expect(requests.every(r => r.agent === 'stable-agent' && r.existing === 'preserved' && r.turn !== '')).toBe(true);
    expect(first.threadId).toBe(second.threadId);

  } catch (error) { throw new Error(`${String(error)}\n${stderr.join('')}`);
  } finally {
    await Promise.all(hosts.map(host => host.close()));
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
}, 90_000);
