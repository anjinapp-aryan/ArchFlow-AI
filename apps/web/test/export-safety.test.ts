import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserText, EngineHost } from "@archflow/engine-host";
import { exportVideo, recordRealtime } from "../src/export.ts";

/** Failure and cancellation paths of the exporter, with stand-ins for the browser's media APIs. */
afterEach(() => vi.unstubAllGlobals());

const ctx = new Proxy({} as Record<string | symbol, unknown>, {
  get: (t, key) => (key in t ? t[key] : () => undefined),
});
const engine = {
  loaded: { durationMs: 100, bounds: [0, 0, 100, 100], background: "#000000" },
  frame: () => ({ data: new Float32Array(0), strings: [] }),
} as unknown as EngineHost;

function stubEncoder(flush: (fail: (e: Error) => void) => Promise<void>): void {
  vi.stubGlobal(
    "VideoEncoder",
    class {
      static isConfigSupported = async () => ({ supported: true });
      state = "configured";
      encodeQueueSize = 0;
      constructor(private readonly init: { error(e: Error): void }) {}
      configure(): void {}
      encode(): void {}
      flush = (): Promise<void> => flush((e) => this.init.error(e));
      close(): void {
        this.state = "closed";
      }
    },
  );
  vi.stubGlobal(
    "VideoFrame",
    class {
      close(): void {}
    },
  );
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      getContext = () => ctx;
    },
  );
}

const request = (signal?: AbortSignal) => ({
  engine,
  text: {} as BrowserText,
  format: "webm" as const,
  width: 64,
  height: 64,
  fps: 30,
  ...(signal ? { signal } : {}),
});

describe("video export safety", () => {
  it("a cancel during the final flush saves nothing", async () => {
    const abort = new AbortController();
    stubEncoder(async () => abort.abort());
    await expect(exportVideo(request(abort.signal))).rejects.toMatchObject({ name: "AbortError" });
  });

  it("reports the encoder's own error rather than the flush rejection", async () => {
    stubEncoder(async (fail) => {
      fail(new Error("encoder ran out of memory"));
      throw new Error("flush aborted");
    });
    await expect(exportVideo(request())).rejects.toThrow("encoder ran out of memory");
  });
});

function stubRecorder(mimeType: string, data: string): { stopped: () => number } {
  let stopped = 0;
  vi.stubGlobal(
    "MediaRecorder",
    class {
      static isTypeSupported = () => false;
      state = "recording";
      mimeType = mimeType;
      ondataavailable: ((e: { data: Blob }) => void) | undefined;
      onstop: (() => void) | undefined;
      start(): void {}
      stop(): void {
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob(data ? [data] : []) });
        this.onstop?.();
      }
    },
  );
  const canvas = {
    captureStream: () => ({ getTracks: () => [{ stop: () => stopped++ }] }),
  } as unknown as HTMLCanvasElement;
  vi.stubGlobal("testCanvas", canvas);
  return { stopped: () => stopped };
}
const record = (): Promise<Blob> =>
  recordRealtime(
    (globalThis as unknown as { testCanvas: HTMLCanvasElement }).testCanvas,
    0,
    () => {},
  );

describe("real-time recording fallback", () => {
  it("labels the file with the container the recorder chose and releases the stream", async () => {
    const r = stubRecorder("video/mp4", "bytes");
    expect((await record()).type).toBe("video/mp4");
    expect(r.stopped()).toBe(1);
  });

  it("an empty recording is an error, not a saved file", async () => {
    stubRecorder("video/webm", "");
    await expect(record()).rejects.toThrow("could not record");
  });
});
