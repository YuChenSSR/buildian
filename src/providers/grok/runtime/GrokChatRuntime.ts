import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { getRuntimeEnvironmentText } from '../../../core/providers/providerEnvironment';
import { ProviderSettingsCoordinator } from '../../../core/providers/ProviderSettingsCoordinator';
import type { ProviderCapabilities } from '../../../core/providers/types';
import type { ChatRuntime } from '../../../core/runtime/ChatRuntime';
import type {
  ApprovalCallback,
  ApprovalDecisionOption,
  AskUserQuestionCallback,
  AutoTurnCallback,
  ChatRewindMode,
  ChatRewindResult,
  ChatRuntimeEnsureReadyOptions,
  ChatRuntimeQueryOptions,
  ChatTurnMetadata,
  ChatTurnRequest,
  PreparedChatTurn,
  SessionUpdateResult,
  SubagentRuntimeState,
} from '../../../core/runtime/types';
import type {
  ApprovalDecision,
  ChatMessage,
  Conversation,
  ExitPlanModeCallback,
  SlashCommand,
  StreamChunk,
  ToolCallInfo,
} from '../../../core/types';
import type ClaudianPlugin from '../../../main';
import { getEnhancedPath, parseEnvironmentVariables } from '../../../utils/env';
import { getVaultPath } from '../../../utils/path';
import {
  type AcpAvailableCommand,
  AcpClientConnection,
  type AcpInitializeResponse,
  AcpJsonRpcTransport,
  type AcpReadTextFileRequest,
  type AcpRequestPermissionRequest,
  type AcpRequestPermissionResponse,
  type AcpSessionConfigOption,
  type AcpSessionModelState,
  type AcpSessionModeState,
  type AcpSessionNotification,
  AcpSessionUpdateNormalizer,
  AcpSubprocess,
  type AcpUsage,
  type AcpUsageUpdate,
  type AcpWriteTextFileRequest,
  buildAcpUsageInfo,
  extractAcpSessionModelState,
  extractAcpSessionModeState,
  extractAcpSessionThoughtLevelState,
  findSessionConfigSelectOption,
  flattenAcpSessionConfigSelectOptions,
} from '../../acp';
import { GROK_PROVIDER_CAPABILITIES } from '../capabilities';
import {
  decodeGrokModelId,
  encodeGrokModelId,
  GROK_DEFAULT_MODEL_ID,
  isGrokModelSelectionId,
  normalizeGrokDiscoveredModels,
  normalizeGrokReasoningLevel,
} from '../models';
import {
  getGrokProviderSettings,
  updateGrokProviderSettings,
} from '../settings';
import type { GrokProviderState } from '../types';
import { getGrokState } from '../types';
import { buildGrokPromptBlocks, buildGrokPromptText } from './buildGrokPrompt';
import { probeUnifiedGrokCli } from './grokCliVersion';

interface ActiveTurn {
  queue: StreamChunkQueue;
  sessionId: string;
}

interface GrokLaunchSpec {
  args: string[];
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  launchKey: string;
  unified: boolean;
}

class StreamChunkQueue {
  private closed = false;
  private readonly items: StreamChunk[] = [];
  private readonly waiters: Array<(chunk: StreamChunk | null) => void> = [];

  push(chunk: StreamChunk): void {
    if (this.closed) {
      return;
    }

    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(chunk);
      return;
    }
    this.items.push(chunk);
  }

  close(): void {
    if (this.closed) {
      return;
    }

    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()?.(null);
    }
  }

  async next(): Promise<StreamChunk | null> {
    if (this.items.length > 0) {
      return this.items.shift() ?? null;
    }

    if (this.closed) {
      return null;
    }

    return new Promise<StreamChunk | null>((resolve) => {
      this.waiters.push(resolve);
    });
  }
}

export class GrokChatRuntime implements ChatRuntime {
  readonly providerId = 'grok' as const;

