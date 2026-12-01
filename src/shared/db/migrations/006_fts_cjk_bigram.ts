import { buildCjkBigramIndexText } from '../cjkBigram.js';
import type { Migration } from './001_initial.js';

/**
 * Migration 006: Native SQLite FTS5 CJK Bigram index (`memories_fts_cjk`).
 * Eliminates the 2-character CJK blind spot (where trigram requires >=3 chars and
 * unicode61 lacks CJK word segmentation) and atomically backfills all active memories.
 */
export const MIGRATION_006_FTS_CJK_BIGRAM: Migration = {
    version: 6,
    name: '006_fts_cjk_bigram',
    sql: `
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts_cjk USING fts5(
  memory_id UNINDEXED,
  scope_key UNINDEXED,
  bigrams,
  tokenize = 'unicode61'
);
`,
    run: (sqlite) => {
        sqlite.prepare('DELETE FROM memories_fts_cjk').run();
        const activeRows = sqlite
            .prepare("SELECT id, scope_key, content, topics FROM memories WHERE status = 'active'")
            .all() as Array<{ id: string; scope_key: string; content: string; topics: string }>;

        const insertStmt = sqlite.prepare(
            'INSERT INTO memories_fts_cjk (memory_id, scope_key, bigrams) VALUES (?, ?, ?)',
        );
        for (const row of activeRows) {
            let topicsText = '';
            try {
                const parsed = JSON.parse(row.topics);
                if (Array.isArray(parsed)) topicsText = parsed.map(String).join(' ');
            } catch {
                topicsText = String(row.topics ?? '');
            }
            const bigrams = buildCjkBigramIndexText(`${row.content} ${topicsText}`);
            if (bigrams.length > 0) {
                insertStmt.run(row.id, row.scope_key, bigrams);
            }
        }
    },
};
