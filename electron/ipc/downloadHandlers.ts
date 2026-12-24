import { ipcMain } from "electron";
import { logError } from "../logger";
import type { DownloadMetadata } from "../downloadService";
import type { IpcContext } from "./context";

/** The Settings page stores the speed limit in KB/s; DownloadManager works in bytes/s. */
export function kbpsToBytesPerSecond(kbps: unknown): number {
  const n = Number(kbps);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1024) : 0;
}

export function registerDownloadHandlers({ downloadService, downloadManager }: IpcContext) {
  ipcMain.handle(
    "start-download",
    async (_event, { url, savePath, metadata, sourceId }: { url: string; savePath: string; metadata?: DownloadMetadata; sourceId?: string }) => {
      try {
        if (!url || typeof url !== "string") throw new Error("Invalid URL provided");
        if (!/^https?:\/\//i.test(url)) throw new Error("Only http and https links can be downloaded");
        if (!savePath) throw new Error("Choose a download folder in Settings first");
        return await downloadService.start(url, savePath, metadata, sourceId);
      } catch (error) {
        logError("Download error", error);
        return { success: false, error: error instanceof Error ? error.message : "Unknown error" };
      }
    }
  );

  ipcMain.handle("pause-download", async (_event, { url }: { url: string }) => {
    try {
      const stopped = await downloadService.pause(url);
      return stopped ? { success: true } : { success: false, error: "Download not found or already stopped" };
    } catch (error) {
      logError("Pause download error", error);
      return { success: false, error: error instanceof Error ? error.message : "Unknown error" };
    }
  });

  ipcMain.handle("cancel-download", async (_event, { url }: { url: string }) => {
    try {
      await downloadService.cancel(url);
      return { success: true };
    } catch (error) {
      logError("Cancel download error", error);
      return { success: false, error: error instanceof Error ? error.message : "Unknown error" };
    }
  });

  ipcMain.handle("get-download-queue", () => {
    try {
      return downloadService.listQueue();
    } catch (error) {
      logError("Get download queue error", error);
      return [];
    }
  });

  ipcMain.handle("set-max-speed", (_event, kbps: number) => {
    downloadManager.setMaxSpeed(kbpsToBytesPerSecond(kbps));
  });
}
