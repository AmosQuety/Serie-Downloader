import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { initDatabase } from "./database";

const columns = (db: Database.Database, table: string) =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

describe("initDatabase", () => {
  it("creates every table on a fresh database", () => {
    const db = new Database(":memory:");
    initDatabase(db);

    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    expect(tables).toEqual(expect.arrayContaining(["download_history", "series", "episodes", "playback_history"]));
    expect(columns(db, "download_history")).toEqual(expect.arrayContaining(["episode_title", "error"]));
  });

  it("adds every missing column even when some already exist", () => {
    const db = new Database(":memory:");
    // An older database that already has backdrop but none of the later columns.
    db.exec(`
      CREATE TABLE download_history (id INTEGER PRIMARY KEY, url TEXT UNIQUE, save_path TEXT, status TEXT, progress INTEGER, title TEXT, season INTEGER, episode INTEGER, backdrop TEXT, created_at DATETIME);
      CREATE TABLE series (id TEXT PRIMARY KEY, title TEXT, description TEXT, thumbnail TEXT, rating TEXT, source_id TEXT, created_at DATETIME);
    `);

    initDatabase(db);

    expect(columns(db, "download_history")).toEqual(
      expect.arrayContaining(["backdrop", "genres", "thumbnail", "description", "rating", "source_id", "episode_title", "error"])
    );
    expect(columns(db, "series")).toEqual(expect.arrayContaining(["backdrop", "genres"]));
  });

  it("is safe to run on every startup", () => {
    const db = new Database(":memory:");
    initDatabase(db);
    expect(() => initDatabase(db)).not.toThrow();
  });
});
