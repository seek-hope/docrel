import type Database from 'better-sqlite3';

export const SCHEMA_VERSION = 8;

export function runMigrations(db: Database.Database): void {
  const currentVersion = db.pragma('user_version', { simple: true }) as number;

  if (currentVersion >= SCHEMA_VERSION) return;

  // Wrap all schema changes in a single transaction so migration is atomic.
  // The ALTER TABLE from V1 is included inside the transaction to prevent
  // the database from being left in a partially-migrated state if the
  // transaction fails.
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS symbols (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL,
        kind          TEXT NOT NULL CHECK(kind IN ('function','class','module','api_endpoint','type','interface','variable','unknown')),
        project       TEXT NOT NULL DEFAULT '',
        location      TEXT NOT NULL DEFAULT '',
        signature     TEXT NOT NULL DEFAULT '',
        raw_signature TEXT NOT NULL DEFAULT '',
        body_hash     TEXT NOT NULL DEFAULT '',
        metadata      TEXT NOT NULL DEFAULT '{}',
        created_at    TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS doc_sections (
        id           TEXT PRIMARY KEY,
        file         TEXT NOT NULL,
        anchor       TEXT NOT NULL DEFAULT '',
        content_hash TEXT NOT NULL DEFAULT '',
        doc_type     TEXT NOT NULL CHECK(doc_type IN ('inline','standalone','generated','architecture')),
        status       TEXT NOT NULL DEFAULT 'in_sync' CHECK(status IN ('in_sync','stale','draft')),
        created_at   TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS mappings (
        symbol_id  TEXT NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
        doc_id     TEXT NOT NULL REFERENCES doc_sections(id) ON DELETE CASCADE,
        rel_type   TEXT NOT NULL CHECK(rel_type IN ('describes','references','generates','contracts')),
        review_status TEXT NOT NULL DEFAULT 'auto' CHECK(review_status IN ('auto','confirmed','rejected')),
        -- Evidence strength of an auto-generated link (0.4 bodytext .. 1.0
        -- heading-exact), refreshed on every auto-link evaluation. 1.0 for
        -- manual/legacy rows. Staleness cascades only through confirmed
        -- mappings or confidence >= 0.7 — see markDocsStaleForSymbol.
        confidence REAL NOT NULL DEFAULT 1.0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (symbol_id, doc_id, rel_type)
      );

      CREATE INDEX IF NOT EXISTS idx_mappings_symbol ON mappings(symbol_id);
      CREATE INDEX IF NOT EXISTS idx_mappings_doc ON mappings(doc_id);

      CREATE TABLE IF NOT EXISTS changelog (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp     TEXT NOT NULL DEFAULT (datetime('now')),
        symbol_id     TEXT NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
        change_type   TEXT NOT NULL CHECK(change_type IN ('signature_changed','implementation_changed','moved','renamed','deleted','created')),
        old_sig       TEXT NOT NULL DEFAULT '',
        new_sig       TEXT NOT NULL DEFAULT '',
        affected_docs TEXT NOT NULL DEFAULT '[]',
        sync_status   TEXT NOT NULL DEFAULT 'pending' CHECK(sync_status IN ('pending','applied','failed'))
      );

      CREATE INDEX IF NOT EXISTS idx_changelog_symbol ON changelog(symbol_id);
      CREATE INDEX IF NOT EXISTS idx_changelog_status ON changelog(sync_status);

      CREATE TABLE IF NOT EXISTS metadata (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      -- Audit trail for human review decisions. Deliberately has NO foreign
      -- keys: history rows must survive deletion of the mapping, symbol, or
      -- doc section they refer to.
      CREATE TABLE IF NOT EXISTS review_history (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol_id  TEXT NOT NULL,
        doc_id     TEXT NOT NULL,
        rel_type   TEXT NOT NULL,
        action     TEXT NOT NULL CHECK(action IN ('confirmed','rejected')),
        actor      TEXT NOT NULL DEFAULT 'cli',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_review_history_symbol ON review_history(symbol_id);
      CREATE INDEX IF NOT EXISTS idx_review_history_created ON review_history(created_at);

      CREATE TABLE IF NOT EXISTS symbol_aliases (
        old_id      TEXT PRIMARY KEY,
        symbol_id   TEXT NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
        created_at  TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_symbol_aliases_symbol ON symbol_aliases(symbol_id);
      CREATE TABLE IF NOT EXISTS doc_aliases (
        old_id      TEXT PRIMARY KEY,
        doc_id      TEXT NOT NULL,
        created_at  TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    // Add raw_signature column for existing V0/V1 databases.
    // Must run AFTER CREATE TABLE IF NOT EXISTS so the table exists.
    if (currentVersion < SCHEMA_VERSION) {
      try {
        db.exec('ALTER TABLE symbols ADD COLUMN raw_signature TEXT NOT NULL DEFAULT \'\'');
      } catch (err: any) {
        // Check if column already exists via PRAGMA (locale-independent).
        // Avoids relying on English error messages which may be localized.
        const cols = db.prepare('PRAGMA table_info(symbols)').all() as Array<{ name: string }>;
        if (!cols.some(c => c.name === 'raw_signature')) throw err;
      }
    }

    // V6: add mappings.confidence for existing V1-V5 databases. DEFAULT 1.0
    // grandfathered: pre-existing links keep the historical cascade behavior
    // until the next auto-link refresh records their true score.
    if (currentVersion < 6) {
      try {
        db.exec('ALTER TABLE mappings ADD COLUMN confidence REAL NOT NULL DEFAULT 1.0');
      } catch (err: any) {
        const cols = db.prepare('PRAGMA table_info(mappings)').all() as Array<{ name: string }>;
        if (!cols.some(c => c.name === 'confidence')) throw err;
      }
    }

    if (currentVersion < 7) {
      try {
        db.exec("ALTER TABLE symbols ADD COLUMN body_hash TEXT NOT NULL DEFAULT ''");
      } catch (err: any) {
        const cols = db.prepare('PRAGMA table_info(symbols)').all() as Array<{ name: string }>;
        if (!cols.some(c => c.name === 'body_hash')) throw err;
      }
    }

    if (currentVersion < 7) {
      const logSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'changelog'").get() as { sql: string } | undefined;
      if (logSchema?.sql && !logSchema.sql.includes("'implementation_changed'")) {
        db.exec(`
          ALTER TABLE changelog RENAME TO changelog_v6;
          CREATE TABLE changelog (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp TEXT NOT NULL DEFAULT (datetime('now')),
            symbol_id TEXT NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
            change_type TEXT NOT NULL CHECK(change_type IN ('signature_changed','implementation_changed','moved','renamed','deleted','created')),
            old_sig TEXT NOT NULL DEFAULT '', new_sig TEXT NOT NULL DEFAULT '',
            affected_docs TEXT NOT NULL DEFAULT '[]',
            sync_status TEXT NOT NULL DEFAULT 'pending' CHECK(sync_status IN ('pending','applied','failed'))
          );
          INSERT INTO changelog SELECT * FROM changelog_v6;
          DROP TABLE changelog_v6;
          CREATE INDEX idx_changelog_symbol ON changelog(symbol_id);
          CREATE INDEX idx_changelog_status ON changelog(sync_status);
        `);
      }
    }

    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  })();
}
