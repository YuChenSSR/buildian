import type { ProviderReasoningOption, ProviderUIOption } from '../../core/providers/types';

export const AMP_PROVIDER_ID = 'amp';
export const AMP_MODEL_ID = 'amp';
export const AMP_MODEL_LABEL = 'Amp';
export const AMP_CONTEXT_WINDOW = 200_000;

export interface AmpModelSelection {
  model?: string;
  effort?: string;
}

const AMP_MODEL_PREFIX = `${AMP_PROVIDER_ID}:`;
const AMP_LEGACY_SELECTIONS = new Set(['amp', 'amp:amp', 'amp:default', 'amp:low',
  'amp:medium', 'amp:high', 'amp:ultra', 'amp:smart', 'amp:deep', 'amp:rush', 'amp:large']);
const AMP_PROVIDER_MODEL_ID = /^[a-z\d][a-z\d._-]*(?:\/[a-z\d][a-z\d._:-]*)+$/i;

function decodeAmpModel(model: string): string | undefined {
  const id = model.trim();
  const rawId = id.startsWith(AMP_MODEL_PREFIX) ? id.slice(AMP_MODEL_PREFIX.length) : '';
  return AMP_PROVIDER_MODEL_ID.test(rawId) ? rawId : undefined;
}

function readAmpModelOptions(value: string): Map<string, string[]> {
  const models = new Map<string, string[]>();
  for (const line of value.split(/\r?\n/)) {
    const [model = '', ...efforts] = line.trim().split(/\s+/);
    if (AMP_PROVIDER_MODEL_ID.test(model) && !models.has(model)) {
      models.set(model, [...new Set(efforts.map(effort => effort.toLowerCase())
        .filter(effort => /^[a-z][a-z\d_-]*$/.test(effort) && effort !== 'default'))]);
    }
  }
  return models;
}

export function isAmpModelSelectionId(model: string): boolean {
  return AMP_LEGACY_SELECTIONS.has(model.trim().toLowerCase()) || Boolean(decodeAmpModel(model));
}

export function normalizeAmpModelId(model: string | null | undefined): string {
  const id = model?.trim() || AMP_MODEL_ID;
  return AMP_LEGACY_SELECTIONS.has(id.toLowerCase()) ? AMP_MODEL_ID : id;
}

export function resolveAmpModelSelection(
  model: string | null | undefined,
  effort?: string,
  modelOptions = '',
): AmpModelSelection {
  const rawId = decodeAmpModel(model ?? '');
  if (!rawId) {
    return {};
  }

  const normalizedEffort = effort?.trim().toLowerCase();
  return normalizedEffort && readAmpModelOptions(modelOptions).get(rawId)?.includes(normalizedEffort)
    ? { model: rawId, effort: normalizedEffort }
    : { model: rawId };
}

export function buildAmpModelOptions(modelOptions = ''): ProviderUIOption[] {
  return [
    {
      description: 'Use the model selected by the Amp CLI',
      label: 'Amp Default',
      value: AMP_MODEL_ID,
    },
    ...Array.from(readAmpModelOptions(modelOptions).keys(), (id) => ({
      label: id,
      value: `${AMP_MODEL_PREFIX}${id}`,
    })),
  ];
}

export function getAmpReasoningOptions(model: string, modelOptions: string): ProviderReasoningOption[] {
  const rawId = decodeAmpModel(model);
  const efforts = rawId ? readAmpModelOptions(modelOptions).get(rawId) : undefined;
  if (!efforts?.length) {
    return [];
  }
  return [
    { label: 'Model default', value: 'default' },
    ...efforts.map(effort => ({ label: effort, value: effort })),
  ];
}
