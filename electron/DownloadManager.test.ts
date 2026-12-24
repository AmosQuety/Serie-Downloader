import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { Readable } from "stream";

vi.mock("axios", () => ({
  default: vi.fn(),
}));

import axios from "axios";
import DownloadManager, { partPathFor, NotAMediaFileError } from "./DownloadManager";

const mockedAxios = vi.mocked(axios);

function makeStream(content: string): Readable {
  return Readable.from([Buffer.from(content)]);
}

/** A stream that never emits data or ends, but responds correctly to destroy(). */
function makeHangingStream(): Readable {
  return new Readable({
    read() {
      // Intentionally never pushes data or ends, to simulate a stalled response.
    },
  });
}

describe("DownloadManager", () => {
  let tmpDir: string;
  let manager: DownloadManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sd-download-test-"));
    manager = new DownloadManager();
    mockedAxios.mockReset();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("downloads a file and reports progress up to 100%", async () => {
    const content = "hello world";
    mockedAxios.mockResolvedValue({
      data: makeStream(content),
      headers: { "content-length": String(content.length) },
    } as never);

    const savePath = path.join(tmpDir, "file.txt");
    const progressUpdates: number[] = [];

    await manager.downloadFile("https://example.com/file.txt", savePath, (p) => progressUpdates.push(p));

    expect(fs.readFileSync(savePath, "utf-8")).toBe(content);
    expect(progressUpdates[progressUpdates.length - 1]).toBe(100);
  });

  it("retries on transient failure and succeeds on a later attempt", async () => {
    vi.useFakeTimers();
    try {
      const content = "retried content";
      let attempt = 0;
      mockedAxios.mockImplementation(async () => {
        attempt++;
        if (attempt < 3) {
          throw new Error("network blip");
        }
        return {
          data: makeStream(content),
          headers: { "content-length": String(content.length) },
        } as never;
      });

      const savePath = path.join(tmpDir, "retry.txt");
      const resultPromise = manager.downloadFile("https://example.com/retry.txt", savePath);

      // Exponential backoff: 2s after attempt 1, 4s after attempt 2.
      await vi.advanceTimersByTimeAsync(2000);
      await vi.advanceTimersByTimeAsync(4000);

      await resultPromise;

      expect(attempt).toBe(3);
      expect(fs.readFileSync(savePath, "utf-8")).toBe(content);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up after exhausting all retries", async () => {
    vi.useFakeTimers();
    try {
      mockedAxios.mockRejectedValue(new Error("persistent failure"));

      const savePath = path.join(tmpDir, "failure.txt");
      const resultPromise = manager.downloadFile("https://example.com/failure.txt", savePath);
      const assertion = expect(resultPromise).rejects.toThrow("persistent failure");

      await vi.advanceTimersByTimeAsync(2000);
      await vi.advanceTimersByTimeAsync(4000);

      await assertion;
      expect(mockedAxios).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses a queued task before it starts downloading", async () => {
    mockedAxios.mockImplementation(async () => ({
      data: makeHangingStream(),
      headers: {},
    } as never));

    // Occupy all 3 concurrency slots so the next download stays queued.
    const blockerUrls = ["blocker-1", "blocker-2", "blocker-3"];
    const blockers = blockerUrls.map((name) =>
      manager.downloadFile(`https://example.com/${name}`, path.join(tmpDir, `${name}.txt`)).catch(() => {})
    );

    const queuedUrl = "https://example.com/queued.txt";
    const queuedPromise = manager.downloadFile(queuedUrl, path.join(tmpDir, "queued.txt"));

    const stopped = await manager.stopDownload(queuedUrl);

    expect(stopped).toBe(true);
    await expect(queuedPromise).rejects.toThrow("Paused");

    // Clean up the blockers so their write streams close before the test ends.
    await Promise.all(blockerUrls.map((name) => manager.stopDownload(`https://example.com/${name}`)));
    await Promise.all(blockers);
  });

  it("aborts an active download when stopped, rejecting with Paused", async () => {
    mockedAxios.mockImplementation(async () => ({
      data: makeHangingStream(),
      headers: {},
    } as never));

    const url = "https://example.com/active.txt";
    const downloadPromise = manager.downloadFile(url, path.join(tmpDir, "active.txt"));

    // Let the queue actually start processing the task before stopping it.
    await new Promise((resolve) => setTimeout(resolve, 10));

    const stopped = await manager.stopDownload(url);

    expect(stopped).toBe(true);
    await expect(downloadPromise).rejects.toThrow("Paused");
  });

  it("returns false when stopping a download that doesn't exist", async () => {
    const stopped = await manager.stopDownload("https://example.com/never-started.txt");
    expect(stopped).toBe(false);
  });

  it("writes to a .part file and only renames it once the download is complete", async () => {
    const content = "complete file";
    mockedAxios.mockResolvedValue({
      status: 200,
      data: makeStream(content),
      headers: { "content-length": String(content.length) },
    } as never);

    const savePath = path.join(tmpDir, "nested", "show", "ep.mp4");
    await manager.downloadFile("https://example.com/ep.mp4", savePath);

    expect(fs.readFileSync(savePath, "utf-8")).toBe(content);
    expect(fs.existsSync(partPathFor(savePath))).toBe(false);
  });

  it("resumes from an existing .part file with a Range request", async () => {
    const savePath = path.join(tmpDir, "resume.mp4");
    fs.writeFileSync(partPathFor(savePath), "hello ");

    mockedAxios.mockResolvedValue({
      status: 206,
      data: makeStream("world"),
      headers: { "content-length": "5", "content-range": "bytes 6-10/11" },
    } as never);

    const progress: number[] = [];
    await manager.downloadFile("https://example.com/resume.mp4", savePath, (p) => progress.push(p));

    const request = mockedAxios.mock.calls[0][0] as unknown as { headers?: Record<string, string> };
    expect(request.headers).toEqual({ Range: "bytes=6-" });
    expect(fs.readFileSync(savePath, "utf-8")).toBe("hello world");
    expect(progress[0]).toBe(54); // starts from the bytes already on disk, not 0
    expect(progress[progress.length - 1]).toBe(100);
  });

  it("starts over when the server ignores the Range request", async () => {
    const savePath = path.join(tmpDir, "restart.mp4");
    fs.writeFileSync(partPathFor(savePath), "stale bytes");

    mockedAxios.mockResolvedValue({
      status: 200,
      data: makeStream("fresh"),
      headers: { "content-length": "5" },
    } as never);

    await manager.downloadFile("https://example.com/restart.mp4", savePath);

    expect(fs.readFileSync(savePath, "utf-8")).toBe("fresh");
  });

  it("treats 416 on a resume as already complete", async () => {
    const savePath = path.join(tmpDir, "done.mp4");
    fs.writeFileSync(partPathFor(savePath), "all of it");
    mockedAxios.mockResolvedValue({ status: 416, data: makeStream(""), headers: {} } as never);

    await manager.downloadFile("https://example.com/done.mp4", savePath);

    expect(fs.readFileSync(savePath, "utf-8")).toBe("all of it");
  });

  it("refuses a link that returns a web page, without retrying", async () => {
    mockedAxios.mockResolvedValue({
      status: 200,
      data: makeStream("<html>not a video</html>"),
      headers: { "content-type": "text/html; charset=utf-8" },
    } as never);

    const savePath = path.join(tmpDir, "page.mp4");
    await expect(manager.downloadFile("https://example.com/page", savePath)).rejects.toBeInstanceOf(NotAMediaFileError);

    expect(mockedAxios).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(savePath)).toBe(false);
    expect(fs.existsSync(partPathFor(savePath))).toBe(false);
  });

  it("keeps the .part file when paused so it can resume later", async () => {
    mockedAxios.mockImplementation(async () => {
      const stream = new Readable({ read() {} });
      stream.push(Buffer.from("partial"));
      return { status: 200, data: stream, headers: { "content-length": "100" } } as never;
    });

    const url = "https://example.com/pause.mp4";
    const savePath = path.join(tmpDir, "pause.mp4");
    const promise = manager.downloadFile(url, savePath);
    await new Promise((resolve) => setTimeout(resolve, 20));

    await manager.stopDownload(url);
    await expect(promise).rejects.toThrow("Paused");

    expect(fs.readFileSync(partPathFor(savePath), "utf-8")).toBe("partial");
  });

  it("deletes the .part file when cancelled", async () => {
    mockedAxios.mockImplementation(async () => {
      const stream = new Readable({ read() {} });
      stream.push(Buffer.from("partial"));
      return { status: 200, data: stream, headers: { "content-length": "100" } } as never;
    });

    const url = "https://example.com/cancel.mp4";
    const savePath = path.join(tmpDir, "cancel.mp4");
    const promise = manager.downloadFile(url, savePath).catch((e) => e);
    await new Promise((resolve) => setTimeout(resolve, 20));

    await manager.cancelDownload(url);

    expect(((await promise) as Error).message).toBe("Download cancelled by user");
    expect(fs.existsSync(partPathFor(savePath))).toBe(false);
  });

  it("returns the same download when a URL is started twice", async () => {
    mockedAxios.mockResolvedValue({
      status: 200,
      data: makeStream("once"),
      headers: { "content-length": "4" },
    } as never);

    const savePath = path.join(tmpDir, "dup.mp4");
    const first = manager.downloadFile("https://example.com/dup.mp4", savePath);
    const second = manager.downloadFile("https://example.com/dup.mp4", savePath);

    expect(second).toBe(first);
    expect(manager.isBusy("https://example.com/dup.mp4")).toBe(true);
    await first;
    expect(manager.isBusy("https://example.com/dup.mp4")).toBe(false);
    expect(mockedAxios).toHaveBeenCalledTimes(1);
  });

  it("fails and keeps the partial file when the connection closes early", async () => {
    mockedAxios.mockImplementation(async () => ({
      status: 200,
      data: makeStream("short"),
      headers: { "content-length": "50" },
    }) as never);

    const fast = new DownloadManager({ maxRetries: 1 });
    const savePath = path.join(tmpDir, "short.mp4");

    await expect(fast.downloadFile("https://example.com/short.mp4", savePath)).rejects.toThrow("Connection closed early");
    expect(fs.existsSync(savePath)).toBe(false);
    expect(fs.readFileSync(partPathFor(savePath), "utf-8")).toBe("short");
  });
});
