import { createSatelliteCatalog, type SatelliteCatalog } from "../domain/satellite";

export interface CatalogWorkerRequest {
  catalogData: unknown[];
  metadata: Omit<SatelliteCatalog, "rejectedObjectCount" | "satellites">;
  orbitalData: unknown[];
}

export type CatalogWorkerResponse =
  | { catalog: SatelliteCatalog; type: "success" }
  | { message: string; type: "error" };

interface WorkerScope {
  onmessage: ((event: MessageEvent<CatalogWorkerRequest>) => void) | null;
  postMessage: (message: CatalogWorkerResponse) => void;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = ({ data }) => {
  try {
    scope.postMessage({
      catalog: createSatelliteCatalog(data.orbitalData, data.catalogData, data.metadata),
      type: "success",
    });
  } catch (error) {
    scope.postMessage({
      message: error instanceof Error ? error.message : "Catalog normalization failed",
      type: "error",
    });
  }
};
