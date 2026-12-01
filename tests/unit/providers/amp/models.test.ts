import {
  buildAmpModelOptions,
  isAmpModelSelectionId,
  normalizeAmpModelId,
  resolveAmpModelSelection,
} from '@/providers/amp/models';

describe('Amp model helpers', () => {
  it('uses the CLI default for legacy Dial selections without pinning a billing provider', () => {
    for (const id of ['amp', 'amp:medium', 'amp:low', 'amp:high', 'amp:ultra']) {
      expect(isAmpModelSelectionId(id)).toBe(true);
      expect(normalizeAmpModelId(id)).toBe('amp');
      expect(resolveAmpModelSelection(id, 'high')).toEqual({});
    }
    expect(isAmpModelSelectionId('grok:grok-build')).toBe(false);
    expect(isAmpModelSelectionId('amp:unrecognized')).toBe(false);
  });

  it('offers configured models and validates effort against their configured options', () => {
    const configured = 'openai/gpt-6-astra low high\ninvalid\nanthropic/claude-opus-5-5';
    expect(buildAmpModelOptions(configured).map(option => option.value)).toEqual([
      'amp', 'amp:openai/gpt-6-astra', 'amp:anthropic/claude-opus-5-5',
    ]);
    expect(resolveAmpModelSelection('amp:openai/gpt-6-astra', 'high', configured)).toEqual({
      model: 'openai/gpt-6-astra', effort: 'high',
    });
    expect(resolveAmpModelSelection('amp:openai/gpt-6-astra', 'max', configured)).toEqual({
      model: 'openai/gpt-6-astra',
    });
  });
});