  private activeTurn: ActiveTurn | null = null;
  private agentVersion: string | null = null;
  private approvalCallback: ApprovalCallback | null = null;
  private connection: AcpClientConnection | null = null;
  private contextUsage: AcpUsageUpdate | null = null;
  private currentLaunchKey: string | null = null;
  private cliProbe: { key: string; result: Promise<boolean> } | null = null;
  private currentTurnMetadata: ChatTurnMetadata = {};
  private loadedSessionId: string | null = null;
  private process: AcpSubprocess | null = null;
  private promptUsage: AcpUsage | null = null;
  private ready = false;
  private readonly readyListeners = new Set<(ready: boolean) => void>();
  private sessionId: string | null = null;
  private sessionInvalidated = false;
  private readonly sessionCwds = new Map<string, string>();
  private readonly sessionUpdateNormalizer = new AcpSessionUpdateNormalizer();
  private readonly supportedCommandWaiters: Array<(commands: SlashCommand[]) => void> = [];
  private supportedCommands: SlashCommand[] = [];
  private transport: AcpJsonRpcTransport | null = null;
  private unifiedCli = false;
  private unregisterTransportClose: (() => void) | null = null;

  constructor(private readonly plugin: ClaudianPlugin) {}

  getCapabilities(): Readonly<ProviderCapabilities> {
    return GROK_PROVIDER_CAPABILITIES;
  }

  prepareTurn(request: ChatTurnRequest): PreparedChatTurn {
    return {
      isCompact: false,
      mcpMentions: request.enabledMcpServers ?? new Set(),
      persistedContent: '',
      prompt: buildGrokPromptText(request),
      request,
    };
  }

  onReadyStateChange(listener: (ready: boolean) => void): () => void {
    this.readyListeners.add(listener);
    return () => {
      this.readyListeners.delete(listener);
    };
  }

  setResumeCheckpoint(_checkpointId: string | undefined): void {}

  syncConversationState(
    conversation: { providerState?: Record<string, unknown>; sessionId?: string | null } | null,
  ): void {
    if (!conversation) {
      this.sessionId = null;
      this.loadedSessionId = null;
      this.sessionInvalidated = false;
      this.agentVersion = null;
      this.setSupportedCommands([]);
      return;
    }

    const nextSessionId = conversation.sessionId ?? null;
    if (this.sessionId !== nextSessionId) {
      this.loadedSessionId = null;
      this.sessionInvalidated = false;
      this.setSupportedCommands([]);
    }
    this.sessionId = nextSessionId;
    const state = getGrokState(conversation.providerState);
    this.agentVersion = state.agentVersion ?? this.agentVersion;
  }

  async reloadMcpServers(): Promise<void> {}

  async ensureReady(options?: ChatRuntimeEnsureReadyOptions): Promise<boolean> {
    const settings = getGrokProviderSettings(this.plugin.settings);
    if (!settings.enabled) {
      this.setReady(false);
      return false;
    }

    const cwd = getVaultPath(this.plugin.app) ?? process.cwd();
    const resolvedCliPath = this.plugin.getResolvedProviderCliPath('grok') ?? 'grok';
    const providerSettings = this.getProviderSettings();
    const envText = getRuntimeEnvironmentText(this.plugin.settings, 'grok');
    const probeKey = JSON.stringify([resolvedCliPath, cwd, envText]);
    if (this.cliProbe?.key !== probeKey || options?.force) {
      this.cliProbe = {
        key: probeKey,
        result: probeUnifiedGrokCli(resolvedCliPath, cwd, this.buildEnvironment(resolvedCliPath, envText)),
      };
    }
    const unified = await this.cliProbe.result;
    const launchSpec = this.buildLaunchSpec({
      command: resolvedCliPath,
      cwd,
      effort: this.resolveSelectedEffort(providerSettings),
      envText,
      model: this.resolveSelectedRawModelId(providerSettings),
      permissionMode: this.resolvePermissionMode(providerSettings),
      unified,
    });

    const shouldRestart = !this.process
      || !this.transport
      || !this.connection
      || !this.process.isAlive()
      || this.transport.isClosed
      || options?.force === true
      || this.currentLaunchKey !== launchSpec.launchKey;

    if (shouldRestart) {
      await this.shutdownProcess();
      try {
        await this.startProcess(launchSpec);
      } catch (error) {
        const message = this.formatRuntimeError(error);
        await this.shutdownProcess();
        throw new Error(message, { cause: error });
      }
      this.currentLaunchKey = launchSpec.launchKey;
      this.loadedSessionId = null;
    }

    const targetSessionId = this.sessionId;
    if (targetSessionId) {
      if (this.loadedSessionId !== targetSessionId) {
        const loaded = await this.loadSession(targetSessionId, cwd);
        if (!loaded) {
          this.sessionInvalidated = true;
          this.clearActiveSession();
        }
      }
      return true;
    }

    if (!this.sessionId && !this.sessionInvalidated) {
      if (options?.allowSessionCreation === false) {
        return true;
      }
      return Boolean(await this.createSession(cwd));
    }

    return true;
  }

