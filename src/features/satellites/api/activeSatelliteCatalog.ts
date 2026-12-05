import { nativeSnapshot } from "@/shared/data/nativeSnapshot";
import { z } from "zod";

import type { SatelliteCatalog } from "../domain/satellite";
import type { CatalogWorkerRequest, CatalogWorkerResponse } from "../worker/catalog.worker";

const responseSchema = z.object({
  catalogData: z.array(z.unknown()),
  catalogObjectCount: z.number().int().nonnegative(),
  expiresAtUnixMs: z.number().int().nonnegative(),
  fetchedAtUnixMs: z.number().int().nonnegative(),
  orbitalData: z.array(z.unknown()),
  orbitalObjectCount: z.number().int().nonnegative(),
  source: z.string(),
  stale: z.boolean(),
});

export async function fetchActiveSatelliteCatalog(signal?: AbortSignal): Promise<SatelliteCatalog> {
  const response = responseSchema.parse(
    await nativeSnapshot("celestrak", "active_satellite_catalog"),
  );
  signal?.throwIfAborted();
  const request: CatalogWorkerRequest = {
    catalogData: response.catalogData,
    metadata: {
      catalogObjectCount: response.catalogObjectCount,
      expiresAt: new Date(response.expiresAtUnixMs).toISOString(),
      fetchedAt: new Date(response.fetchedAtUnixMs).toISOString(),
      source: response.source,
      stale: response.stale,
    },
    orbitalData: response.orbitalData,
  };
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("../worker/catalog.worker.ts", import.meta.url), {
      name: "orbital-vision-catalog",
      type: "module",
    });
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
    };
    const onAbort = () => {
      cleanup();
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    worker.onmessage = (event: MessageEvent<CatalogWorkerResponse>) => {
      cleanup();
      if (event.data.type === "success") resolve(event.data.catalog);
      else reject(new Error(event.data.message));
    };
    worker.onerror = (event) => {
      cleanup();
      reject(new Error(event.message || "Catalog worker failed"));
    };
    worker.onmessageerror = () => {
      cleanup();
      reject(new Error("Catalog worker response could not be read"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      worker.postMessage(request);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
