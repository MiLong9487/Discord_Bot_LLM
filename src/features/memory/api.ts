export { extractMemoryCandidates, extractTopics, type ExtractionInput } from './extractor.js';
export {
    computeSourceFingerprint,
    hashNormalized,
    MemoryGate,
    normalizeMemoryText,
    type GateDecision,
} from './gate.js';
export { UserProfileStore } from './profiles.js';
export { mapMemoryRow, MemoryStore, type ForgetResult, type IngestResult } from './store.js';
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
