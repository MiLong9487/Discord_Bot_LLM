import { loadConfig } from '../config/index.js';
import { BotDatabase } from './database.js';

const config = loadConfig();
const db = new BotDatabase(config.paths.sqlitePath);
const applied = db.migrate();
console.log(
    JSON.stringify({
        sqlitePath: config.paths.sqlitePath,
        appliedMigrations: applied,
        currentVersion: db.getAppliedMigrationVersions().at(-1) ?? 0,
        fts5Ready: db.checkFts5(),
    }),
);
db.close();
