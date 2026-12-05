import { LabelCollection, PointPrimitiveCollection } from "cesium";
import type { OMMJsonObject } from "satellite.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { EarthLayerContext } from "@/features/earth-engine/contracts/layers";
import type { SatelliteRecord } from "../domain/satellite";
import { CesiumSatelliteLayer } from "./CesiumSatelliteLayer";

function satellite(index: number): SatelliteRecord {
  return {
    apogeeKm: 500, argumentOfPerigeeDegrees: 0, category: "other", eccentricity: 0.001,
    epoch: "2026-01-01T00:00:00Z", id: `norad:${index}`, inclinationDegrees: 50,
    internationalDesignator: "", launchDate: null, launchSiteCode: null,
    meanAnomalyDegrees: index % 360, meanMotionRevolutionsPerDay: 15, name: `SAT-${index}`,
    noradId: String(index), objectType: null, omm: {} as OMMJsonObject,
    operationalStatusCode: null, ownerCode: null, perigeeKm: 500, periodMinutes: 96,
    rightAscensionDegrees: index % 360,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("satellite layer catalog lifecycle", () => {
  it("does not restart propagation or replace the snapshot for the same immutable catalog", () => {
    const layer = new CesiumSatelliteLayer();
    const catalog = [satellite(1)];
    layer.setCatalog(catalog);
    const snapshot = layer.getSnapshot();
    const worker = { postMessage: vi.fn(), terminate: vi.fn() };
    (layer as unknown as { worker: typeof worker }).worker = worker;
    layer.setCatalog(catalog);
    expect(layer.getSnapshot()).toBe(snapshot);
    expect(worker.postMessage).not.toHaveBeenCalled();
    expect(worker.terminate).not.toHaveBeenCalled();
  });

  it("builds signals in bounded batches and ignores a cancelled generation", () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = ++nextFrame;
      callbacks.set(id, callback);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => callbacks.delete(id));
    vi.spyOn(performance, "now").mockReturnValue(0);
    const layer = new CesiumSatelliteLayer();
    layer.setCatalog(Array.from({ length: 1_200 }, (_, index) => satellite(index)));
    const internal = layer as unknown as {
      points: PointPrimitiveCollection;
      semanticPoints: PointPrimitiveCollection;
      symbols: LabelCollection;
      context: EarthLayerContext;
      rebuildSignals: () => void;
    };
    internal.points = new PointPrimitiveCollection();
    internal.semanticPoints = new PointPrimitiveCollection();
    internal.symbols = new LabelCollection();
    internal.context = { requestRender: vi.fn() } as unknown as EarthLayerContext;
    internal.rebuildSignals();
    expect(internal.points.length).toBe(0);
    expect(internal.points.show).toBe(false);
    const first = callbacks.values().next().value!;
    callbacks.clear();
    first(0);
    expect(internal.points.length).toBe(750);
    const stale = callbacks.values().next().value!;
    layer.setQuality("eco");
    expect(internal.points.length).toBe(0);
    stale(0);
    expect(internal.points.length).toBe(0);
    while (callbacks.size) {
      const [id, callback] = callbacks.entries().next().value!;
      callbacks.delete(id);
      callback(0);
    }
    expect(internal.points.length).toBe(1_200);
    expect(internal.points.show).toBe(true);
    expect(layer.getSnapshot().signalCount).toBe(1_200);
  });
});
