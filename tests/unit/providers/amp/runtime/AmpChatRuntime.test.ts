import '@/providers';

import type { AcpSessionConfigOption } from '@/providers/acp';
import { AmpChatRuntime } from '@/providers/amp/runtime/AmpChatRuntime';

function createMockPlugin(): any {
  return {
    app: {
      vault: {
        adapter: {
          basePath: '/tmp/buildian-amp-test-vault',
        },
      },
    },
    getAllViews: jest.fn().mockReturnValue([]),
    getResolvedProviderCliPath: jest.fn().mockReturnValue('/usr/local/bin/amp-acp'),
    manifest: { version: '0.0.0-test' },
    saveSettings: jest.fn().mockResolvedValue(undefined),
    settings: {
      mediaFolder: 'media',
      effortLevel: 'high',
      model: 'amp:openai/gpt-6-astra',
      permissionMode: 'normal',
      providerConfigs: {
        amp: { enabled: true, modelOptions: 'openai/gpt-6-astra high' },
      },
      settingsProvider: 'amp',
      systemPrompt: '',
      userName: '',
    },
  };
}

describe('AmpChatRuntime', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('selects an explicit model through an external adapter’s ACP config', async () => {
    const runtime = new AmpChatRuntime(createMockPlugin());
    const configOptions: AcpSessionConfigOption[] = [
      {
        category: 'model',
        currentValue: 'default',
        id: 'model',
        name: 'Model',
        options: [
          { name: 'Default', value: 'default' },
          { name: 'GPT', value: 'openai/gpt-6-astra' },
        ],
        type: 'select',
      },
      {
        category: 'mode',
        currentValue: 'default',
        id: 'permission',
        name: 'Permissions',
        options: [
          { name: 'Default', value: 'default' },
          { name: 'Bypass', value: 'bypass' },
        ],
        type: 'select',
      },
    ];
    const selectedOptions: AcpSessionConfigOption[] = [
      { ...configOptions[0], currentValue: 'openai/gpt-6-astra' } as AcpSessionConfigOption,
      configOptions[1]!,
    ];
    const setConfigOption = jest.fn().mockResolvedValue({ configOptions: selectedOptions });
    const setMode = jest.fn().mockResolvedValue({});
    (runtime as any).connection = { setConfigOption, setMode };

    await (runtime as any).applySelectedSessionConfig({
      configOptions,
      modes: null,
      sessionId: 'amp-session',
    });

    expect(setConfigOption).toHaveBeenCalledWith({
      configId: 'model',
      sessionId: 'amp-session',
      type: 'select',
      value: 'openai/gpt-6-astra',
    });
    expect(setMode).not.toHaveBeenCalled();
  });

  it('sends an explicit model and effort to the bundled bridge', () => {
    const runtime = new AmpChatRuntime(createMockPlugin());
    expect((runtime as any).resolveAmpRequestMeta({
      effortLevel: 'high',
      model: 'amp:openai/gpt-6-astra',
    })).toEqual({ model: 'openai/gpt-6-astra', effort: 'high' });
  });

  it('uses existing Amp CLI login without forcing the adapter setup flow', async () => {
    const runtime = new AmpChatRuntime(createMockPlugin());
    const authenticate = jest.fn().mockResolvedValue({});
    (runtime as any).connection = { authenticate };

    await (runtime as any).authenticate({
      agentInfo: {
        name: 'amp-acp',
        title: 'Amp ACP Agent',
        version: '0.8.1',
      },
      authMethods: [{ id: 'setup', name: 'Amp API Key Setup' }],
      protocolVersion: 1,
    });

    expect(authenticate).not.toHaveBeenCalled();
  });

  it('tracks the model and effort selected for a thread', () => {
    const runtime = new AmpChatRuntime(createMockPlugin());
    const spec = (runtime as any).buildLaunchSpec({
      selection: { model: 'openai/gpt-6-astra', effort: 'high' },
      command: 'node',
      cwd: '/tmp/vault',
      envText: '',
      permissionMode: 'normal',
      systemPromptKey: '',
    });

    expect(spec.args.slice(0, 2)).toEqual(['--input-type=module', '--eval']);
    expect(JSON.parse(spec.sessionConfigKey)).toEqual({
      selection: { model: 'openai/gpt-6-astra', effort: 'high' },
      permissionMode: 'normal',
      systemPromptKey: '',
    });
  });
});