  async *query(
    turn: PreparedChatTurn,
    conversationHistory?: ChatMessage[],
    _queryOptions?: ChatRuntimeQueryOptions,
  ): AsyncGenerator<StreamChunk> {
    const previousMessages = conversationHistory ?? [];
    const expectedSessionId = this.sessionId;
    let shouldBootstrapHistory = previousMessages.length > 0
      && (!expectedSessionId || this.sessionInvalidated);

    if (!(await this.ensureReady())) {
      yield { type: 'error', content: 'Failed to start Grok. Check the CLI path and login state.' };
      yield { type: 'done' };
      return;
    }

    if (!this.connection) {
      yield { type: 'error', content: 'Grok runtime is not ready.' };
      yield { type: 'done' };
      return;
    }

    const cwd = getVaultPath(this.plugin.app) ?? process.cwd();
    if (expectedSessionId && !this.sessionId) {
      shouldBootstrapHistory = previousMessages.length > 0;
    }

    if (!this.sessionId) {
      const sessionId = await this.createSession(cwd);
      if (!sessionId) {
        yield { type: 'error', content: 'Failed to create a Grok session.' };
        yield { type: 'done' };
        return;
      }
    }

    const sessionId = this.sessionId!;
    this.activeTurn?.queue.close();
    this.activeTurn = {
      queue: new StreamChunkQueue(),
      sessionId,
    };
    this.currentTurnMetadata = {};
    this.contextUsage = null;
    this.promptUsage = null;
    this.sessionUpdateNormalizer.reset();

    const activeTurn = this.activeTurn;
    const promptPromise = this.connection.prompt({
      prompt: buildGrokPromptBlocks(
        turn.request,
        shouldBootstrapHistory ? previousMessages : [],
      ),
      sessionId,
    }).then((response) => {
      if (response.userMessageId) {
        this.currentTurnMetadata.userMessageId = response.userMessageId;
      }
      this.promptUsage = response.usage ?? null;

      const usage = buildAcpUsageInfo({
        contextWindow: this.contextUsage,
        model: this.getActiveDisplayModel(),
        promptUsage: this.promptUsage,
      });
      if (usage) {
        activeTurn.queue.push({ sessionId, type: 'usage', usage });
      }

      activeTurn.queue.push({ type: 'done' });
      activeTurn.queue.close();
    }).catch((error) => {
      activeTurn.queue.push({
        type: 'error',
        content: this.formatRuntimeError(error),
      });
      activeTurn.queue.push({ type: 'done' });
      activeTurn.queue.close();
    }).finally(() => {
      if (this.activeTurn === activeTurn) {
        this.activeTurn = null;
      }
    });

    try {
      while (true) {
        const chunk = await activeTurn.queue.next();
        if (!chunk) {
          break;
        }
        yield chunk;
      }
      await promptPromise;
    } finally {
      if (this.activeTurn === activeTurn) {
        this.activeTurn = null;
      }
    }
  }

  cancel(): void {
    if (this.connection && this.sessionId) {
      this.connection.cancel({ sessionId: this.sessionId });
    }
  }

