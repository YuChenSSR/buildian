import '@/providers';

import { DroidChatRuntime } from '@/providers/droid/runtime/DroidChatRuntime';
import { droidChatUIConfig } from '@/providers/droid/ui/DroidChatUIConfig';

describe('Droid ACP compatibility', () => {
  it('uses the CLI session for modern Factory login methods', async () => {
    const runtime = new DroidChatRuntime({} as any);
    const authenticate = jest.fn();
    (runtime as any).connection = { authenticate };
    await (runtime as any).authenticate({
      protocolVersion: 1,
      authMethods: [{ id: 'device-pairing' }, { id: 'factory-api-key' }],
    });
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('reports how to sign in when Droid denies session creation', async () => {
    const runtime = new DroidChatRuntime({} as any);
    (runtime as any).connection = {
      newSession: jest.fn().mockRejectedValue(new Error('Authentication required')),
    };
    await expect((runtime as any).createSession('/tmp/vault')).rejects.toThrow('FACTORY_API_KEY');
  });

  it('uses advertised reasoning options for the active model only', async () => {
    const plugin = { settings: {}, saveSettings: jest.fn(), getAllViews: () => [] };
    const runtime = new DroidChatRuntime(plugin as any);
    await (runtime as any).syncSessionModelState({
      configOptions: [
        { category: 'model', type: 'select', id: 'model', currentValue: 'demo',
          options: [{ value: 'demo', name: 'Demo' }] },
        { category: 'thought_level', type: 'select', id: 'effort', currentValue: 'dynamic',
          options: [{ value: 'dynamic', name: 'Dynamic' }, { value: 'high', name: 'High' }] },
      ],
    });
    expect(droidChatUIConfig.getReasoningOptions('droid:demo', plugin.settings)
      .map(option => option.value)).toEqual(['default', 'dynamic', 'high']);
    expect(plugin.saveSettings).toHaveBeenCalledTimes(1);
  });
});
