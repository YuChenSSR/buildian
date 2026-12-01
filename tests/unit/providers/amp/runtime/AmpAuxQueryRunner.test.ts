import { buildAmpAuxQueryArgs } from '@/providers/amp/runtime/AmpAuxQueryRunner';

describe('buildAmpAuxQueryArgs', () => {
  it('passes an explicit model to one-shot requests', () => {
    expect(buildAmpAuxQueryArgs('amp:openai/gpt-6-astra', 'Summarize this note')).toEqual([
      '--model', 'openai/gpt-6-astra', '-x', 'Summarize this note',
    ]);
  });

  it('leaves model selection to Amp for the default and migrated Dial ids', () => {
    expect(buildAmpAuxQueryArgs('amp:high', 'Fix this text')).toEqual(['-x', 'Fix this text']);
  });
});
