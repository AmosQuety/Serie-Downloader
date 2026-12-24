import type BetterSqlite3 from "better-sqlite3";

/**
 * Creates every table the app uses and adds any column that an older
 * database is missing.
 *
 * Migrations run one column at a time on purpose. The previous version ran
 * all ALTER TABLE statements in a single exec() inside one try/catch, so as
 * soon as the first column already existed SQLite threw and every column
 * after it was silently skipped.
 */
export function initDatabase(db: BetterSqlite3.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS download_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT UNIQUE,
      save_path TEXT,
      status TEXT,
      progress INTEGER,
      title TEXT,
      season INTEGER,
      episode INTEGER,
      episode_title TEXT,
      thumbnail TEXT,
      backdrop TEXT,
      genres TEXT,
      description TEXT,
      rating TEXT,
      source_id TEXT,
      error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS series (
      id TEXT PRIMARY KEY,
      title TEXT,
      description TEXT,
      thumbnail TEXT,
      backdrop TEXT,
      genres TEXT,
      rating TEXT,
      source_id TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS episodes (
      id TEXT PRIMARY KEY,
      series_id TEXT,
      title TEXT,
      season INTEGER,
      number INTEGER,
      download_url TEXT,
      status TEXT DEFAULT 'pending',
      progress INTEGER DEFAULT 0,
      save_path TEXT,
      source_id TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(series_id) REFERENCES series(id)
    );

    CREATE TABLE IF NOT EXISTS playback_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT UNIQUE,
      last_position REAL DEFAULT 0,
      duration REAL DEFAULT 0,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  addMissingColumns(db, "download_history", {
    backdrop: "TEXT",
    genres: "TEXT",
    thumbnail: "TEXT",
    description: "TEXT",
    rating: "TEXT",
    source_id: "TEXT",
    episode_title: "TEXT",
    error: "TEXT",
  });

  addMissingColumns(db, "series", {
    backdrop: "TEXT",
    genres: "TEXT",
  });
}

function addMissingColumns(
  db: BetterSqlite3.Database,
  table: string,
  columns: Record<string, string>
): void {
  const existing = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)
  );

  for (const [name, type] of Object.entries(columns)) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  }
}
