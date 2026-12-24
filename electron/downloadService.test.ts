import { describe, it, expect, vi, beforeEach } from "vitest";
import Database from "better-sqlite3";
import os from "os";
import path from "path";

vi.mock("./logger", () => ({ logInfo: vi.fn(), logError: vi.fn() }));

import { initDatabase } from "./database";
import { createDownloadService, extensionFromUrl } from "./downloadService";
import { DownloadStoppedError } from "./DownloadManager";
import type DownloadManager from "./DownloadManager";

type Row = { status: string; save_path: string; progress: number; error: string | null; title: string | null };

function fakeManager() {
  let pending: { resolve: () => void; reject: (e: unknown) => void; onProgress?: (p: number) => void } | null = null;
  const busy = new Set<string>();
  const manager = {
    isBusy: vi.fn((url: string) => busy.has(url)),
    downloadFile: vi.fn((url: string, _savePath: string, onProgress?: (p: number) => void) => {
      busy.add(url);
      return new Promise<void>((resolve, reject) => {
        pending = {
          resolve: () => { busy.delete(url); resolve(); },
          reject: (e) => { busy.delete(url); reject(e); },
          onProgress,
        };
      });
    }),
    stopDownload: vi.fn(async () => true),
    cancelDownload: vi.fn(async () => true),
  };
  return { manager, current: () => pending! };
}

describe("downloadService", () => {
  let db: Database.Database;
  let fake: ReturnType<typeof fakeManager>;
  let sent: { channel: string; payload: unknown }[];
  let service: ReturnType<typeof createDownloadService>;
  const base = path.join(os.tmpdir(), "sd-service-test");

  beforeEach(() => {
    db = new Database(":memory:");
    initDatabase(db);
    fake = fakeManager();
    sent = [];
    const win = { isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => sent.push({ channel, payload }) } };
    service = createDownloadService({
      db,
      downloadManager: fake.manager as unknown as DownloadManager,
      getWindow: () => win as never,
    });
  });

  const row = (url: string) => db.prepare("SELECT * FROM download_history WHERE url = ?").get(url) as Row;
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("records the download as soon as it starts, with the organized file path", async () => {
    const url = "https://archive.org/download/show/ep1.mkv";
    const done = service.start(url, base, { seriesTitle: "Show", season: 1, episode: 1, episodeTitle: "Pilot" }, "archive-org");

    const started = row(url);
    expect(started.status).toBe("downloading");
    expect(started.save_path).toBe(path.join(base, "Show", "Season 01", "Show S01E01 - Pilot.mkv"));

    fake.current().onProgress?.(40);
    expect(row(url).progress).toBe(40);

    fake.current().resolve();
    await expect(done).resolves.toMatchObject({ success: true });
    expect(row(url).status).toBe("completed");
    expect(sent.map((s) => s.channel)).toEqual(["download-progress", "download-complete"]);
  });

  it("marks a pause as paused, not as an error", async () => {
    const url = "https://example.com/a.mp4";
    const done = service.start(url, base, { seriesTitle: "A" });
    fake.current().reject(new DownloadStoppedError("paused"));

    await expect(done).resolves.toMatchObject({ success: false, paused: true });
    expect(row(url).status).toBe("paused");
    expect(sent.map((s) => s.channel)).toEqual(["download-paused"]);
  });

  it("stores the error message when a download fails", async () => {
    const url = "https://example.com/b.mp4";
    const done = service.start(url, base, { seriesTitle: "B" });
    fake.current().reject(new Error("404 Not Found"));

    await done;
    expect(row(url)).toMatchObject({ status: "error", error: "404 Not Found" });
    expect(sent[0]).toMatchObject({ channel: "download-error", payload: { error: "404 Not Found" } });
  });

  it("reuses the earlier file path when the same URL is started again", async () => {
    const url = "https://example.com/c.mp4";
    const first = service.start(url, base, { seriesTitle: "C", season: 2, episode: 3 });
    const firstPath = row(url).save_path;
    fake.current().reject(new DownloadStoppedError("paused"));
    await first;

    // e.g. resumed from a restored queue item whose savePath is the file itself
    const second = service.start(url, "/somewhere/else", { seriesTitle: "Renamed" });
    expect(fake.manager.downloadFile.mock.calls[1][1]).toBe(firstPath);
    fake.current().resolve();
    await second;
  });

  it("refuses to start a URL that is already downloading", async () => {
    const url = "https://example.com/d.mp4";
    void service.start(url, base, { seriesTitle: "D" });

    await expect(service.start(url, base, { seriesTitle: "D" })).resolves.toMatchObject({ success: false });
    expect(fake.manager.downloadFile).toHaveBeenCalledTimes(1);
  });

  it("lists unfinished downloads for the queue and skips finished ones", async () => {
    const done = service.start("https://example.com/e.mp4", base, { seriesTitle: "E" });
    fake.current().resolve();
    await done;
    void service.start("https://example.com/f.mp4", base, { seriesTitle: "F", episodeTitle: "Two" });

    const queue = service.listQueue();
    expect(queue.map((q) => q.url)).toEqual(["https://example.com/f.mp4"]);
    expect(queue[0]).toMatchObject({ status: "downloading", title: "F", episode_title: "Two" });
  });

  it("resumes interrupted downloads on startup but leaves paused ones alone", async () => {
    const insert = db.prepare("INSERT INTO download_history (url, save_path, status, title) VALUES (?, ?, ?, ?)");
    insert.run("https://example.com/running.mp4", path.join(base, "R", "R - Full.mp4"), "downloading", "R");
    insert.run("https://example.com/paused.mp4", path.join(base, "P", "P - Full.mp4"), "paused", "P");
    insert.run("https://example.com/old.mp4", base, "pending", "Old folder-only row");

    expect(service.resumeInterrupted()).toBe(1);
    await flush();
    expect(fake.manager.downloadFile).toHaveBeenCalledTimes(1);
    expect(fake.manager.downloadFile.mock.calls[0][0]).toBe("https://example.com/running.mp4");
  });

  it("cancel removes the rows and the partial file", async () => {
    const url = "https://example.com/g.mp4";
    void service.start(url, base, { seriesTitle: "G" });
    const savePath = row(url).save_path;

    await service.cancel(url);

    expect(fake.manager.cancelDownload).toHaveBeenCalledWith(url, savePath);
    expect(row(url)).toBeUndefined();
  });
});

describe("extensionFromUrl", () => {
  it.each([
    ["https://archive.org/download/x/film.mkv", ".mkv"],
    ["https://archive.org/download/x/My%20Film.WEBM", ".webm"],
    ["https://example.com/watch?v=1", ".mp4"],
    ["not a url", ".mp4"],
  ])("%s -> %s", (url, ext) => {
    expect(extensionFromUrl(url)).toBe(ext);
  });
});
