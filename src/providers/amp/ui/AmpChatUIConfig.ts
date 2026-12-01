import type {
  ProviderChatUIConfig,
  ProviderPermissionModeToggleConfig,
  ProviderReasoningOption,
  ProviderUIOption,
} from '../../../core/providers/types';
import { AMP_PROVIDER_ICON } from '../../../shared/icons';
import {
  AMP_CONTEXT_WINDOW,
  AMP_MODEL_ID,
  buildAmpModelOptions,
  getAmpReasoningOptions,
  isAmpModelSelectionId,
  normalizeAmpModelId,
} from '../models';
import { getAmpProviderSettings } from '../settings';

const AMP_PERMISSION_MODE_TOGGLE: ProviderPermissionModeToggleConfig = {
  inactiveValue: 'normal',
  inactiveLabel: 'Ask',
  activeValue: 'yolo',
  activeLabel: 'Bypass',
};

export const ampChatUIConfig: ProviderChatUIConfig = {
  getModelOptions(settings): ProviderUIOption[] {
    const options = buildAmpModelOptions(getAmpProviderSettings(settings).modelOptions);
    const model = typeof settings.model === 'string' ? normalizeAmpModelId(settings.model) : '';
    if (isAmpModelSelectionId(model) && !options.some(option => option.value === model)) {
      options.push({ label: model.slice('amp:'.length), value: model });
    }
    return options;
  },

  ownsModel(model: string): boolean {
    return isAmpModelSelectionId(model);
  },

  isAdaptiveReasoningModel(model: string, settings: Record<string, unknown>): boolean {
    return this.getReasoningOptions(model, settings).length > 0;
  },

  getReasoningOptions(model: string, settings: Record<string, unknown>): ProviderReasoningOption[] {
    return getAmpReasoningOptions(model, getAmpProviderSettings(settings).modelOptions);
  },

  getDefaultReasoningValue(model: string, settings: Record<string, unknown>): string {
    return this.isAdaptiveReasoningModel(model, settings) ? 'default' : '';
  },

  getContextWindowSize(
    model: string,
    customLimits?: Record<string, number>,
  ): number {
    return customLimits?.[model] ?? AMP_CONTEXT_WINDOW;
  },

  isDefaultModel(model: string): boolean {
    return normalizeAmpModelId(model) === AMP_MODEL_ID;
  },

  applyModelDefaults(model: string, settings: unknown): void {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return;
    }

    const settingsBag = settings as Record<string, unknown>;
    settingsBag.model = normalizeAmpModelId(model);
    settingsBag.effortLevel = this.getDefaultReasoningValue(model, settingsBag);
  },

  applyReasoningSelection(model: string, value: string, settings: unknown): void {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return;
    }
    const settingsBag = settings as Record<string, unknown>;
    if (this.getReasoningOptions(model, settingsBag).some(option => option.value === value)) {
      settingsBag.effortLevel = value;
    }
  },

  normalizeModelVariant(model: string): string {
    return isAmpModelSelectionId(model) ? normalizeAmpModelId(model) : model;
  },

  getCustomModelIds(): Set<string> {
    return new Set<string>();
  },

  getPermissionModeToggle(): ProviderPermissionModeToggleConfig {
    return AMP_PERMISSION_MODE_TOGGLE;
  },

  resolvePermissionMode(settings: Record<string, unknown>): string | null {
    return typeof settings.permissionMode === 'string'
      && ['normal', 'yolo'].includes(settings.permissionMode)
      ? settings.permissionMode
      : null;
  },

  applyPermissionMode(value: string, settings: unknown): void {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return;
    }

    (settings as Record<string, unknown>).permissionMode = value === 'yolo' ? 'yolo' : 'normal';
  },

  getModeSelector(): null {
    return null;
  },

  getProviderIcon() {
    return AMP_PROVIDER_ICON;
  },
};
