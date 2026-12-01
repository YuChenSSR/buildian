import { ampChatUIConfig } from '@/providers/amp/ui/AmpChatUIConfig';

describe('ampChatUIConfig', () => {
  it('only offers configured effort levels for explicit models', () => {
    const settings = { providerConfigs: { amp: { modelOptions: 'openai/gpt-6-astra medium high' } } };
    expect(ampChatUIConfig.getReasoningOptions('amp', settings)).toEqual([]);
    expect(ampChatUIConfig.getReasoningOptions('amp:openai/gpt-6-astra', settings)
      .map(option => option.value)).toEqual(['default', 'medium', 'high']);
  });

  it('migrates the legacy Dial to Amp default and clears stale effort', () => {
    const settings: Record<string, unknown> = { effortLevel: 'max', model: 'amp' };
    ampChatUIConfig.applyModelDefaults('amp:high', settings);
    expect(settings).toMatchObject({ effortLevel: '', model: 'amp' });
  });
});
