import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { nativeSnapshot } from "@/shared/data/nativeSnapshot";
import type { SatelliteCatalog } from "../domain/satellite";
import { fetchActiveSatelliteCatalog } from "./activeSatelliteCatalog";

vi.mock("@/shared/data/nativeSnapshot", () => ({ nativeSnapshot: vi.fn() }));

class MockWorker {
  static instances: MockWorker[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  postMessage = vi.fn();
  terminate = vi.fn();

  constructor() {
    MockWorker.instances.push(this);
  }
}

const response = {
  catalogData: [],
  catalogObjectCount: 0,
  expiresAtUnixMs: 2_000,
  fetchedAtUnixMs: 1_000,
  orbitalData: [],
  orbitalObjectCount: 0,
  source: "CelesTrak",
  stale: false,
};

beforeEach(() => {
  MockWorker.instances = [];
  vi.stubGlobal("Worker", MockWorker);
  vi.mocked(nativeSnapshot).mockResolvedValue(response);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("satellite catalog worker", () => {
  it("normalizes in a worker and terminates it after success", async () => {
    const promise = fetchActiveSatelliteCatalog();
    await Promise.resolve();
    const worker = MockWorker.instances[0]!;
    expect(worker.postMessage).toHaveBeenCalledWith({
      catalogData: [],
      metadata: {
        catalogObjectCount: 0,
        expiresAt: new Date(2_000).toISOString(),
        fetchedAt: new Date(1_000).toISOString(),
        source: "CelesTrak",
        stale: false,
      },
      orbitalData: [],
    });
    const catalog = { ...response, satellites: [], rejectedObjectCount: 0 } as unknown as SatelliteCatalog;
    worker.onmessage?.({ data: { catalog, type: "success" } } as MessageEvent);
    await expect(promise).resolves.toBe(catalog);
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it("rejects worker errors and terminates", async () => {
    const promise = fetchActiveSatelliteCatalog();
    await Promise.resolve();
    const worker = MockWorker.instances[0]!;
    worker.onmessage?.({ data: { message: "invalid input", type: "error" } } as MessageEvent);
    await expect(promise).rejects.toThrow("invalid input");
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it("terminates an active worker when the query is cancelled", async () => {
    const controller = new AbortController();
    const promise = fetchActiveSatelliteCatalog(controller.signal);
    await Promise.resolve();
    const worker = MockWorker.instances[0]!;
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it("does not start a worker if cancellation happens during the native read", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(fetchActiveSatelliteCatalog(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(MockWorker.instances).toHaveLength(0);
  });
});
