import type { Migration } from './001_initial.js';

/**
 * Migration 005: Persists the active persona content revision hash on each session so
 * `/persona reload`, `/persona set`, and restarts after on-disk persona edits reliably
 * detect stale provider sessions and refresh them with Handoff while preserving memories.
 */
export const MIGRATION_005_SESSION_PERSONA_REVISION: Migration = {
    version: 5,
    name: '005_session_persona_revision',
    sql: `
ALTER TABLE sessions ADD COLUMN persona_revision TEXT NOT NULL DEFAULT '';
`,
};
