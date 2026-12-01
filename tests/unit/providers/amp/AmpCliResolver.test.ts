import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AcpClientConnection, AcpJsonRpcTransport } from '@/providers/acp';
import { buildAmpAcpAdapterArgs } from '@/providers/amp/runtime/AmpCliResolver';

describe('buildAmpAcpAdapterArgs', () => {
  it('runs installed adapters without extra arguments', () => {
    expect(buildAmpAcpAdapterArgs('/Users/me/.local/bin/amp-acp')).toEqual([]);
  });

  it('runs the bundled bridge through Node', () => {
    const args = buildAmpAcpAdapterArgs('/opt/homebrew/bin/node');
    expect(args.slice(0, 2)).toEqual(['--input-type=module', '--eval']);
  });

  it('starts default and explicit threads and resumes a native thread across adapter restarts', async () => {
    // The fixture uses a Unix executable script as a stand-in for the Amp binary.
    if (process.platform === 'win32') {
      return;
    }
    const cwd = await mkdtemp(join(tmpdir(), 'buildian-amp-test-'));
    const ampCli = join(cwd, 'amp');
    await writeFile(ampCli, [
      '#!/usr/bin/env node',
      "process.stdin.on('data', () => {});",
      "process.stdin.on('end', () => {",
      "  const session_id = 'T-amp-fixture';",
      "  const content = JSON.stringify(process.argv.slice(2));",
      "  process.stdout.write(JSON.stringify({ type: 'assistant', message: { content }, session_id }) + '\\n');",
      "  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, session_id }) + '\\n');",
      '});',
    ].join('\n'), { mode: 0o755 });

    const receivedArgs: string[][] = [];
    async function withAdapter<T>(run: (connection: AcpClientConnection) => Promise<T>): Promise<T> {
      const child = spawn(process.execPath, buildAmpAcpAdapterArgs(process.execPath), {
        cwd,
        env: { ...process.env, AMP_CLI_PATH: ampCli },
        stdio: 'pipe',
      });
      const transport = new AcpJsonRpcTransport({ input: child.stdout, output: child.stdin });
      const connection = new AcpClientConnection({
        delegate: {
          onSessionNotification: ({ update }) => {
            if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
              receivedArgs.push(JSON.parse(update.content.text));
            }
          },
        },
        transport,
      });
      transport.start();
      try {
        const init = await connection.initialize();
        expect(init.agentCapabilities?.loadSession).toBe(true);
        return await run(connection);
      } finally {
        connection.dispose();
        transport.dispose();
        child.kill();
      }
    }

    try {
      const prompt = [{ type: 'text' as const, text: 'Hello' }];
      const { sessionId, meta } = await withAdapter(async connection => {
        const defaultSession = await connection.newSession({ cwd, mcpServers: [] });
        await connection.prompt({ prompt, sessionId: defaultSession.sessionId });
        const { sessionId } = await connection.newSession({ cwd, mcpServers: [] });
        const result = await connection.prompt({
          _meta: { 'acp-amp': { model: 'openai/gpt-6-astra', effort: 'high' } },
          prompt,
          sessionId,
        });
        return { sessionId, meta: result._meta };
      });
      expect(meta).toEqual({ ampThreadId: 'T-amp-fixture' });

      await withAdapter(async connection => {
        await connection.loadSession({ _meta: meta, cwd, mcpServers: [], sessionId });
        await connection.prompt({ prompt, sessionId });
      });

      expect(receivedArgs).toEqual([
        ['--execute', '--stream-json-thinking'],
        ['--execute', '--stream-json-thinking', '--model', 'openai/gpt-6-astra', '--effort', 'high'],
        ['threads', 'continue', 'T-amp-fixture', '--execute', '--stream-json-thinking'],
      ]);
    } finally {
      await rm(cwd, { force: true, recursive: true });
    }
  });
});
