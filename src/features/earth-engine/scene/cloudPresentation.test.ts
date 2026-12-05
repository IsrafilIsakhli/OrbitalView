import { Event, GeographicTilingScheme, ImageryLayer, ImageryLayerCollection, SingleTileImageryProvider } from "cesium";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EarthLayerContext } from "../contracts/layers";
import { EarthLayerRegistry } from "../core/EarthLayerRegistry";
import { ScientificCloudLayer } from "./ScientificCloudLayer";
import { resolveCloudPresentation } from "./cloudPresentation";

afterEach(() => vi.restoreAllMocks());

function deferredProvider() {
  let resolve!: (provider: SingleTileImageryProvider) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<SingleTileImageryProvider>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function cloudContext() {
  const imageryLayers = new ImageryLayerCollection();
  const requestRender = vi.fn();
  const context = {
    requestRender,
    scene: {
      camera: { positionCartographic: { height: 900_000 } },
      canvas: { getContext: () => null },
      imageryLayers,
      primitives: { remove: vi.fn() },
    },
  } as unknown as EarthLayerContext;
  return { context, imageryLayers, requestRender };
}

function provider() {
  return { errorEvent: new Event(), tilingScheme: new GeographicTilingScheme() } as unknown as SingleTileImageryProvider;
}

async function flushCloudLoad() {
  await Promise.resolve();
  await Promise.resolve();
}

describe("optional scientific cloud imagery", () => {
  it("mounts the registry before imagery loads and applies the latest state and ordering", async () => {
    const pending = deferredProvider();
    vi.spyOn(SingleTileImageryProvider, "fromUrl").mockReturnValue(pending.promise);
    const { context, imageryLayers, requestRender } = cloudContext();
    const onCountChange = vi.fn();
    const cloud = new ScientificCloudLayer("high", onCountChange);
    const registry = new EarthLayerRegistry(context);
    await registry.register(cloud);
    await registry.mount();
    expect(cloud.getCount()).toBe(0);
    expect(onCountChange).not.toHaveBeenCalled();

    registry.setQuality("eco");
    registry.setSlotVisible("system", false);
    pending.resolve(provider());
    await flushCloudLoad();
    expect(cloud.getCount()).toBe(1);
    expect(onCountChange).toHaveBeenCalledExactlyOnceWith(1);
    const layer = imageryLayers.get(0);
    expect(layer.show).toBe(false);
    expect(layer.dayAlpha).toBe(0.3);
    expect(layer.nightAlpha).toBe(0.08);
    registry.setSlotVisible("system", true);
    expect(layer.show).toBe(true);
    const other = new ImageryLayer(provider());
    imageryLayers.add(other);
    expect(imageryLayers.get(imageryLayers.length - 1)).toBe(layer);
    expect(requestRender).toHaveBeenCalled();
    registry.dispose();
    expect(cloud.getCount()).toBe(0);
    expect(imageryLayers.contains(layer)).toBe(false);
    expect(imageryLayers.layerAdded.numberOfListeners).toBe(0);
    expect(imageryLayers.layerMoved.numberOfListeners).toBe(0);
  });

  it("ignores a failed optional load without affecting registry readiness", async () => {
    const pending = deferredProvider();
    vi.spyOn(SingleTileImageryProvider, "fromUrl").mockReturnValue(pending.promise);
    const { context, imageryLayers } = cloudContext();
    const onCountChange = vi.fn();
    const cloud = new ScientificCloudLayer("balanced", onCountChange);
    const registry = new EarthLayerRegistry(context);
    await registry.register(cloud);
    await registry.mount();
    pending.reject(new Error("missing clouds"));
    await flushCloudLoad();
    expect(cloud.getCount()).toBe(0);
    expect(imageryLayers.length).toBe(0);
    expect(onCountChange).not.toHaveBeenCalled();
    registry.dispose();
  });

  it("ignores stale loads after disposal and remount, even with the same context", async () => {
    const first = deferredProvider();
    const second = deferredProvider();
    const third = deferredProvider();
    vi.spyOn(SingleTileImageryProvider, "fromUrl")
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise);
    const { context, imageryLayers, requestRender } = cloudContext();
    const onCountChange = vi.fn();
    const cloud = new ScientificCloudLayer("eco", onCountChange);
    cloud.mount(context);
    cloud.unmount();
    cloud.mount(context);
    first.resolve(provider());
    await flushCloudLoad();
    expect(imageryLayers.length).toBe(0);
    expect(requestRender).not.toHaveBeenCalled();
    expect(onCountChange).not.toHaveBeenCalled();
    second.resolve(provider());
    await flushCloudLoad();
    expect(cloud.getCount()).toBe(1);
    expect(onCountChange).toHaveBeenCalledExactlyOnceWith(1);
    cloud.unmount();
    cloud.mount(context);
    cloud.unmount();
    requestRender.mockClear();
    third.resolve(provider());
    await flushCloudLoad();
    expect(imageryLayers.length).toBe(0);
    expect(requestRender).not.toHaveBeenCalled();
    expect(onCountChange).toHaveBeenCalledTimes(1);
  });
});

describe("cloud shell near-camera fallback", () => {
  it("uses imagery before entering the visual shell and has return hysteresis", () => {
    expect(resolveCloudPresentation("shell",true,true,34_000)).toBe("imagery");
    expect(resolveCloudPresentation("imagery",true,true,50_000)).toBe("imagery");
    expect(resolveCloudPresentation("imagery",true,true,61_000)).toBe("shell");
    expect(resolveCloudPresentation("shell",true,true,50_000)).toBe("shell");
  });
  it("does not hide the fallback while the optional shell prepares", () => {
    expect(resolveCloudPresentation("hidden",true,false,900_000)).toBe("imagery");
    expect(resolveCloudPresentation("shell",true,true,Number.NaN)).toBe("imagery");
    expect(resolveCloudPresentation("shell",false,true,900_000)).toBe("hidden");
  });
});
