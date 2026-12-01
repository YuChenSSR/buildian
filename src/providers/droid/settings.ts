import { getProviderConfig, setProviderConfig } from '../../core/providers/providerConfig';
import { getProviderEnvironmentVariables } from '../../core/providers/providerEnvironment';
import type { HostnameCliPaths } from '../../core/types/settings';
import {
  getHostnameKey,
  getLegacyHostnameKey,
  migrateLegacyHostnameKeyedMap,
} from '../../utils/env';
import {
  DROID_DEFAULT_MODEL_ID,
  DROID_MODEL_DEFAULT_EFFORT,
  DROID_PROVIDER_ID,
  type DroidDiscoveredModel,
  normalizeDroidDiscoveredModels,
  normalizeDroidVisibleModels,
  normalizeRawModelId,
} from './models';

export interface DroidProviderSettings {
  cliPath: string;
  cliPathsByHost: HostnameCliPaths;
  discoveredModels: DroidDiscoveredModel[];
  enabled: boolean;
  environmentHash: string;
  environmentVariables: string;
  modelAliases: Record<string, string>;
  preferredEffortByModel: Record<string, string>;
  reasoningLevelsByModel: Record<string, string[]>;
  visibleModels: string[];
}

export const DEFAULT_DROID_PROVIDER_SETTINGS: Readonly<DroidProviderSettings> = Object.freeze({
  cliPath: '',
  cliPathsByHost: {},
  discoveredModels: [],
  enabled: false,
  environmentHash: '',
  environmentVariables: '',
  modelAliases: {},
  preferredEffortByModel: {},
  reasoningLevelsByModel: {},
  visibleModels: [],
});

export function getDroidProviderSettings(settings: Record<string, unknown>): DroidProviderSettings {
  const config = getProviderConfig(settings, DROID_PROVIDER_ID);
  const normalizedCliPathsByHost = normalizeHostnameCliPaths(config.cliPathsByHost);
  const cliPathsByHost = Object.keys(normalizedCliPathsByHost).length > 0
    ? migrateLegacyHostnameKeyedMap(
      normalizedCliPathsByHost,
      getHostnameKey(),
      getLegacyHostnameKey(),
    )
    : normalizedCliPathsByHost;
  const discoveredModels = normalizeDroidDiscoveredModels(config.discoveredModels);

  return {
    cliPath: typeof config.cliPath === 'string'
      ? config.cliPath
      : DEFAULT_DROID_PROVIDER_SETTINGS.cliPath,
    cliPathsByHost,
    discoveredModels,
    enabled: typeof config.enabled === 'boolean'
      ? config.enabled
      : DEFAULT_DROID_PROVIDER_SETTINGS.enabled,
    environmentHash: typeof config.environmentHash === 'string'
      ? config.environmentHash
      : DEFAULT_DROID_PROVIDER_SETTINGS.environmentHash,
    environmentVariables: typeof config.environmentVariables === 'string'
      ? config.environmentVariables
      : getProviderEnvironmentVariables(settings, DROID_PROVIDER_ID)
        ?? DEFAULT_DROID_PROVIDER_SETTINGS.environmentVariables,
    modelAliases: normalizeDroidModelAliases(config.modelAliases, discoveredModels),
    preferredEffortByModel: normalizeDroidPreferredEffortByModel(
      config.preferredEffortByModel,
      discoveredModels,
    ),
    reasoningLevelsByModel: normalizeReasoningLevelsByModel(config.reasoningLevelsByModel),
    visibleModels: normalizeDroidVisibleModels(config.visibleModels, discoveredModels),
  };
}

