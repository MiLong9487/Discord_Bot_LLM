import type { AppConfig } from '../../shared/config/schema.js';
import type { AppLogger } from '../../shared/logging/index.js';
import { AntigravityProvider } from './antigravity.js';
import { ClaudeCodeProvider } from './claude.js';
import { CodexProvider } from './codex.js';
import { MockProvider } from './mock.js';
import type { AgentProvider } from './types.js';

export {
    AntigravityProvider,
    buildAcpPromptBlocks,
    buildAgyCleanArgs,
    buildAgySettingsForTurn,
    buildCombinedPrompt,
    type AcpPromptBlock,
} from './antigravity.js';
export {
    buildClaudeSessionArgs,
    buildClaudeStreamJsonUserMessage,
    buildClaudeToolArgs,
    ClaudeCodeProvider,
    encodeClaudeProjectDirName,
    resolveClaudeSessionPaths,
} from './claude.js';
export { buildCodexDeleteArgs, buildCodexWebSearchArgs, CodexProvider } from './codex.js';
export { MockProvider, type MockProviderOptions, type MockResponder, type RecordedProviderCall } from './mock.js';
export { ProviderManager, type ProviderHealthState, type SendWithFallbackOptions } from './manager.js';
export {
    classifyProviderError,
    isEphemeralPurpose,
    ProviderError,
    type AgentProvider,
    type CreateSessionInput,
    type ModelInfo,
    type ProviderAvailability,
    type ProviderCapabilities,
    type ProviderErrorCode,
    type ProviderId,
    type ProviderImageInput,
    type ProviderMediaInput,
    type ProviderSessionHandle,
    type ReasoningEffort,
    type RequestPurpose,
    type ResumeSessionInput,
    type SendMessageRequest,
    type SendMessageResult,
    type StreamCallbacks,
    type UsageStats,
} from './types.js';

export function createProviders(config: AppConfig, logger: AppLogger): AgentProvider[] {
    const providers: AgentProvider[] = [];
    if (config.providers.antigravity.enabled) {
        providers.push(new AntigravityProvider(config, logger.child({ provider: 'antigravity' })));
    }
    if (config.providers.claude.enabled) {
        providers.push(new ClaudeCodeProvider(config, logger.child({ provider: 'claude' })));
    }
    if (config.providers.codex.enabled) {
        providers.push(new CodexProvider(config, logger.child({ provider: 'codex' })));
    }
    if (config.providers.primary === 'mock' || providers.length === 0) {
        providers.push(new MockProvider({ id: 'mock' }));
    }
    return providers;
}