  resetSession(): void {
    this.clearActiveSession();
    this.sessionInvalidated = false;
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  consumeSessionInvalidation(): boolean {
    const invalidated = this.sessionInvalidated;
    this.sessionInvalidated = false;
    return invalidated;
  }

  isReady(): boolean {
    return this.ready;
  }

  async getSupportedCommands(): Promise<SlashCommand[]> {
    if (this.supportedCommands.length > 0) {
      return [...this.supportedCommands];
    }

    if (!this.connection) {
      return [];
    }

    return this.waitForSupportedCommands();
  }

  getAuxiliaryModel(): string | null {
    return this.getActiveDisplayModel() ?? null;
  }

  cleanup(): void {
    this.activeTurn?.queue.close();
    void this.shutdownProcess();
  }

  async rewind(
    _userMessageId: string,
    _assistantMessageId: string,
    _mode?: ChatRewindMode,
  ): Promise<ChatRewindResult> {
    return { canRewind: false };
  }

  setApprovalCallback(callback: ApprovalCallback | null): void {
    this.approvalCallback = callback;
  }

  setApprovalDismisser(_dismisser: (() => void) | null): void {}
  setAskUserQuestionCallback(_callback: AskUserQuestionCallback | null): void {}
  setExitPlanModeCallback(_callback: ExitPlanModeCallback | null): void {}
  setPermissionModeSyncCallback(_callback: ((sdkMode: string) => void) | null): void {}
  setSubagentHookProvider(_getState: () => SubagentRuntimeState): void {}
  setAutoTurnCallback(_callback: AutoTurnCallback | null): void {}

  consumeTurnMetadata(): ChatTurnMetadata {
    const metadata = this.currentTurnMetadata;
    this.currentTurnMetadata = {};
    return metadata;
  }

  buildSessionUpdates(params: {
    conversation: Conversation | null;
    sessionInvalidated: boolean;
  }): SessionUpdateResult {
    const existingState = params.conversation
      ? getGrokState(params.conversation.providerState)
      : null;
    const providerState: GrokProviderState = {
      ...(this.agentVersion || existingState?.agentVersion
        ? { agentVersion: this.agentVersion ?? existingState?.agentVersion }
        : {}),
    };
    const updates: Partial<Conversation> = {
      providerState: Object.keys(providerState).length > 0
        ? providerState as Record<string, unknown>
        : undefined,
      sessionId: this.sessionId,
    };

    if (params.sessionInvalidated && !this.sessionId) {
      updates.providerState = undefined;
      updates.sessionId = null;
    }

    return { updates };
  }

  resolveSessionIdForFork(conversation: Conversation | null): string | null {
    return this.sessionId ?? conversation?.sessionId ?? null;
  }

  async loadSubagentToolCalls(_agentId: string): Promise<ToolCallInfo[]> {
    return [];
  }

  async loadSubagentFinalResult(_agentId: string): Promise<string | null> {
    return null;
  }

  private buildEnvironment(command: string, envText: string): NodeJS.ProcessEnv {
    const customEnv = parseEnvironmentVariables(envText);
    return {
      ...process.env,
      ...customEnv,
      PATH: getEnhancedPath(customEnv.PATH, path.isAbsolute(command) ? command : undefined),
    };
  }

  private buildLaunchSpec(params: {
    command: string;
    cwd: string;
    effort: string;
    envText: string;
    model: string | null;
    permissionMode: string;
    unified?: boolean;
  }): GrokLaunchSpec {
    const unified = params.unified === true;
    const args: string[] = [];
    if (unified) {
      if (params.model && params.model !== GROK_DEFAULT_MODEL_ID) {
        args.push('--model', params.model);
      }
      if (params.permissionMode === 'plan') {
        args.push('--plan');
      } else if (params.permissionMode === 'yolo') {
        args.push('--force');
      }
      args.push('acp');
    } else {
      args.push('--no-auto-update');
      if (params.permissionMode === 'plan') {
        args.push('--permission-mode', 'plan');
      }
      args.push('agent');
      if (params.model) {
        args.push('--model', params.model);
      }
      if (params.effort) {
        args.push('--reasoning-effort', params.effort);
      }
      if (params.permissionMode === 'yolo') {
        args.push('--always-approve');
      }
      args.push('stdio');
    }

    return {
      args,
      command: params.command,
      cwd: params.cwd,
      env: this.buildEnvironment(params.command, params.envText),
      unified,
      launchKey: JSON.stringify({
        args,
        command: params.command,
        cwd: params.cwd,
        effort: params.effort,
        envText: params.envText,
      }),
    };
  }

  private async startProcess(launchSpec: GrokLaunchSpec): Promise<void> {
    this.process = new AcpSubprocess({
      args: launchSpec.args,
      command: launchSpec.command,
      cwd: launchSpec.cwd,
      env: launchSpec.env,
    });
    this.process.start();

    this.transport = new AcpJsonRpcTransport({
      input: this.process.stdout,
      onClose: (listener) => this.process!.onClose(listener),
      output: this.process.stdin,
    });
    const transport = this.transport;
    this.unregisterTransportClose = transport.onClose(() => {
      if (this.transport === transport) {
        this.setReady(false);
      }
    });

    this.connection = new AcpClientConnection({
      clientInfo: {
        name: 'claudian',
        version: this.plugin.manifest?.version ?? '0.0.0',
      },
      delegate: {
        fileSystem: {
          readTextFile: (request) => this.readTextFile(request),
          writeTextFile: (request) => this.writeTextFile(request),
        },
        onSessionNotification: (notification) => this.handleSessionNotification(notification),
        requestPermission: (request) => this.handlePermissionRequest(request),
      },
      transport: this.transport,
    });

    this.transport.start();
    const initResponse = await this.connection.initialize();
    this.unifiedCli = launchSpec.unified;
    await this.authenticate(initResponse, this.unifiedCli);
    await this.syncInitializeMetadata(initResponse);
    this.setReady(true);
  }

  private async authenticate(initResponse: AcpInitializeResponse, unified = false): Promise<void> {
    const methods = initResponse.authMethods ?? [];
    if (methods.length === 0) {
      return;
    }

    const method = methods.find(entry => entry.id === 'cached_token')
      ?? methods.find(entry => entry.id === 'xai.api_key');
    if (!method) {
      if (unified) {
        // Unified Grok can use an existing CLI login even when it advertises interactive methods.
        return;
      }
      throw new Error('Grok is not authenticated. Run `grok login` in a terminal, then try again.');
    }

    await this.connection!.authenticate({
      methodId: method.id,
      _meta: { headless: true },
    });
  }

  private async shutdownProcess(): Promise<void> {
    this.setReady(false);
    this.activeTurn?.queue.close();
    this.activeTurn = null;
    this.setSupportedCommands([]);

    this.unregisterTransportClose?.();
    this.unregisterTransportClose = null;

    this.connection?.dispose();
    this.connection = null;

    this.transport?.dispose();
    this.transport = null;

    if (this.process) {
      await this.process.shutdown().catch(() => {});
      this.process = null;
    }
  }

  private async createSession(cwd: string): Promise<string | null> {
    if (!this.connection) {
      return null;
    }

    try {
      this.setSupportedCommands([]);
      const response = await this.connection.newSession({
        cwd,
        mcpServers: [],
      });
      this.loadedSessionId = response.sessionId;
      this.sessionId = response.sessionId;
      this.sessionCwds.set(response.sessionId, cwd);
      const configOptions = this.unifiedCli
        ? await this.applyUnifiedSessionConfig(response.sessionId, response.configOptions, response.modes)
        : response.configOptions;
      await this.syncSessionModelState({ configOptions, models: response.models });
      return response.sessionId;
    } catch (error) {
      this.clearActiveSession();
      if (this.unifiedCli && error instanceof Error && /authenticat|sign[ -]?in|login/i.test(error.message)) {
        throw new Error('Grok is not authenticated. Run `grok login` in a terminal, then try again.', { cause: error });
      }
      return null;
    }
  }

  private async loadSession(sessionId: string, cwd: string): Promise<boolean> {
    if (!this.connection) {
      return false;
    }

    try {
      this.setSupportedCommands([]);
      const response = await this.connection.loadSession({
        cwd,
        mcpServers: [],
        sessionId,
      });
      this.sessionInvalidated = false;
      this.loadedSessionId = response.sessionId;
      this.sessionId = response.sessionId;
      this.sessionCwds.set(response.sessionId, cwd);
      const configOptions = this.unifiedCli
        ? await this.applyUnifiedSessionConfig(response.sessionId, response.configOptions, response.modes)
        : response.configOptions;
      await this.syncSessionModelState({ configOptions, models: response.models });
      return true;
    } catch {
      return false;
    }
  }

  private async applyUnifiedSessionConfig(
    sessionId: string,
    options?: AcpSessionConfigOption[] | null,
    modes?: AcpSessionModeState | null,
  ): Promise<AcpSessionConfigOption[] | null | undefined> {
    const connection = this.connection;
    if (!connection) {
      return options;
    }

    const settings = this.getProviderSettings();
    const model = this.resolveSelectedRawModelId(settings);
    const modelOption = findSessionConfigSelectOption(options, 'model');
    let configOptions = options;
    if (model && model !== GROK_DEFAULT_MODEL_ID && modelOption && modelOption.currentValue !== model
      && flattenAcpSessionConfigSelectOptions(modelOption.options).some(option => option.value === model)) {
      const response = await connection.setConfigOption({ configId: modelOption.id, sessionId, type: 'select', value: model });
      configOptions = response.configOptions ?? configOptions;
    }

    const effort = this.resolveSelectedEffort(settings);
    const thoughtLevel = extractAcpSessionThoughtLevelState({ configOptions });
    if (thoughtLevel.configId && thoughtLevel.currentLevel !== effort
      && thoughtLevel.availableLevels.some(level => level.id === effort)) {
      const response = await connection.setConfigOption({ configId: thoughtLevel.configId, sessionId, type: 'select', value: effort });
      configOptions = response.configOptions ?? configOptions;
    }

    const mode = this.resolvePermissionMode(settings) === 'plan' ? 'plan' : 'agent';
    const modeState = extractAcpSessionModeState({ configOptions, modes });
    if (modeState.currentModeId !== mode && modeState.availableModes.some(option => option.id === mode)) {
      const modeOption = findSessionConfigSelectOption(configOptions, 'mode');
      if (modeOption) {
        const response = await connection.setConfigOption({ configId: modeOption.id, sessionId, type: 'select', value: mode });
        configOptions = response.configOptions ?? configOptions;
      } else {
        await connection.setMode({ modeId: mode, sessionId });
      }
    }
    return configOptions;
  }

  private async handleSessionNotification(notification: AcpSessionNotification): Promise<void> {
    if (notification.sessionId !== this.sessionId) {
      return;
    }

    const normalized = this.sessionUpdateNormalizer.normalize(notification.update);
    if (normalized.type === 'config_options') {
      await this.syncSessionModelState({
        configOptions: normalized.configOptions,
      });
      return;
    }

    if (normalized.type === 'commands') {
      this.setSupportedCommands(normalized.commands);
      return;
    }

    if (!this.activeTurn || this.activeTurn.sessionId !== notification.sessionId) {
      return;
    }

    switch (normalized.type) {
      case 'message_chunk':
        if (normalized.role === 'assistant' && normalized.messageId) {
          this.currentTurnMetadata.assistantMessageId = normalized.messageId;
        }
        if (normalized.role === 'user' && normalized.messageId) {
          this.currentTurnMetadata.userMessageId = normalized.messageId;
        }
        for (const chunk of normalized.streamChunks) {
          this.activeTurn.queue.push(chunk);
        }
        return;
      case 'tool_call':
      case 'tool_call_update':
        for (const chunk of normalized.streamChunks) {
          this.activeTurn.queue.push(chunk);
        }
        return;
      case 'usage': {
        this.contextUsage = normalized.usage;
        const usage = buildAcpUsageInfo({
          contextWindow: normalized.usage,
          model: this.getActiveDisplayModel(),
          promptUsage: this.promptUsage,
        });
        if (usage) {
          this.activeTurn.queue.push({
            sessionId: notification.sessionId,
            type: 'usage',
            usage,
          });
        }
        return;
      }
      default:
        return;
    }
  }

  private async syncInitializeMetadata(response: AcpInitializeResponse): Promise<void> {
    const meta = getRecord((response as { _meta?: unknown })._meta);
    this.agentVersion = getString(meta.agentVersion) ?? this.agentVersion;

    const commands = normalizeGrokCommands(meta.availableCommands);
    if (commands.length > 0) {
      this.setSupportedCommands(commands);
    }

    const modelState = getRecord(meta.modelState);
    const models = normalizeGrokDiscoveredModels(
      Array.isArray(modelState.availableModels) ? modelState.availableModels : [],
    );
    const currentRawModelId = getString(modelState.currentModelId);
    if (models.length === 0 && !currentRawModelId) {
      return;
    }

    const settingsBag = this.plugin.settings as unknown as Record<string, unknown>;
    const currentSettings = getGrokProviderSettings(settingsBag);
    const nextModels = models.length > 0
      ? models
      : currentRawModelId
        ? [{ label: currentRawModelId, rawId: currentRawModelId }]
        : [];
    if (!sameGrokModels(currentSettings.discoveredModels, nextModels)) {
      updateGrokProviderSettings(settingsBag, { discoveredModels: nextModels });
      await this.plugin.saveSettings();
      this.refreshModelSelectors();
    }
  }

  private async syncSessionModelState(params: {
    configOptions?: AcpSessionConfigOption[] | null;
    models?: AcpSessionModelState | null;
  }): Promise<void> {
    const acpState = extractAcpSessionModelState(params);
    const models = normalizeGrokDiscoveredModels(acpState.availableModels.map((model) => ({
      ...(model.description ? { description: model.description } : {}),
      label: model.name,
      rawId: model.id,
    })));

    if (models.length === 0) {
      return;
    }

    const settingsBag = this.plugin.settings as unknown as Record<string, unknown>;
    const currentSettings = getGrokProviderSettings(settingsBag);
    if (sameGrokModels(currentSettings.discoveredModels, models)) {
      return;
    }

    updateGrokProviderSettings(settingsBag, { discoveredModels: models });
    await this.plugin.saveSettings();
    this.refreshModelSelectors();
  }

  private async handlePermissionRequest(
    request: AcpRequestPermissionRequest,
  ): Promise<AcpRequestPermissionResponse> {
    if (!this.approvalCallback) {
      return { outcome: { outcome: 'cancelled' } };
    }

    const input = normalizeApprovalInput(request.toolCall.rawInput);
    const toolName = request.toolCall.title || request.toolCall.kind || 'tool';
    const blockedPath = extractPermissionPath(input, request.toolCall.locations);
    const decision = await this.approvalCallback(
      formatPermissionLabel(toolName),
      input,
      blockedPath
        ? 'Grok wants to access this path.'
        : `Grok wants permission to use ${formatPermissionLabel(toolName)}.`,
      {
        ...(blockedPath ? { blockedPath } : {}),
        decisionOptions: buildAcpApprovalDecisionOptions(request.options),
      },
    );

    return mapApprovalDecision(decision, request.options);
  }

  private async readTextFile(
    request: AcpReadTextFileRequest,
  ): Promise<{ content: string }> {
    const resolvedPath = this.resolveSessionPath(request.sessionId, request.path);
    const content = await fs.readFile(resolvedPath, 'utf-8');

    if (request.line === undefined && request.limit === undefined) {
      return { content };
    }

    const lines = content.split(/\r?\n/);
    const startIndex = Math.max(0, (request.line ?? 1) - 1);
    const endIndex = request.limit
      ? startIndex + Math.max(0, request.limit)
      : lines.length;

    return {
      content: lines.slice(startIndex, endIndex).join('\n'),
    };
  }

  private async writeTextFile(
    request: AcpWriteTextFileRequest,
  ): Promise<Record<string, never>> {
    const resolvedPath = this.resolveSessionPath(request.sessionId, request.path);
    await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
    await fs.writeFile(resolvedPath, request.content, 'utf-8');
    return {};
  }

  private resolveSessionPath(sessionId: string, rawPath: string): string {
    if (path.isAbsolute(rawPath)) {
      return rawPath;
    }

    const cwd = this.sessionCwds.get(sessionId)
      ?? getVaultPath(this.plugin.app)
      ?? process.cwd();
    return path.resolve(cwd, rawPath);
  }

  private getProviderSettings(): Record<string, unknown> {
    return ProviderSettingsCoordinator.getProviderSettingsSnapshot(
      this.plugin.settings,
      this.providerId,
    );
  }

  private resolveSelectedRawModelId(providerSettings: Record<string, unknown>): string | null {
    const selectedModel = typeof providerSettings.model === 'string'
      ? providerSettings.model
      : '';
    if (!isGrokModelSelectionId(selectedModel)) {
      return GROK_DEFAULT_MODEL_ID;
    }

    return decodeGrokModelId(selectedModel) ?? GROK_DEFAULT_MODEL_ID;
  }

  private resolveSelectedEffort(providerSettings: Record<string, unknown>): string {
    return normalizeGrokReasoningLevel(providerSettings.effortLevel);
  }

  private resolvePermissionMode(providerSettings: Record<string, unknown>): string {
    const mode = typeof providerSettings.permissionMode === 'string'
      ? providerSettings.permissionMode
      : '';
    return mode === 'plan' || mode === 'yolo' ? mode : 'normal';
  }

  private getActiveDisplayModel(): string | undefined {
    const rawId = this.resolveSelectedRawModelId(this.getProviderSettings());
    return rawId ? encodeGrokModelId(rawId) : undefined;
  }

  private setSupportedCommands(commands: SlashCommand[]): void {
    this.supportedCommands = commands.map((command) => ({ ...command }));
    const waiters = this.supportedCommandWaiters.splice(0);
    for (const waiter of waiters) {
      waiter(this.supportedCommands);
    }
  }

  private waitForSupportedCommands(timeoutMs = 250): Promise<SlashCommand[]> {
    if (this.supportedCommands.length > 0) {
      return Promise.resolve([...this.supportedCommands]);
    }

    return new Promise<SlashCommand[]>((resolve) => {
      const waiter = (commands: SlashCommand[]) => {
        window.clearTimeout(timeoutId);
        resolve([...commands]);
      };
      const timeoutId = window.setTimeout(() => {
        const index = this.supportedCommandWaiters.indexOf(waiter);
        if (index >= 0) {
          this.supportedCommandWaiters.splice(index, 1);
        }
        resolve([...this.supportedCommands]);
      }, timeoutMs);

      this.supportedCommandWaiters.push(waiter);
    });
  }

  private refreshModelSelectors(): void {
    for (const view of this.plugin.getAllViews()) {
      view.refreshModelSelector();
    }
  }

  private setReady(ready: boolean): void {
    if (this.ready === ready) {
      return;
    }

    this.ready = ready;
    for (const listener of this.readyListeners) {
      listener(ready);
    }
  }

  private formatRuntimeError(error: unknown): string {
    const baseMessage = error instanceof Error ? error.message : 'Grok request failed';
    const stderr = this.process?.getStderrSnapshot();
    return stderr ? `${baseMessage}\n\n${stderr}` : baseMessage;
  }

  private clearActiveSession(): void {
    this.sessionId = null;
    this.loadedSessionId = null;
    this.setSupportedCommands([]);
  }
}

function normalizeGrokCommands(value: unknown): SlashCommand[] {
  const commands = Array.isArray(value) ? value as AcpAvailableCommand[] : [];
  const normalized: SlashCommand[] = [];

  for (const command of commands) {
    const name = command.name?.trim().replace(/^\/+/, '');
    if (!name) {
      continue;
    }

    normalized.push({
      argumentHint: command.input?.hint ?? undefined,
      content: '',
      description: command.description ?? undefined,
      id: `grok:${name}`,
      name,
      source: 'sdk',
    });
  }

  return normalized;
}

function normalizeApprovalInput(rawInput: unknown): Record<string, unknown> {
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    return rawInput as Record<string, unknown>;
  }
  if (rawInput === undefined) {
    return {};
  }
  return { value: rawInput };
}

