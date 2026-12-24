import fs from "fs";
import path from "path";
import axios from "axios";
import { Transform } from "stream";

export type ProgressCallback = (progress: number) => void;

type StopReason = "paused" | "cancelled";

/** Thrown when a download is stopped on purpose (pause or cancel), not when it fails. */
export class DownloadStoppedError extends Error {
  constructor(public readonly reason: StopReason) {
    super(reason === "paused" ? "Paused" : "Download cancelled by user");
    this.name = "DownloadStoppedError";
  }
}

/**
 * Thrown when a link answers with a web page instead of a media file. Some
 * sources hand back a page or an embedded player URL; saving that HTML as
 * an ".mp4" used to look like a finished download.
 */
export class NotAMediaFileError extends Error {
  constructor(contentType: string) {
    super(`This link opens a web page (${contentType}), not a video file, so it can't be downloaded directly.`);
    this.name = "NotAMediaFileError";
  }
}

export interface DownloadManagerOptions {
  concurrency?: number;
  maxRetries?: number;
  retryDelayMs?: number;
}

interface DownloadTask {
  url: string;
  savePath: string;
  onProgress?: ProgressCallback;
  resolve: () => void;
  reject: (err: unknown) => void;
  abortController: AbortController;
  stopReason?: StopReason;
}

/** Downloads are written here first and renamed when complete. */
export function partPathFor(savePath: string): string {
  return `${savePath}.part`;
}

const HTML_TYPES = ["text/html", "application/xhtml+xml"];

class DownloadManager {
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly concurrency: number;

  private queue: DownloadTask[] = [];
  private activeCount = 0;
  private activeTasks: Map<string, DownloadTask> = new Map();
  private inFlight: Map<string, Promise<void>> = new Map();
  private maxSpeed = 0; // 0 = unlimited, in bytes per second

  constructor(options: DownloadManagerOptions = {}) {
    this.concurrency = options.concurrency ?? 3;
    this.maxRetries = options.maxRetries ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 2000;
  }

  /** Set the maximum download speed in bytes per second (0 = unlimited). */
  setMaxSpeed(bytesPerSecond: number) {
    this.maxSpeed = Number.isFinite(bytesPerSecond) && bytesPerSecond > 0 ? bytesPerSecond : 0;
  }

  /** True while the URL is downloading or waiting in the queue. */
  isBusy(url: string): boolean {
    return this.inFlight.has(url);
  }

  /**
   * Queue a download. Calling this again for a URL that is already queued or
   * downloading returns the same promise instead of starting a second copy
   * that would write to the same file.
   */
  downloadFile(url: string, savePath: string, onProgress?: ProgressCallback): Promise<void> {
    const existing = this.inFlight.get(url);
    if (existing) return existing;

    const promise = new Promise<void>((resolve, reject) => {
      const task: DownloadTask = {
        url,
        savePath,
        onProgress,
        resolve,
        reject,
        abortController: new AbortController(),
      };
      this.queue.push(task);
      this.processQueue();
    });

    this.inFlight.set(url, promise);
    const clear = () => {
      if (this.inFlight.get(url) === promise) this.inFlight.delete(url);
    };
    promise.then(clear, clear);
    return promise;
  }

  /**
   * Pause a download. The partial ".part" file is kept, so starting the same
   * URL again continues from where it stopped.
   */
  async stopDownload(url: string): Promise<boolean> {
    return this.stop(url, "paused");
  }

  /** Stop a download and delete its partial file. */
  async cancelDownload(url: string, savePath?: string): Promise<boolean> {
    const pending = this.inFlight.get(url);
    const knownPath =
      this.activeTasks.get(url)?.savePath ?? this.queue.find((t) => t.url === url)?.savePath ?? savePath;
    const stopped = this.stop(url, "cancelled");

    if (pending) {
      await pending.catch(() => {});
    }
    if (knownPath) {
      await fs.promises.rm(partPathFor(knownPath), { force: true });
    }
    return stopped;
  }

  private stop(url: string, reason: StopReason): boolean {
    const activeTask = this.activeTasks.get(url);
    if (activeTask) {
      activeTask.stopReason = reason;
      activeTask.abortController.abort();
      return true;
    }

    const queueIndex = this.queue.findIndex((t) => t.url === url);
    if (queueIndex !== -1) {
      const [task] = this.queue.splice(queueIndex, 1);
      task.reject(new DownloadStoppedError(reason));
      return true;
    }

    return false;
  }

  private async processQueue() {
    if (this.activeCount >= this.concurrency || this.queue.length === 0) {
      return;
    }

    const task = this.queue.shift()!;
    this.activeCount++;
    this.activeTasks.set(task.url, task);

    try {
      await this.downloadWithRetry(task);
      task.resolve();
    } catch (error) {
      task.reject(error);
    } finally {
      this.activeCount--;
      this.activeTasks.delete(task.url);
      this.processQueue();
    }
  }

