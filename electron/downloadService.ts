import path from "path";
import type { BrowserWindow } from "electron";
import type BetterSqlite3 from "better-sqlite3";
import type DownloadManager from "./DownloadManager";
import { DownloadStoppedError } from "./DownloadManager";
import { getOrganizedPath, PathMetadata } from "./pathUtils";
import { logInfo, logError } from "./logger";

export interface DownloadMetadata extends PathMetadata {
  thumbnail?: string;
  description?: string;
  rating?: string;
}

export interface StartResult {
  success: boolean;
  paused?: boolean;
  message?: string;
  error?: string;
  savePath?: string;
}

export interface QueueRow {
  url: string;
  save_path: string | null;
  status: string;
  progress: number | null;
  title: string | null;
  season: number | null;
  episode: number | null;
  episode_title: string | null;
  error: string | null;
}

const VIDEO_EXTENSIONS = new Set([".mp4", ".mkv", ".webm", ".avi", ".mov", ".m4v", ".ogv", ".mpeg", ".mpg", ".wmv", ".flv"]);

/** Use the file's own extension when the URL shows one, so an .mkv isn't saved as .mp4. */
export function extensionFromUrl(url: string): string {
  try {
    const ext = path.extname(decodeURIComponent(new URL(url).pathname)).toLowerCase();
    return VIDEO_EXTENSIONS.has(ext) ? ext : ".mp4";
  } catch {
    return ".mp4";
  }
}

interface Deps {
  db: BetterSqlite3.Database;
  downloadManager: DownloadManager;
  getWindow: () => BrowserWindow | null;
}

/**
 * Owns the life of a download: the database row, the progress events sent to
 * the window and the final status. Both the IPC handlers and the startup
 * resume go through here, so a download behaves the same whichever started it.
 *
 * The database is the source of truth for the queue. Before this, the queue
 * lived only in the window's memory, so after a restart the Queue page was
 * empty while old rows were re-downloaded in the background.
 */
