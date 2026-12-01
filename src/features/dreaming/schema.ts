import { z } from 'zod';

export const DreamingMemoryAddSchema = z.object({
  tier: z.enum(['episodic', 'semantic', 'self']),
  category: z.enum([
    'fact',
    'preference',
    'event',
    'relationship',
    'inside_joke',
    'group_lore',
    'commitment',
    'summary',
    'self_experience',
    'explicit',
  ]),
  content: z.string().min(3).max(600),
  ownerUserId: z.string().nullish().transform((v) => v ?? undefined),
  relatedUserIds: z.array(z.string()).default([]),
  topics: z.array(z.string()).default([]),
  sourceMessageIds: z.array(z.string()).default([]),
  factKey: z.string().max(120).nullish().transform((v) => v ?? undefined),
  epistemicStatus: z
    .enum(['confirmed', 'explicit', 'hearsay', 'speculation', 'joke'])
    .default('confirmed'),
  importance: z.number().min(0).max(1).default(0.65),
  confidence: z.number().min(0).max(1).default(0.75),
  channelBound: z.boolean().optional(),
});

export const DreamingProfileUpdateSchema = z.object({
  userId: z.string().min(1),
  displayName: z.string().min(1),
  slotKey: z.string().min(1).max(64),
  value: z.string().min(1).max(200),
  interactionHabits: z.string().max(300).nullish().transform((v) => v ?? undefined),
});

export const DreamingEpisodeSummarySchema = z.object({
  title: z.string().min(2).max(100),
  summary: z.string().min(6).max(500),
  participants: z.array(z.string()).default([]),
  topics: z.array(z.string()).default([]),
  sourceMessageIds: z.array(z.string()).default([]),
});

export const DreamingMergeSchema = z.object({
  keepId: z.string().min(1),
  mergeIds: z.array(z.string().min(1)).min(1),
  mergedContent: z.string().min(4).max(600),
});

export const DreamingProposalSchema = z.object({
  memoriesToAdd: z.array(DreamingMemoryAddSchema).default([]),
  profileUpdates: z.array(DreamingProfileUpdateSchema).default([]),
  episodeSummary: DreamingEpisodeSummarySchema.nullable().optional(),
  merges: z.array(DreamingMergeSchema).default([]),
  invalidateIds: z.array(z.string()).default([]),
});

export type DreamingProposal = z.infer<typeof DreamingProposalSchema>;
