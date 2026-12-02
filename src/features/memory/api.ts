export { extractMemoryCandidates, extractTopics, type ExtractionInput } from './extractor.js';
export {
    buildFactKey,
    buildFactKeyCandidateLookup,
    classifyLocationSubtype,
    classifyPreferenceStance,
    extractAbandonedSubjects,
    HEALTH_CONSTRAINT_AVOID_RE,
    inferExplicitFactSlot,
    inferPreferenceDomain,
    normalizeSubjectSlug,
    parseFactKey,
    resolveSupersededMemoriesForCandidate,
    stripPreferenceQualifiers,
    type FactKeyLookupSpec,
    type InferredFactSlot,
    type LocationSubtype,
    type ParsedFactKey,
    type PreferenceDomain,
    type PreferenceStance,
} from './factSlots.js';
export {
    computeSourceFingerprint,
    hashNormalized,
    MemoryGate,
    normalizeMemoryText,
    type GateDecision,
} from './gate.js';
export { UserProfileStore } from './profiles.js';
export { resolveMemoryTargetScope, type TargetScopeDecision } from './scopeTarget.js';
export {
    mapMemoryRow,
    MemoryStore,
    type DreamingInvalidateResult,
    type DreamingMergeResult,
    type ForgetResult,
    type IngestResult,
} from './store.js';
export {
    resolveQueryTargetUsers,
    type QueryTargetResolution,
    type QueryTargetResolutionInput,
} from './targetResolver.js';
export {
    extractBigramsAndTokens,
    MemoryRetriever,
    RecallLedger,
    type RecallOptions,
} from './retriever.js';
export type {
    EpistemicStatus,
    MemoryCandidate,
    MemoryCategory,
    MemoryEventRecord,
    MemoryRecord,
    MemoryStatus,
    MemoryTier,
    RetrievedMemory,
    UserProfileFact,
    UserProfileRecord,
} from './types.js';