  private async downloadWithRetry(task: DownloadTask): Promise<void> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      if (task.abortController.signal.aborted) {
        throw new DownloadStoppedError(task.stopReason ?? "paused");
      }

      try {
        await this.executeDownload(task);
        return;
      } catch (error) {
        lastError = error;
        // Stopping on purpose and "this is a web page" won't get better by retrying.
        if (error instanceof DownloadStoppedError || error instanceof NotAMediaFileError) {
          throw error;
        }

        if (attempt < this.maxRetries) {
          const delay = this.retryDelayMs * Math.pow(2, attempt - 1);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    }
    throw lastError;
  }

  private async executeDownload(task: DownloadTask): Promise<void> {
    const { url, savePath, onProgress } = task;
    const signal = task.abortController.signal;
    const partPath = partPathFor(savePath);

    // Sync on purpose: these are tiny, and staying synchronous before the
    // request keeps the retry timing predictable.
    fs.mkdirSync(path.dirname(savePath), { recursive: true });

    let existingBytes = 0;
    try {
      existingBytes = fs.statSync(partPath).size;
    } catch {
      existingBytes = 0;
    }

    let response;
    try {
      response = await axios({
        url,
        method: "GET",
        responseType: "stream",
        timeout: 60000,
        signal,
        headers: existingBytes > 0 ? { Range: `bytes=${existingBytes}-` } : undefined,
        // 416 means the partial file already holds the whole thing.
        validateStatus: (status: number) => (status >= 200 && status < 300) || status === 416,
      });
    } catch (error) {
      if (signal.aborted) throw new DownloadStoppedError(task.stopReason ?? "paused");
      throw error;
    }

    if (response.status === 416 && existingBytes > 0) {
      response.data?.destroy?.();
      await fs.promises.rename(partPath, savePath);
      onProgress?.(100);
      return;
    }

    const contentType = String(response.headers?.["content-type"] ?? "").toLowerCase();
    if (HTML_TYPES.some((type) => contentType.startsWith(type))) {
      response.data?.destroy?.();
      await fs.promises.rm(partPath, { force: true });
      throw new NotAMediaFileError(contentType.split(";")[0]);
    }

    // Only append when the server really honoured the Range request.
    const resuming = existingBytes > 0 && response.status === 206;
    const totalBytes = resuming
      ? parseTotalFromContentRange(response.headers?.["content-range"]) ??
        existingBytes + parseLength(response.headers?.["content-length"])
      : parseLength(response.headers?.["content-length"]);
    let receivedBytes = resuming ? existingBytes : 0;
    let lastReported = -1;

    const report = () => {
      if (!onProgress || totalBytes <= 0) return;
      const percent = Math.min(100, Math.floor((receivedBytes / totalBytes) * 100));
      if (percent !== lastReported) {
        lastReported = percent;
        onProgress(percent);
      }
    };
    report();

    const writer = fs.createWriteStream(partPath, { flags: resuming ? "a" : "w" });

    const throttle = new Transform({
      transform: (chunk: Buffer, _encoding, callback) => {
        receivedBytes += chunk.length;
        report();

        if (this.maxSpeed > 0) {
          const waitTime = (chunk.length / this.maxSpeed) * 1000;
          setTimeout(() => callback(null, chunk), waitTime);
        } else {
          callback(null, chunk);
        }
      },
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve();
      };

      const onAbort = () => {
        response.data.unpipe?.();
        response.data.destroy();
        throttle.unpipe?.();
        throttle.destroy();
        // Close the file so the partial data is flushed; it is kept for resuming.
        writer.end(() => finish(new DownloadStoppedError(task.stopReason ?? "paused")));
      };

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort);

      const onStreamError = (err: unknown) => {
        if (signal.aborted) return; // handled by onAbort
        response.data.destroy();
        writer.end(() => finish(err));
      };

      response.data.on("error", onStreamError);
      throttle.on("error", onStreamError);
      writer.on("error", (err) => finish(err));
      writer.on("finish", () => {
        if (!signal.aborted) finish();
      });

      response.data.pipe(throttle).pipe(writer);
    });

    if (totalBytes > 0 && receivedBytes < totalBytes) {
      throw new Error(
        `Connection closed early (${receivedBytes} of ${totalBytes} bytes). It will continue from here on retry.`
      );
    }

    await fs.promises.rename(partPath, savePath);
    if (onProgress && lastReported !== 100) onProgress(100);
  }
}

function parseLength(value: unknown): number {
  const n = parseInt(String(value ?? "0"), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function parseTotalFromContentRange(value: unknown): number | undefined {
  const match = /\/(\d+)\s*$/.exec(String(value ?? ""));
  return match ? parseInt(match[1], 10) : undefined;
}

export default DownloadManager;