export function updateDroidProviderSettings(
  settings: Record<string, unknown>,
  updates: Partial<DroidProviderSettings>,
): DroidProviderSettings {
  const current = getDroidProviderSettings(settings);
  const hostnameKey = getHostnameKey();
  const nextDiscoveredModels = normalizeDroidDiscoveredModels(
    updates.discoveredModels ?? current.discoveredModels,
  );
  const nextVisibleModels = normalizeDroidVisibleModels(
    updates.visibleModels ?? current.visibleModels,
    nextDiscoveredModels,
  );
  const nextCliPathsByHost = 'cliPathsByHost' in updates
    ? normalizeHostnameCliPaths(updates.cliPathsByHost)
    : { ...current.cliPathsByHost };
  let nextCliPath = 'cliPathsByHost' in updates
    ? (
      typeof updates.cliPath === 'string'
        ? updates.cliPath.trim()
        : DEFAULT_DROID_PROVIDER_SETTINGS.cliPath
    )
    : current.cliPath.trim();

  if ('cliPath' in updates && !('cliPathsByHost' in updates)) {
    const trimmedCliPath = typeof updates.cliPath === 'string' ? updates.cliPath.trim() : '';
    if (trimmedCliPath) {
      nextCliPathsByHost[hostnameKey] = trimmedCliPath;
    } else {
      delete nextCliPathsByHost[hostnameKey];
    }
    nextCliPath = DEFAULT_DROID_PROVIDER_SETTINGS.cliPath;
  }

  const next: DroidProviderSettings = {
    ...current,
    ...updates,
    cliPath: nextCliPath,
    cliPathsByHost: nextCliPathsByHost,
    discoveredModels: nextDiscoveredModels,
    modelAliases: pruneStringMapToModels(
      normalizeDroidModelAliases(updates.modelAliases ?? current.modelAliases, nextDiscoveredModels),
      nextVisibleModels,
    ),
    preferredEffortByModel: normalizeDroidPreferredEffortByModel(
      updates.preferredEffortByModel ?? current.preferredEffortByModel,
      nextDiscoveredModels,
    ),
    reasoningLevelsByModel: normalizeReasoningLevelsByModel(updates.reasoningLevelsByModel ?? current.reasoningLevelsByModel),
    visibleModels: nextVisibleModels,
  };

  setProviderConfig(settings, DROID_PROVIDER_ID, {
    cliPath: next.cliPath,
    cliPathsByHost: next.cliPathsByHost,
    discoveredModels: next.discoveredModels,
    enabled: next.enabled,
    environmentHash: next.environmentHash,
    environmentVariables: next.environmentVariables,
    modelAliases: next.modelAliases,
    preferredEffortByModel: next.preferredEffortByModel,
    reasoningLevelsByModel: next.reasoningLevelsByModel,
    visibleModels: next.visibleModels,
  });

  return next;
}

export function resolveDroidModelAlias(
  settings: DroidProviderSettings,
  rawId: string,
): string | null {
  return settings.modelAliases[rawId] ?? null;
}

function normalizeHostnameCliPaths(value: unknown): HostnameCliPaths {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const result: HostnameCliPaths = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string' && entry.trim()) {
      result[key] = entry.trim();
    }
  }
  return result;
}

function normalizeDroidModelAliases(
  value: unknown,
  discoveredModels: DroidDiscoveredModel[] = [],
): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const knownIds = new Set(discoveredModels.map(model => model.rawId));
  const normalized: Record<string, string> = {};
  for (const [key, alias] of Object.entries(value as Record<string, unknown>)) {
    if (typeof alias !== 'string') {
      continue;
    }

    const rawId = normalizeRawModelId(key);
    const normalizedAlias = alias.trim();
    if (
      !rawId
      || !normalizedAlias
      || (knownIds.size > 0 && !knownIds.has(rawId) && rawId !== DROID_DEFAULT_MODEL_ID)
    ) {
      continue;
    }

    normalized[rawId] = normalizedAlias;
  }

  return normalized;
}

function normalizeDroidPreferredEffortByModel(
  value: unknown,
  discoveredModels: DroidDiscoveredModel[] = [],
): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const knownIds = new Set(discoveredModels.map(model => model.rawId));
  const normalized: Record<string, string> = {};
  for (const [key, effort] of Object.entries(value as Record<string, unknown>)) {
    const rawId = normalizeRawModelId(key);
    if (!rawId || (knownIds.size > 0 && !knownIds.has(rawId) && rawId !== DROID_DEFAULT_MODEL_ID)) {
      continue;
    }

    if (typeof effort === 'string' && /^[a-z][a-z\d_-]*$/.test(effort)
      && effort !== DROID_MODEL_DEFAULT_EFFORT) {
      normalized[rawId] = effort;
    }
  }

  return normalized;
}

function pruneStringMapToModels(
  value: Record<string, string>,
  visibleModels: string[],
): Record<string, string> {
  if (visibleModels.length === 0) {
    return {};
  }

  const visible = new Set(visibleModels);
  const pruned: Record<string, string> = {};
  for (const [rawId, entry] of Object.entries(value)) {
    if (visible.has(rawId)) {
      pruned[rawId] = entry;
    }
  }
  return pruned;
}

function normalizeReasoningLevelsByModel(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const entries: Array<[string, string[]]> = [];
  for (const [model, levels] of Object.entries(value)) {
    if (Array.isArray(levels)) {
      entries.push([normalizeRawModelId(model), [...new Set(levels.filter(
        (level): level is string => typeof level === 'string' && /^[a-z][a-z\d_-]*$/.test(level)
          && level !== DROID_MODEL_DEFAULT_EFFORT,
      ))]]);
    }
  }
  return Object.fromEntries(entries);
}
