export function isAmpThreadId(value: unknown): value is string {
  return typeof value === 'string' && /^T-[a-z\d-]+$/i.test(value);
}

export interface AmpProviderState {
  agentVersion?: string;
  sessionConfigKey?: string;
  threadId?: string;
}

export function getAmpState(
  providerState?: Record<string, unknown>,
): AmpProviderState {
  if (!providerState || typeof providerState !== 'object' || Array.isArray(providerState)) {
    return {};
  }

  return {
    ...(isAmpThreadId(providerState.threadId) ? { threadId: providerState.threadId } : {}),
    ...(typeof providerState.agentVersion === 'string'
      ? { agentVersion: providerState.agentVersion }
      : {}),
    ...(typeof providerState.sessionConfigKey === 'string'
      ? { sessionConfigKey: providerState.sessionConfigKey }
      : {}),
  };
}
