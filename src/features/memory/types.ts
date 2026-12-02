import type { ScopeType } from '../../shared/security/scope.js';

export type MemoryTier = 'episodic' | 'semantic' | 'self';

export type MemoryCategory =
  | 'fact'
  | 'preference'
  | 'event'
  | 'relationship'
  | 'inside_joke'
  | 'group_lore'
  | 'commitment'
  | 'summary'
  | 'self_experience'
  | 'explicit';

export type EpistemicStatus =
  | 'confirmed'
  | 'explicit'
  | 'hearsay'
  | 'speculation'
  | 'joke'
  | 'outdated';

export type MemoryStatus = 'active' | 'superseded' | 'forgotten' | 'expired';

export interface MemoryRecord {
  id: string;
  tier: MemoryTier;
  category: MemoryCategory;
  content: string;
  normalizedHash: string;
  scopeKey: string;
  scopeType: ScopeType;
  guildId: string | null;
  channelId: string | null;
  ownerUserId: string | null;
  relatedUserIds: string[];
  topics: string[];
  sourceMessageIds: string[];
  sourceFingerprint: string | null;
  epistemicStatus: EpistemicStatus;
  status: MemoryStatus;
  supersededBy: string | null;
  factKey: string | null;
  importance: number;
  confidence: number;
  recallCount: number;
  lastRecalledAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryCandidate {
  tier: MemoryTier;
  category: MemoryCategory;
  content: string;
  targetScopeKey: string;
  targetScopeType: ScopeType;
  guildId?: string;
  channelId?: string;
  ownerUserId?: string;
  relatedUserIds: string[];
  topics: string[];
  sourceMessageIds: string[];
  /** Optional ISO-8601 timestamp of the latest source message for out-of-order ingestion guards. */
  sourceTimestamp?: string;
  epistemicStatus: EpistemicStatus;
  factKey?: string;
  profileSlot?: {
    userId: string;
    displayName: string;
    slotKey: string;
    value: string;
  };
  importance: number;
  confidence: number;
  expiresAt?: string;
}

export interface RetrievedMemory {
  memory: MemoryRecord;
  score: number;
  breakdown: {
    keyword: number;
    lexicalOverlap: number;
    person: number;
    topic: number;
    recency: number;
    importance: number;
    confidence: number;
  };
}

export interface UserProfileRecord {
  id: string;
  profileScope: string;
  guildId: string | null;
  userId: string;
  displayName: string;
  aliases: string[];
  preferences: Record<string, string>;
  interactionHabits: string;
  summary: string;
  memoryDisabled: boolean;
  messageCount: number;
  lastSeenAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface UserProfileFact {
  id: string;
  profileId: string;
  slotKey: string;
  value: string;
  sourceMemoryId: string | null;
  confidence: number;
  status: 'active' | 'superseded' | 'forgotten';
  updatedAt: string;
}

export interface MemoryEventRecord {
  id: string;
  scopeKey: string;
  guildId: string | null;
  eventType: 'episode' | 'commitment' | 'state_change' | 'milestone';
  title: string;
  summary: string;
  participants: string[];
  sourceMemoryIds: string[];
  sourceMessageIds: string[];
  status: 'active' | 'resolved' | 'forgotten';
  occurredAt: string;
  updatedAt: string;
}