export function createDownloadService({ db, downloadManager, getWindow }: Deps) {
  const send = (channel: string, payload: unknown) => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  };

  const upsertStart = db.prepare(`
    INSERT INTO download_history (url, save_path, status, progress, title, season, episode, episode_title, thumbnail, description, rating, source_id, error)
    VALUES (@url, @save_path, 'downloading', @progress, @title, @season, @episode, @episode_title, @thumbnail, @description, @rating, @source_id, NULL)
    ON CONFLICT(url) DO UPDATE SET
      save_path = excluded.save_path,
      status = 'downloading',
      error = NULL,
      title = COALESCE(excluded.title, download_history.title),
      season = COALESCE(excluded.season, download_history.season),
      episode = COALESCE(excluded.episode, download_history.episode),
      episode_title = COALESCE(excluded.episode_title, download_history.episode_title),
      thumbnail = COALESCE(excluded.thumbnail, download_history.thumbnail),
      description = COALESCE(excluded.description, download_history.description),
      rating = COALESCE(excluded.rating, download_history.rating),
      source_id = COALESCE(excluded.source_id, download_history.source_id)
  `);
  const setProgress = db.prepare("UPDATE download_history SET progress = ? WHERE url = ?");
  const setStatus = db.prepare("UPDATE download_history SET status = ?, progress = COALESCE(?, progress), error = ? WHERE url = ?");
  const setEpisode = db.prepare("UPDATE episodes SET status = ?, progress = COALESCE(?, progress), save_path = COALESCE(?, save_path) WHERE download_url = ?");
  const findRow = db.prepare("SELECT save_path, status FROM download_history WHERE url = ?");

  /**
   * Where a URL should be saved. A URL that was already started keeps its
   * earlier file path, so a resume continues the same ".part" file.
   */
  function resolveSavePath(url: string, basePath: string, metadata?: PathMetadata): string {
    const row = findRow.get(url) as { save_path: string | null; status: string } | undefined;
    if (row?.save_path && row.status !== "completed" && path.extname(row.save_path)) {
      return row.save_path;
    }
    return metadata ? getOrganizedPath(basePath, metadata, extensionFromUrl(url)) : basePath;
  }

  async function run(url: string, savePath: string, metadata?: DownloadMetadata, sourceId?: string): Promise<StartResult> {
    if (downloadManager.isBusy(url)) {
      return { success: false, error: "This file is already downloading.", savePath };
    }

    upsertStart.run({
      url,
      save_path: savePath,
      progress: 0,
      title: metadata?.seriesTitle || metadata?.title || null,
      season: metadata?.season ?? null,
      episode: metadata?.episode ?? null,
      episode_title: metadata?.episodeTitle ?? null,
      thumbnail: metadata?.thumbnail ?? null,
      description: metadata?.description ?? null,
      rating: metadata?.rating ?? null,
      source_id: sourceId ?? null,
    });
    setEpisode.run("downloading", null, savePath, url);

    logInfo(`Starting download: ${url} -> ${savePath}`);

    try {
      await downloadManager.downloadFile(url, savePath, (progress) => {
        setProgress.run(progress, url);
        send("download-progress", { url, progress, savePath });
      });

      setStatus.run("completed", 100, null, url);
      setEpisode.run("completed", 100, savePath, url);
      send("download-complete", { url, savePath, success: true, metadata });
      logInfo(`Download completed: ${savePath}`);
      return { success: true, message: "Download completed successfully", savePath };
    } catch (error) {
      if (error instanceof DownloadStoppedError) {
        if (error.reason === "paused") {
          setStatus.run("paused", null, null, url);
          setEpisode.run("paused", null, null, url);
          send("download-paused", { url, savePath });
        }
        // A cancel removes the rows itself; nothing to record.
        return { success: false, paused: error.reason === "paused", error: error.message, savePath };
      }

      const message = error instanceof Error ? error.message : "Unknown error";
      logError(`Download failed: ${url}`, error);
      setStatus.run("error", null, message, url);
      setEpisode.run("error", null, null, url);
      send("download-error", { url, savePath, error: message });
      return { success: false, error: message, savePath };
    }
  }

  return {
    resolveSavePath,

    start(url: string, basePath: string, metadata?: DownloadMetadata, sourceId?: string): Promise<StartResult> {
      return run(url, resolveSavePath(url, basePath, metadata), metadata, sourceId);
    },

    async pause(url: string): Promise<boolean> {
      const stopped = await downloadManager.stopDownload(url);
      if (stopped) {
        setStatus.run("paused", null, null, url);
        setEpisode.run("paused", null, null, url);
      }
      return stopped;
    },

    async cancel(url: string): Promise<void> {
      const row = findRow.get(url) as { save_path: string | null } | undefined;
      await downloadManager.cancelDownload(url, row?.save_path ?? undefined);
      db.prepare("DELETE FROM download_history WHERE url = ?").run(url);
      db.prepare("DELETE FROM episodes WHERE download_url = ?").run(url);
    },

    /** Everything not finished yet, newest first, for the Queue page. */
    listQueue(): QueueRow[] {
      const rows = db
        .prepare(
          `SELECT url, save_path, status, progress, title, season, episode, episode_title, error
           FROM download_history WHERE status != 'completed' ORDER BY created_at DESC, id DESC`
        )
        .all() as QueueRow[];
      // Rows saved by older versions sometimes hold only the folder, not a
      // file; there is nothing to resume for those, so they stay in the Library only.
      return rows.filter((row) => row.save_path && path.extname(row.save_path));
    },

    /**
     * On startup, continue downloads that were running when the app closed.
     * Paused and failed downloads stay as they are until the user resumes them.
     */
    resumeInterrupted(): number {
      const rows = db
        .prepare(
          "SELECT url, save_path, title, season, episode, episode_title, source_id FROM download_history WHERE status IN ('downloading', 'pending') AND save_path IS NOT NULL"
        )
        .all() as (QueueRow & { source_id: string | null })[];

      let resumed = 0;
      for (const row of rows) {
        // Old rows saved only the folder; there's no file to continue.
        if (!row.save_path || !path.extname(row.save_path)) continue;
        resumed++;
        void run(
          row.url,
          row.save_path,
          {
            seriesTitle: row.title ?? "Unknown",
            season: row.season ?? undefined,
            episode: row.episode ?? undefined,
            episodeTitle: row.episode_title ?? undefined,
          },
          row.source_id ?? undefined
        );
      }
      logInfo(`Auto-resume: continuing ${resumed} interrupted download(s).`);
      return resumed;
    },
  };
}

export type DownloadService = ReturnType<typeof createDownloadService>;