function extractPermissionPath(
  input: Record<string, unknown>,
  locations: Array<{ path: string }> | null | undefined,
): string | undefined {
  for (const key of ['filepath', 'filePath', 'path', 'parentDir']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }

  const locationPath = locations?.find((location) => location.path.trim())?.path;
  return locationPath?.trim() || undefined;
}

function mapApprovalDecision(
  decision: ApprovalDecision,
  options: readonly {
    kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
    optionId: string;
  }[],
): AcpRequestPermissionResponse {
  if (decision === 'allow') {
    return selectPermissionOption(options, ['allow_once', 'allow_always']);
  }

  if (decision === 'allow-always') {
    return selectPermissionOption(options, ['allow_always', 'allow_once']);
  }

  if (decision === 'deny') {
    return selectPermissionOption(options, ['reject_once', 'reject_always']);
  }

  if (typeof decision === 'object' && decision.type === 'select-option') {
    return {
      outcome: {
        optionId: decision.value,
        outcome: 'selected',
      },
    };
  }

  return { outcome: { outcome: 'cancelled' } };
}

function buildAcpApprovalDecisionOptions(
  options: readonly {
    kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
    name: string;
    optionId: string;
  }[],
): ApprovalDecisionOption[] {
  return options.map((option) => ({
    ...(option.kind === 'allow_once'
      ? { decision: 'allow' as const }
      : option.kind === 'allow_always'
        ? { decision: 'allow-always' as const }
        : {}),
    label: option.name,
    value: option.optionId,
  }));
}

function selectPermissionOption(
  options: readonly {
    kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
    optionId: string;
  }[],
  preferredKinds: readonly ('allow_once' | 'allow_always' | 'reject_once' | 'reject_always')[],
): AcpRequestPermissionResponse {
  for (const kind of preferredKinds) {
    const option = options.find((entry) => entry.kind === kind);
    if (option) {
      return {
        outcome: {
          optionId: option.optionId,
          outcome: 'selected',
        },
      };
    }
  }

  return { outcome: { outcome: 'cancelled' } };
}

function formatPermissionLabel(permissionId: string): string {
  return permissionId
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(' ');
}

function sameGrokModels(left: Array<{ contextWindow?: number; description?: string; label: string; rawId: string }>, right: Array<{ contextWindow?: number; description?: string; label: string; rawId: string }>): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function getRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function getString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}
