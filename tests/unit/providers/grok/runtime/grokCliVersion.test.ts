import { isUnifiedGrokVersion } from '@/providers/grok/runtime/grokCliVersion';

describe('isUnifiedGrokVersion', () => {
  it.each(['grok 2.0.5', '2.0.5', 'Grok Build v2.0.5-beta'])('recognizes %s as unified', version => {
    expect(isUnifiedGrokVersion(version)).toBe(true);
  });

  it.each(['grok 1.0.52 (0920c8169e27)', '', 'Error: could not start'])('falls back for %s', version => {
    expect(isUnifiedGrokVersion(version)).toBe(false);
  });
});
