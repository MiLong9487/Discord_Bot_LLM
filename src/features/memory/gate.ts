import crypto from 'node:crypto';
import { detectSensitiveContent } from '../../shared/security/index.js';
import { assertScopeWritable, type ConversationScope } from '../../shared/security/scope.js';
import type { UserProfileStore } from './profiles.js';
import type { MemoryCandidate } from './types.js';

export interface GateDecision {
  accepted: boolean;
  reason?: string;
  normalizedContent?: string;
  normalizedHash?: string;
  sourceFingerprint?: string;
}

export function normalizeMemoryText(text: string): string {
  return text
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[。！!？?]+$/g, '');
}

export function hashNormalized(text: string): string {
  return crypto.createHash('sha256').update(normalizeMemoryText(text).toLowerCase()).digest('hex');
}

export function computeSourceFingerprint(scopeKey: string, sourceMessageIds: string[], content: string): string {
  const sortedIds = [...sourceMessageIds].sort().join(',');
  return crypto
    .createHash('sha256')
    .update(`${scopeKey}|${sortedIds}|${normalizeMemoryText(content).toLowerCase()}`)
    .digest('hex');
}

/**
 * MemoryGate enforces ALL safety, privacy, epistemic quality, and scope write rules
 * BEFORE any candidate is allowed into long-term SQLite storage.
 */
export class MemoryGate {
  constructor(private readonly profiles: UserProfileStore) {}

  public evaluate(originScope: ConversationScope, candidate: MemoryCandidate): GateDecision {
    const content = normalizeMemoryText(candidate.content);
    if (content.length < 3 || content.length > 1000) {
      return { accepted: false, reason: 'invalid_length' };
    }

    // 1. Code-enforced scope write isolation (DM cannot leak to Guild; Guild A cannot write to Guild B)
    try {
      assertScopeWritable(originScope, candidate.targetScopeKey);
    } catch {
      return { accepted: false, reason: 'scope_violation' };
    }

    // 2. Hard secret / credential filter
    const secretScan = detectSensitiveContent(content);
    if (secretScan.hasSecret) {
      return { accepted: false, reason: `sensitive_content:${secretScan.reason}` };
    }

    // 3. Respect user memory_disabled opt-out
    if (candidate.ownerUserId && this.profiles.isMemoryDisabled(originScope, candidate.ownerUserId)) {
      return { accepted: false, reason: 'user_memory_disabled' };
    }
    if (
      candidate.profileSlot?.userId &&
      this.profiles.isMemoryDisabled(originScope, candidate.profileSlot.userId)
    ) {
      return { accepted: false, reason: 'user_memory_disabled' };
    }

    // 4. Epistemic quality filter: jokes, unverified semantic hearsay, and low-confidence speculation
    //    never enter confirmed semantic facts
    if (
      candidate.epistemicStatus === 'joke' &&
      candidate.category !== 'inside_joke' &&
      candidate.category !== 'explicit'
    ) {
      return { accepted: false, reason: 'epistemic_joke_rejected' };
    }
    if (candidate.epistemicStatus === 'hearsay' && candidate.tier === 'semantic') {
      return { accepted: false, reason: 'epistemic_hearsay_cannot_be_semantic' };
    }
    if (
      candidate.epistemicStatus === 'speculation' &&
      candidate.tier === 'semantic' &&
      candidate.confidence < 0.55
    ) {
      return { accepted: false, reason: 'epistemic_low_confidence_speculation' };
    }

    // 5. Reject minimum importance/confidence floor
    if (candidate.importance < 0.25 || candidate.confidence < 0.35) {
      return { accepted: false, reason: 'below_quality_threshold' };
    }

    return {
      accepted: true,
      normalizedContent: content,
      normalizedHash: hashNormalized(content),
      sourceFingerprint: computeSourceFingerprint(
        candidate.targetScopeKey,
        candidate.sourceMessageIds,
        content,
      ),
    };
  }
}
