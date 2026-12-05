import {
  BoundingSphere,
  Cartesian2,
  Cartesian3,
  Color,
  DistanceDisplayCondition,
  Ellipsoid,
  GeometryInstance,
  GroundPolylineGeometry,
  GroundPolylinePrimitive,
  HeadingPitchRange,
  HorizontalOrigin,
  LabelCollection,
  LabelStyle,
  JulianDate,
  Material,
  Matrix3,
  Matrix4,
  NearFarScalar,
  Occluder,
  PointPrimitiveCollection,
  PolylineCollection,
  PolylineMaterialAppearance,
  ScreenSpaceEventHandler,
  ScreenSpaceEventType,
  VerticalOrigin,
  type Label,
  type PointPrimitive,
} from "cesium";

import type { EarthEngineLayer, EarthLayerContext } from "@/features/earth-engine/contracts/layers";
import { qualityProfiles } from "@/features/earth-engine/quality/qualityProfiles";
import { WorkerActivityGate } from "./WorkerActivityGate";
import { orbitReferenceRotation, splitOrbitPositions } from "./orbitGeometry";
import { FollowCameraFrame } from "@/features/earth-engine/camera/FollowCameraFrame";
import type { GraphicsQuality } from "@/features/settings/model/preferences";

import {
  countSatelliteCategories,
  type SatelliteCategory,
  type SatelliteCategoryCounts,
  type SatelliteRecord,
} from "../domain/satellite";
import type {
  OrbitWorkerRequest,
  OrbitWorkerResponse,
  OrbitWorkerTimeLensState,
} from "../worker/messages";
import {
  resolveVisualTier,
  selectSatellitePresentation,
  type SatellitePresentationMode,
  type SatellitePresentationSelection,
  type SatelliteVisualTier,
} from "./satelliteVisualLod";

export type SatelliteLayerStatus = "idle" | "loading" | "ready" | "error";

export interface SatelliteTelemetry {
  altitudeKm: number;
  latitudeDegrees: number | null;
  longitudeDegrees: number | null;
  timestampIso: string;
  velocityKmPerSecond: number;
}

export interface SatelliteLayerSnapshot {
  categoryCounts: SatelliteCategoryCounts;
  categoryVisibility: Record<SatelliteCategory, boolean>;
  focusedCategory: SatelliteCategory | null;
  followSelected: boolean;
  groundTrackVisible: boolean;
  hoverScreenPosition: { x: number; y: number } | null;
  hoveredId: string | null;
  hoveredTelemetry: SatelliteTelemetry | null;
  lastUpdatedAt: string | null;
  orbitVisible: boolean;
  presentationMode: SatellitePresentationMode;
  primitiveCount: number;
  renderedCount: number;
  rocketBodyCount: number;
  selectedId: string | null;
  selectedOccluded: boolean;
  selectedTelemetry: SatelliteTelemetry | null;
  semanticMarkerCount: number;
  showcaseOrbitCount: number;
  signalCount: number;
  status: SatelliteLayerStatus;
  totalCount: number;
  validCount: number;
}

export const initialSatelliteLayerSnapshot: SatelliteLayerSnapshot = {
  categoryCounts: countSatelliteCategories([]),
  categoryVisibility: {
    communications: true,
    debris: true,
    navigation: true,
    other: true,
    "rocket-body": true,
    science: true,
    starlink: true,
    station: true,
    weather: true,
  },
  focusedCategory: null,
  followSelected: false,
  groundTrackVisible: true,
  hoverScreenPosition: null,
  hoveredId: null,
  hoveredTelemetry: null,
  lastUpdatedAt: null,
  orbitVisible: true,
  presentationMode: "overview",
  primitiveCount: 0,
  renderedCount: 0,
  rocketBodyCount: 0,
  selectedId: null,
  selectedOccluded: false,
  selectedTelemetry: null,
  semanticMarkerCount: 0,
  showcaseOrbitCount: 0,
  signalCount: 0,
  status: "idle",
  totalCount: 0,
  validCount: 0,
};

const CATEGORY_COLORS: Record<SatelliteCategory, Color> = {
  station: Color.fromCssColorString("#79f2a6"),
  "rocket-body": Color.fromCssColorString("#ffad62"),
  debris: Color.fromCssColorString("#ff7185"),
  starlink: Color.fromCssColorString("#62d6ff"),
  navigation: Color.fromCssColorString("#ffca6b"),
  weather: Color.fromCssColorString("#9ed7ff"),
  science: Color.fromCssColorString("#7fe6c7"),
  communications: Color.fromCssColorString("#b4a2ff"),
  other: Color.fromCssColorString("#8db8df"),
};

const ALL_CATEGORIES_VISIBLE: Record<SatelliteCategory, boolean> = {
  communications: true,
  debris: true,
  navigation: true,
  other: true,
  "rocket-body": true,
  science: true,
  starlink: true,
  station: true,
  weather: true,
};

interface SatellitePickId {
  kind: "satellite";
  satelliteId: string;
}

const HOVER_PICK_INTERVAL_MS = 90;
const HOVER_AFTER_CAMERA_SETTLE_MS = 150;
const SIGNAL_BATCH_LIMIT = 750;
const SIGNAL_BATCH_BUDGET_MS = 5;

export class CesiumSatelliteLayer implements EarthEngineLayer {
  readonly id = "live-satellites";
  readonly slot = "satellite" as const;

  private catalog: readonly SatelliteRecord[] = [];
  private clickHandler: ScreenSpaceEventHandler | null = null;
  private context: EarthLayerContext | null = null;
  private directionLines: PolylineCollection | null = null;
  private groundTrackPrimitive: GroundPolylinePrimitive | null = null;
  private hoverOrbitLines: PolylineCollection | null = null;
  private hoverPoints: PointPrimitiveCollection | null = null;
  private hoverVisualId: string | null = null;
  private indexById = new Map<string, number>();
  private labels: LabelCollection | null = null;
  private latestErrors: Int8Array | null = null;
  private latestPositions: Float64Array | null = null;
  private latestTelemetry: Float64Array | null = null;
  private readonly listeners = new Set<() => void>();
  private orbitLines: PolylineCollection | null = null;
  private orbitReferenceUnixMs: number | null = null;
  private previewReferenceUnixMs: number | null = null;
  private showcaseReferenceUnixMs: number | null = null;
  private readonly rotationScratch = new Matrix3();
  private points: PointPrimitiveCollection | null = null;
  private quality: GraphicsQuality = "balanced";
  private renderedIndices: number[] = [];
  private renderedPoints: PointPrimitive[] = [];
  private signalBuildFrame: number | null = null;
  private signalBuildGeneration = 0;
  private buildingSignals = false;
  private semanticIndices: number[] = [];
  private semanticPoints: PointPrimitiveCollection | null = null;
  private semanticPrimitives: PointPrimitive[] = [];
  private showcaseIndices: number[] = [];
  private showcaseLines: PolylineCollection | null = null;
  private selectionPoints: PointPrimitiveCollection | null = null;
  private selectionVisualId: string | null = null;
  private selectedCore: PointPrimitive | null = null;
  private selectedLabel: Label | null = null;
  private selectedRing: PointPrimitive | null = null;
  private symbols: LabelCollection | null = null;
  private symbolIndices: number[] = [];
  private symbolLabels: Label[] = [];
  private trailLines: PolylineCollection | null = null;
  private cameraChangeListener: (() => void) | null = null;
  private snapshot: SatelliteLayerSnapshot = initialSatelliteLayerSnapshot;
  private visible = true;
  private visualTier: SatelliteVisualTier = "global";
  private worker: Worker | null = null;
  private workerActive = true;
  private readonly activityGate = new WorkerActivityGate((active) => {
    this.worker?.postMessage({ active, type: "set-active" } satisfies OrbitWorkerRequest);
  });
  private timeLensState: OrbitWorkerTimeLensState | null = null;
  private timeLensAnchorRealUnixMs = 0;
  private lastHoverAt = 0;
  private lastCameraChangeAt = Number.NEGATIVE_INFINITY;
  private cameraInMotion = false;
  private hoverOrbitTimer: ReturnType<typeof setTimeout> | null = null;
  private followTarget: Cartesian3 | null = null;
  private readonly followFrame = new FollowCameraFrame();
  private selectionPulseBase = 26;
  // Cesium getters expose internal storage. Mutating it before assigning the
  // position bypasses the setter's dirty check and leaves GPU markers frozen.
  private readonly positionScratch = new Cartesian3();
  private selectedTimestampUnixMs = Number.NEGATIVE_INFINITY;
  private selectedTimestampIso: string | null = null;
  private propagationRevision = 0;

  getSnapshot = (): SatelliteLayerSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  mount(context: EarthLayerContext): void {
    this.context = context;
    this.points = new PointPrimitiveCollection();
    this.semanticPoints = new PointPrimitiveCollection();
    this.hoverPoints = new PointPrimitiveCollection();
    this.selectionPoints = new PointPrimitiveCollection();
    this.labels = new LabelCollection();
    this.symbols = new LabelCollection();
    this.orbitLines = new PolylineCollection();
    this.hoverOrbitLines = new PolylineCollection();
    this.trailLines = new PolylineCollection();
    this.directionLines = new PolylineCollection();
    this.showcaseLines = new PolylineCollection();
    context.scene.primitives.add(this.points);
    context.scene.primitives.add(this.showcaseLines);
    context.scene.primitives.add(this.hoverOrbitLines);
    context.scene.primitives.add(this.trailLines);
    context.scene.primitives.add(this.directionLines);
    context.scene.primitives.add(this.semanticPoints);
    context.scene.primitives.add(this.symbols);
    context.scene.primitives.add(this.hoverPoints);
    context.scene.primitives.add(this.orbitLines);
    context.scene.primitives.add(this.selectionPoints);
    context.scene.primitives.add(this.labels);
    this.clickHandler = new ScreenSpaceEventHandler(context.scene.canvas);
    this.clickHandler.setInputAction(
      (event: { position: Cartesian2 }) => this.handlePick(event.position),
      ScreenSpaceEventType.LEFT_CLICK,
    );
    this.clickHandler.setInputAction(
      (event: { endPosition: Cartesian2 }) => this.handleHover(event.endPosition),
      ScreenSpaceEventType.MOUSE_MOVE,
    );
    const removers = [
      context.scene.camera.changed.addEventListener(this.handleCameraChange),
      context.scene.camera.moveStart.addEventListener(() => {
        this.cameraInMotion = true;
        this.clearHover();
      }),
      context.scene.camera.moveEnd.addEventListener(() => {
        this.cameraInMotion = false;
        this.lastCameraChangeAt = performance.now();
      }),
    ];
    this.cameraChangeListener = () => removers.forEach((remove) => remove());
    this.rebuildSignals();
    if (this.catalog.length > 0) this.startWorker();
  }

  setCatalog(catalog: readonly SatelliteRecord[]): void {
    if (catalog === this.catalog) return;
    this.selectedTimestampUnixMs = Number.NEGATIVE_INFINITY;
    this.selectedTimestampIso = null;
    const previouslySelectedId = this.snapshot.selectedId;
    this.catalog = catalog;
    this.indexById = new Map(catalog.map((satellite, index) => [satellite.id, index]));
    const selectedId = previouslySelectedId && this.indexById.has(previouslySelectedId)
      ? previouslySelectedId
      : null;
    const selectionBecameUnavailable = previouslySelectedId !== null && selectedId === null;
    if (selectionBecameUnavailable) this.setFollowSelected(false);
    this.latestErrors = null;
    this.latestPositions = null;
    this.latestTelemetry = null;
    this.hoverVisualId = null;
    this.update({
      categoryCounts: countSatelliteCategories(catalog),
      focusedCategory: this.snapshot.focusedCategory,
      lastUpdatedAt: null,
      presentationMode: this.snapshot.focusedCategory ? "category" : "overview",
      primitiveCount: 0,
      renderedCount: 0,
      rocketBodyCount: catalog.filter(
        (satellite) => satellite.category === "rocket-body",
      ).length,
      selectedId,
      selectedOccluded: false,
      selectedTelemetry: null,
      semanticMarkerCount: 0,
      showcaseOrbitCount: 0,
      signalCount: 0,
      status: catalog.length > 0 ? "loading" : "idle",
      totalCount: catalog.length,
      validCount: 0,
    });
    if (selectionBecameUnavailable) this.refreshSelectionVisuals();
    this.rebuildSignals();
    this.startWorker();
    if (selectionBecameUnavailable) {
      this.clearSelectedGeometry();
      this.context?.cameraController.returnToDefaultEarth();
    }
  }

  selectSatellite(id: string | null, restoreCamera = true): void {
    const hadSelection = this.snapshot.selectedId !== null;
    const index = id === null
      ? -1
      : (this.indexById.get(id) ?? -1);
    const selectedId = index >= 0 ? id : null;
    if (selectedId === this.snapshot.selectedId) return;
    this.selectedTimestampUnixMs = Number.NEGATIVE_INFINITY;
    this.selectedTimestampIso = null;
    this.clearSelectedGeometry();
    if (selectedId !== this.snapshot.selectedId) this.setFollowSelected(false);
    if (selectedId === null) {
      this.setFollowSelected(false);
      this.clearSelectedGeometry();
    } else {
      this.clearHover();
      this.context?.cameraController.beginObjectFocus();
    }
    this.update({ selectedId, selectedOccluded: false, selectedTelemetry: null });
    if (this.showcaseLines) this.showcaseLines.show = this.visible && this.snapshot.orbitVisible && selectedId === null;
    this.worker?.postMessage({
      index: selectedId === null ? null : index,
      sampleCount: qualityProfiles[this.quality].orbitSampleCount,
      type: "select",
    } satisfies OrbitWorkerRequest);
    this.refreshSelectionVisuals();
    if (selectedId === null && hadSelection && restoreCamera) {
      this.context?.cameraController.returnToDefaultEarth();
    }
  }

  focusSelected(): void {
    const position = this.selectedPosition();
    if (!position || !this.context) return;
    this.setFollowSelected(false);
    this.context.cameraController.noteUserActivity();
    const selectedIndex = this.snapshot.selectedId
      ? this.indexById.get(this.snapshot.selectedId)
      : undefined;
    const selected = selectedIndex === undefined ? undefined : this.catalog[selectedIndex];
    const range = selected?.category === "station" ? 680_000 : 920_000;
    this.context.cameraController.focusBoundingSphere(
      new BoundingSphere(position, 90_000),
      {
        duration: 1.25,
        offset: new HeadingPitchRange(-0.22, -0.4, range),
      },
    );
  }

  focusCategory(category: SatelliteCategory | null): void {
    const visibility = category && !this.snapshot.categoryVisibility[category]
      ? { ...this.snapshot.categoryVisibility, [category]: true }
      : this.snapshot.categoryVisibility;
    this.update({
      categoryVisibility: visibility,
      focusedCategory: category,
      presentationMode: category ? "category" : "overview",
    });
    this.refreshSemanticPresentation();
    this.updatePresentationStyles();
    this.applyFrame();
    this.requestShowcaseOrbits();
  }

  setFollowSelected(enabled: boolean): void {
    const selected = enabled ? this.selectedPosition() : null;
    const next = enabled && selected !== null && this.context !== null;
    if (this.snapshot.followSelected === next) return;
    if (!next && this.context) {
      this.followTarget = null;
      this.followFrame.clear();
      this.context.scene.camera.lookAtTransform(Matrix4.IDENTITY);
    } else if (next && selected && this.context) {
      this.context.cameraController.beginObjectFocus();
      this.followTarget = Cartesian3.clone(selected);
      this.followFrame.begin(this.context.scene.camera, selected);
    }
    this.update({ followSelected: next });
    this.context?.requestRender();
  }

  setOrbitVisible(visible: boolean): void {
    this.update({ orbitVisible: visible });
    if (this.orbitLines) this.orbitLines.show = this.visible && visible;
    if (this.showcaseLines) this.showcaseLines.show = this.visible && visible && this.snapshot.selectedId === null;
    if (this.hoverOrbitLines) this.hoverOrbitLines.show = this.visible && visible;
    if (this.trailLines) this.trailLines.show = this.visible && visible;
    if (this.directionLines) this.directionLines.show = this.visible && visible;
    this.context?.requestRender();
  }

  setGroundTrackVisible(visible: boolean): void {
    this.update({ groundTrackVisible: visible });
    if (this.groundTrackPrimitive) {
      this.groundTrackPrimitive.show = this.visible && visible;
    }
    this.context?.requestRender();
  }

  setCategoryVisible(category: SatelliteCategory, visible: boolean): void {
    if (this.snapshot.categoryVisibility[category] === visible) return;
    const selectedIndex = this.snapshot.selectedId
      ? this.indexById.get(this.snapshot.selectedId)
      : undefined;
    const selected = selectedIndex === undefined ? undefined : this.catalog[selectedIndex];
    if (!visible && selected?.category === category) this.selectSatellite(null);
    const focusedCategory = !visible && this.snapshot.focusedCategory === category
      ? null
      : this.snapshot.focusedCategory;
    this.update({
      categoryVisibility: {
        ...this.snapshot.categoryVisibility,
        [category]: visible,
      },
      focusedCategory,
      presentationMode: focusedCategory ? "category" : "overview",
    });
    this.refreshSemanticPresentation();
    this.updatePresentationStyles();
    this.requestShowcaseOrbits();
    this.applyFrame();
  }

  setQuality(quality: GraphicsQuality): void {
    if (quality === this.quality) return;
    this.quality = quality;
    this.rebuildSignals();
    if (this.snapshot.selectedId) {
      const index = this.indexById.get(this.snapshot.selectedId) ?? -1;
      this.worker?.postMessage({
        index: index >= 0 ? index : null,
        sampleCount: qualityProfiles[this.quality].orbitSampleCount,
        type: "select",
      } satisfies OrbitWorkerRequest);
    }
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (this.points) this.points.show = visible && !this.buildingSignals;
    if (this.semanticPoints) this.semanticPoints.show = visible;
    if (this.hoverPoints) this.hoverPoints.show = visible;
    if (this.labels) this.labels.show = visible;
    if (this.symbols) this.symbols.show = visible;
    if (this.orbitLines) this.orbitLines.show = visible && this.snapshot.orbitVisible;
    if (this.hoverOrbitLines) this.hoverOrbitLines.show = visible && this.snapshot.orbitVisible;
    if (this.groundTrackPrimitive) {
      this.groundTrackPrimitive.show = visible && this.snapshot.groundTrackVisible;
    }
    if (this.trailLines) this.trailLines.show = visible && this.snapshot.orbitVisible;
    if (this.directionLines) this.directionLines.show = visible && this.snapshot.orbitVisible;
    if (this.showcaseLines) this.showcaseLines.show = visible && this.snapshot.orbitVisible && this.snapshot.selectedId === null;
    if (this.selectionPoints) this.selectionPoints.show = visible;
    this.context?.requestRender();
  }

  setActive(active: boolean): void {
    this.workerActive = active;
    this.activityGate.set(active);
    if (active) this.context?.requestRender();
  }

  setTimeLensState(state: OrbitWorkerTimeLensState | null): void {
    this.propagationRevision += 1;
    this.selectedTimestampUnixMs = Number.NEGATIVE_INFINITY;
    this.selectedTimestampIso = null;
    this.timeLensState = state;
    this.timeLensAnchorRealUnixMs = Date.now();
    this.clearHover();
    this.worker?.postMessage({ state, anchorRealUnixMs: this.timeLensAnchorRealUnixMs, revision: this.propagationRevision, type: "set-time-lens" } satisfies OrbitWorkerRequest);
    this.requestShowcaseOrbits();
  }

  tick(): void {
    if (!this.snapshot.followSelected || !this.followTarget || !this.context) return;
    // The marker displays the current worker frame. Following a separately
    // smoothed (older) position makes a close target jump out of view on every
    // 1 Hz update. Bind to the very same displayed frame, without changing SGP4.
    const { camera, globe } = this.context.scene;
    const position = camera.positionCartographic;
    const terrainHeight = position.height < 12_000 ? globe.getHeight(position) ?? 0 : 0;
    this.followFrame.update(camera, this.followTarget, Math.max(900, terrainHeight + 900));
  }

  unmount(): void {
    this.cancelSignalBuild();
    this.setFollowSelected(false);
    this.clearHover();
    this.stopWorker();
    this.clickHandler?.destroy();
    this.clickHandler = null;
    this.removeGroundTrack();
    if (this.context) {
      const primitives = this.context.scene.primitives;
      for (const primitive of [
        this.points,
        this.semanticPoints,
        this.hoverPoints,
        this.labels,
        this.symbols,
        this.orbitLines,
        this.hoverOrbitLines,
        this.trailLines,
        this.directionLines,
        this.showcaseLines,
        this.selectionPoints,
      ]) {
        if (primitive) primitives.remove(primitive);
      }
    }
    this.cameraChangeListener?.();
    this.cameraChangeListener = null;
    this.context = null;
    this.points = null;
    this.semanticPoints = null;
    this.hoverPoints = null;
    this.labels = null;
    this.symbols = null;
    this.orbitLines = null;
    this.hoverOrbitLines = null;
    this.trailLines = null;
    this.directionLines = null;
    this.showcaseLines = null;
    this.selectionPoints = null;
    this.renderedIndices = [];
    this.renderedPoints = [];
    this.semanticIndices = [];
    this.semanticPrimitives = [];
    this.symbolIndices = [];
    this.symbolLabels = [];
    this.showcaseIndices = [];
    this.listeners.clear();
  }

  private rebuildSignals(): void {
    if (!this.points) return;
    this.cancelSignalBuild();
    this.points.removeAll();
    this.points.show = false;
    this.renderedIndices = [];
    this.renderedPoints = [];
    const presentation = selectSatellitePresentation(
      this.catalog,
      this.quality,
      ALL_CATEGORIES_VISIBLE,
      null,
    );
    const allVisible = Object.values(this.snapshot.categoryVisibility).every(Boolean);
    this.refreshSemanticPresentation(allVisible && !this.snapshot.focusedCategory ? presentation : undefined);
    if (this.latestPositions && this.latestErrors) this.applyFrame();
    this.update({ renderedCount: 0, signalCount: 0 });
    this.updateRenderTelemetry();
    const generation = this.signalBuildGeneration;
    let next = 0;
    this.buildingSignals = true;
    const build = () => {
      this.signalBuildFrame = null;
      if (generation !== this.signalBuildGeneration || !this.points) return;
      const deadline = performance.now() + SIGNAL_BATCH_BUDGET_MS;
      let built = 0;
      while (next < presentation.signalIndices.length && built < SIGNAL_BATCH_LIMIT &&
        (built === 0 || performance.now() < deadline)) {
        const catalogIndex = presentation.signalIndices[next++]!;
        const satellite = this.catalog[catalogIndex]!;
        const category = satellite.category;
        const point = this.points.add({
          color: CATEGORY_COLORS[category].withAlpha(signalAlpha(category, this.snapshot.focusedCategory)),
          distanceDisplayCondition: new DistanceDisplayCondition(0, maximumDisplayDistance(category)),
          id: { kind: "satellite", satelliteId: satellite.id } satisfies SatellitePickId,
          outlineWidth: 0,
          pixelSize: signalSize(category),
          position: Cartesian3.ZERO,
          scaleByDistance: new NearFarScalar(400_000, 1.4, 40_000_000, 0.58),
          show: false,
          translucencyByDistance: new NearFarScalar(400_000, 0.95, 40_000_000, 0.22),
        });
        this.renderedIndices.push(catalogIndex);
        this.renderedPoints.push(point);
        this.applyPositionToPoint(catalogIndex, point, true);
        built += 1;
      }
      if (next < presentation.signalIndices.length) {
        this.signalBuildFrame = requestAnimationFrame(build);
        return;
      }
      this.buildingSignals = false;
      this.points.show = this.visible;
      this.update({ renderedCount: this.renderedPoints.length, signalCount: this.renderedPoints.length });
      this.updateRenderTelemetry();
      this.context?.requestRender();
    };
    this.signalBuildFrame = requestAnimationFrame(build);
  }

  private cancelSignalBuild(): void {
    this.signalBuildGeneration += 1;
    if (this.signalBuildFrame !== null) cancelAnimationFrame(this.signalBuildFrame);
    this.signalBuildFrame = null;
    this.buildingSignals = false;
  }

  private refreshSemanticPresentation(existing?: SatellitePresentationSelection): void {
    if (!this.semanticPoints || !this.symbols) return;
    const presentation = existing ?? selectSatellitePresentation(
      this.catalog,
      this.quality,
      this.snapshot.categoryVisibility,
      this.snapshot.focusedCategory,
    );
    this.semanticIndices = presentation.semanticIndices;
    this.showcaseIndices = presentation.contextOrbitIndices.filter(
      (index) => this.catalog[index]?.id !== this.snapshot.selectedId,
    );
    this.semanticPoints.removeAll();
    this.semanticPrimitives = this.semanticIndices.map((catalogIndex) => {
      const satellite = this.catalog[catalogIndex];
      const category = satellite?.category ?? "other";
      return this.semanticPoints!.add({
        color: CATEGORY_COLORS[category].withAlpha(0.88),
        distanceDisplayCondition: new DistanceDisplayCondition(
          0,
          maximumDisplayDistance(category),
        ),
        id: {
          kind: "satellite",
          satelliteId: satellite?.id ?? "",
        } satisfies SatellitePickId,
        outlineColor: Color.WHITE.withAlpha(category === "station" ? 0.72 : 0.48),
        outlineWidth: category === "station" ? 2 : 0.7,
        pixelSize: semanticSize(category),
        position: Cartesian3.ZERO,
        scaleByDistance: new NearFarScalar(350_000, 1.3, 50_000_000, 0.65),
        show: false,
        translucencyByDistance: new NearFarScalar(350_000, 1, 50_000_000, 0.38),
      });
    });
    this.rebuildSymbols();
    this.update({ semanticMarkerCount: this.semanticPrimitives.length });
    this.updateRenderTelemetry();
  }

  private rebuildSymbols(): void {
    if (!this.symbols) return;
    this.symbols.removeAll();
    const limit = qualityProfiles[this.quality].labelLimit;
    this.symbolIndices = this.semanticIndices.filter((index) => {
      const category = this.catalog[index]?.category;
      return category === "station" || category === "rocket-body";
    }).slice(0, limit);
    this.symbolLabels = this.symbolIndices.map((catalogIndex) => {
      const satellite = this.catalog[catalogIndex]!;
      const color = CATEGORY_COLORS[satellite.category];
      return this.symbols!.add({
        distanceDisplayCondition: new DistanceDisplayCondition(0, 80_000_000),
        fillColor: Color.WHITE,
        font: satellite.category === "station"
          ? "700 15px 'Segoe UI Symbol', sans-serif"
          : "700 11px 'Segoe UI Symbol', sans-serif",
        id: { kind: "satellite", satelliteId: satellite.id } satisfies SatellitePickId,
        outlineColor: color,
        outlineWidth: 3,
        pixelOffset: new Cartesian2(0, -7),
        position: Cartesian3.ZERO,
        scaleByDistance: new NearFarScalar(500_000, 1.2, 80_000_000, 0.68),
        show: false,
        style: LabelStyle.FILL_AND_OUTLINE,
        text: satellite.category === "station" ? "✦" : "▲",
        translucencyByDistance: new NearFarScalar(500_000, 1, 80_000_000, 0.45),
      });
    });
    this.symbols.show = this.visible;
  }

  private startWorker(): void {
    this.stopWorker();
    if (!this.context || this.catalog.length === 0) return;
    this.update({ status: "loading" });
    const worker = new Worker(
      new URL("../worker/orbit.worker.ts", import.meta.url),
      { name: "orbital-vision-sgp4", type: "module" },
    );
    worker.onmessage = (event: MessageEvent<OrbitWorkerResponse>) => {
      this.handleWorkerMessage(event.data);
    };
    worker.onerror = () => this.update({ status: "error" });
    this.worker = worker;
    worker.postMessage({
      records: this.catalog.map((satellite) => satellite.omm),
      type: "initialize",
    } satisfies OrbitWorkerRequest);
    worker.postMessage({
      active: this.workerActive,
      type: "set-active",
    } satisfies OrbitWorkerRequest);
    worker.postMessage({
      state: this.timeLensState ? {
        ...this.timeLensState,
        timestampUnixMs: JulianDate.toDate(this.context.clock.currentTime).getTime(),
      } : null,
      anchorRealUnixMs: Date.now(),
      revision: this.propagationRevision,
      type: "set-time-lens",
    } satisfies OrbitWorkerRequest);
  }

  private stopWorker(): void {
    this.activityGate.cancel();
    this.worker?.postMessage({ type: "dispose" } satisfies OrbitWorkerRequest);
    this.worker?.terminate();
    this.worker = null;
  }

  private handleWorkerMessage(message: OrbitWorkerResponse): void {
    if (message.type !== "ready" && message.type !== "error"
      && (message.revision ?? 0) !== this.propagationRevision) return;
    if (message.type === "selected-frame") {
      this.applySelectedFrame(message);
      return;
    }
    if (message.type === "error") {
      this.update({ status: "error" });
      return;
    }
    if (message.type === "ready") {
      this.update({ status: "ready", totalCount: message.count });
      const selectedIndex = this.snapshot.selectedId
        ? this.indexById.get(this.snapshot.selectedId)
        : undefined;
      if (selectedIndex !== undefined) {
        this.worker?.postMessage({
          index: selectedIndex,
          sampleCount: qualityProfiles[this.quality].orbitSampleCount,
          type: "select",
        } satisfies OrbitWorkerRequest);
      }
      this.requestShowcaseOrbits();
      return;
    }
    if (message.type === "showcase-orbits") {
      this.applyShowcaseOrbits(message.orbits);
      return;
    }
    if (message.type === "preview-orbit") {
      this.applyPreviewOrbit(message.index, message.orbitPositionsMeters, message.referenceTimestampUnixMs);
      return;
    }
    if (message.type === "orbit") {
      this.applyOrbit(
        message.index,
        message.orbitPositionsMeters,
        message.groundTrackPositionsMeters,
        message.referenceTimestampUnixMs,
      );
      return;
    }
    // A bulk result must not rewind the more recent, independently tracked object.
    const selectedIndex = this.snapshot.selectedId ? this.indexById.get(this.snapshot.selectedId) : undefined;
    if (selectedIndex !== undefined && this.latestPositions && this.latestTelemetry && this.latestErrors
      && message.timestampUnixMs < this.selectedTimestampUnixMs) {
      const offset = selectedIndex * 3;
      message.positionsMeters.set(this.latestPositions.subarray(offset, offset + 3), offset);
      message.errors[selectedIndex] = this.latestErrors[selectedIndex]!;
      message.telemetry.set(this.latestTelemetry.subarray(selectedIndex * 2, selectedIndex * 2 + 2), selectedIndex * 2);
    } else if (selectedIndex !== undefined) {
      this.selectedTimestampUnixMs = message.timestampUnixMs;
      this.selectedTimestampIso = new Date(message.timestampUnixMs).toISOString();
    }
    this.latestErrors = message.errors;
    this.latestPositions = message.positionsMeters;
    this.latestTelemetry = message.telemetry;
    this.update({
      lastUpdatedAt: new Date(message.timestampUnixMs).toISOString(),
      status: "ready",
      validCount: message.validCount,
    });
    this.updateOrbitReferenceFrames();
    this.applyFrame();
  }

  private applySelectedFrame(message: Extract<OrbitWorkerResponse, { type: "selected-frame" }>): void {
    if (!this.workerActive || this.catalog[message.index]?.id !== this.snapshot.selectedId
      || !this.latestPositions || !this.latestErrors || !this.latestTelemetry
      || message.timestampUnixMs < this.selectedTimestampUnixMs) return;
    this.selectedTimestampUnixMs = message.timestampUnixMs;
    this.selectedTimestampIso = new Date(message.timestampUnixMs).toISOString();
    this.updateOrbitReferenceFrames();
    if (!message.positionMeters || !message.positionMeters.every(Number.isFinite)) {
      this.latestErrors[message.index] = 1;
      this.setFollowSelected(false);
      this.update({ selectedTelemetry: null });
      this.refreshSelectionVisuals();
      this.context?.requestRender();
      return;
    }
    this.latestPositions.set(message.positionMeters, message.index * 3);
    this.latestErrors[message.index] = 0;
    this.latestTelemetry.set([message.altitudeKm, message.velocityKmPerSecond], message.index * 2);
    const signalIndex = this.renderedIndices.indexOf(message.index);
    this.applyPositionToPoint(message.index, this.renderedPoints[signalIndex], true);
    const semanticIndex = this.semanticIndices.indexOf(message.index);
    this.applyPositionToPoint(message.index, this.semanticPrimitives[semanticIndex], true);
    const symbol = this.symbolLabels[this.symbolIndices.indexOf(message.index)];
    if (symbol) symbol.position = Cartesian3.fromArray(message.positionMeters, 0, this.positionScratch);
    this.refreshSelectionVisuals();
    if (this.snapshot.followSelected) {
      this.followTarget = Cartesian3.fromArray(message.positionMeters, 0, this.followTarget ?? new Cartesian3());
    }
    this.context?.requestRender();
  }

  private applyFrame(): void {
    if (!this.latestPositions || !this.latestErrors) return;
    for (let index = 0; index < this.renderedIndices.length; index += 1) {
      this.applyPositionToPoint(
        this.renderedIndices[index],
        this.renderedPoints[index],
        true,
      );
    }
    for (let index = 0; index < this.semanticIndices.length; index += 1) {
      this.applyPositionToPoint(
        this.semanticIndices[index],
        this.semanticPrimitives[index],
        true,
      );
    }
    for (let index = 0; index < this.symbolIndices.length; index += 1) {
      const catalogIndex = this.symbolIndices[index];
      const label = this.symbolLabels[index];
      if (catalogIndex === undefined || !label) continue;
      const position = this.updatePosition(catalogIndex, this.positionScratch);
      const satellite = this.catalog[catalogIndex];
      label.show = Boolean(
        position && satellite && this.visible &&
        this.snapshot.categoryVisibility[satellite.category] &&
        (this.visualTier !== "global" || satellite.category === "station"),
      );
      if (position) label.position = position;
    }
    this.refreshSelectionVisuals();
    this.refreshHoverVisuals();
    const selected = this.selectedPosition();
    if (selected && this.snapshot.followSelected) {
      this.followTarget = Cartesian3.clone(
        selected,
        this.followTarget ?? new Cartesian3(),
      );
    } else if (!selected) {
      // An invalid propagation is not a stationary target. Keep the last view,
      // but stop following instead of carrying a stale frame indefinitely.
      this.setFollowSelected(false);
    }
    this.context?.requestRender();
  }

  private applyPositionToPoint(
    catalogIndex: number | undefined,
    point: PointPrimitive | undefined,
    tierVisible: boolean,
  ): void {
    if (catalogIndex === undefined || !point) return;
    const satellite = this.catalog[catalogIndex];
    const position = this.updatePosition(catalogIndex, this.positionScratch);
    point.show = Boolean(
      position && satellite && tierVisible && this.visible &&
      this.snapshot.categoryVisibility[satellite.category],
    );
    if (position) point.position = position;
  }

  private refreshSelectionVisuals(): void {
    const selectedId = this.snapshot.selectedId;
    if (!selectedId || !this.labels || !this.selectionPoints) {
      if (this.selectionVisualId !== null) {
        this.labels?.removeAll();
        this.selectionPoints?.removeAll();
        this.selectionVisualId = null;
        this.selectedCore = null;
        this.selectedRing = null;
        this.selectedLabel = null;
      }
      return;
    }
    const index = this.indexById.get(selectedId) ?? -1;
    const satellite = this.catalog[index];
    const position = index >= 0 ? this.positionForIndex(index) : null;
    if (!satellite || !position) {
      this.labels.show = false;
      this.selectionPoints.show = false;
      this.update({ selectedTelemetry: null });
      return;
    }
    this.labels.show = this.visible;
    this.selectionPoints.show = this.visible;
    if (this.selectionVisualId !== selectedId) {
      this.labels.removeAll();
      this.selectionPoints.removeAll();
      const color = CATEGORY_COLORS[satellite.category];
      this.selectionPulseBase = satellite.category === "station" ? 30 : 26;
      this.selectedRing = this.selectionPoints.add({
        color: color.withAlpha(0.2),
        id: { kind: "satellite", satelliteId: selectedId } satisfies SatellitePickId,
        pixelSize: this.selectionPulseBase,
        position,
        scaleByDistance: new NearFarScalar(400_000, 1.25, 90_000_000, 0.86),
      });
      this.selectedCore = this.selectionPoints.add({
        color: Color.WHITE,
        id: { kind: "satellite", satelliteId: selectedId } satisfies SatellitePickId,
        outlineColor: color,
        outlineWidth: 3.5,
        pixelSize: satellite.category === "station" ? 15 : 12,
        position,
        scaleByDistance: new NearFarScalar(400_000, 1.25, 90_000_000, 0.94),
      });
      this.selectedLabel = this.labels.add({
        backgroundColor: Color.fromCssColorString("#07111f").withAlpha(0.9),
        distanceDisplayCondition: new DistanceDisplayCondition(0, 100_000_000),
        fillColor: Color.WHITE,
        font: "600 13px 'Segoe UI Variable', sans-serif",
        horizontalOrigin: HorizontalOrigin.CENTER,
        pixelOffset: new Cartesian2(0, -19),
        position,
        scaleByDistance: new NearFarScalar(1_000_000, 1.12, 80_000_000, 0.72),
        showBackground: true,
        text: satellite.name,
        verticalOrigin: VerticalOrigin.BOTTOM,
      });
      this.selectionVisualId = selectedId;
      this.updateRenderTelemetry();
    }
    if (this.selectedRing) this.selectedRing.position = position;
    if (this.selectedCore) this.selectedCore.position = position;
    if (this.selectedLabel) this.selectedLabel.position = position;
    this.updateSelectedTelemetry(index);
    this.updateSelectedOcclusion(position);
  }

  private refreshHoverVisuals(): void {
    const hoveredId = this.snapshot.selectedId ? null : this.snapshot.hoveredId;
    if (!this.hoverPoints) return;
    if (!hoveredId) {
      if (this.hoverVisualId !== null) {
        this.hoverPoints.removeAll();
        this.hoverVisualId = null;
      }
      return;
    }
    const index = this.indexById.get(hoveredId) ?? -1;
    const satellite = this.catalog[index];
    const position = index >= 0 ? this.positionForIndex(index) : null;
    if (!satellite || !position) return;
    if (this.hoverVisualId !== hoveredId) {
      this.hoverPoints.removeAll();
      const color = CATEGORY_COLORS[satellite.category];
      this.hoverPoints.add({
        color: color.withAlpha(0.2),
        id: { kind: "satellite", satelliteId: hoveredId } satisfies SatellitePickId,
        pixelSize: 18,
        position,
      });
      this.hoverPoints.add({
        color: Color.WHITE.withAlpha(0.96),
        id: { kind: "satellite", satelliteId: hoveredId } satisfies SatellitePickId,
        outlineColor: color,
        outlineWidth: 2.5,
        pixelSize: 8,
        position,
      });
      this.hoverVisualId = hoveredId;
    } else {
      for (let pointIndex = 0; pointIndex < this.hoverPoints.length; pointIndex += 1) {
        const point = this.hoverPoints.get(pointIndex);
        point.position = position;
      }
    }
  }

  private handleCameraChange = (): void => {
    if (!this.context) return;
    this.lastCameraChangeAt = performance.now();
    const nextTier = resolveVisualTier(
      Cartesian3.magnitude(this.context.scene.camera.positionWC),
      this.visualTier,
    );
    if (nextTier !== this.visualTier) {
      this.visualTier = nextTier;
      this.updatePresentationStyles();
      this.applyFrame();
    }
    const selected = this.selectedPosition();
    if (selected) this.updateSelectedOcclusion(selected);
    this.context.requestRender();
  };

  private updatePresentationStyles(): void {
    const focused = this.snapshot.focusedCategory;
    for (let index = 0; index < this.renderedIndices.length; index += 1) {
      const satellite = this.catalog[this.renderedIndices[index] ?? -1];
      const point = this.renderedPoints[index];
      if (!satellite || !point) continue;
      point.color = CATEGORY_COLORS[satellite.category].withAlpha(
        signalAlpha(satellite.category, focused),
      );
      point.pixelSize = signalSize(satellite.category);
      point.show = this.visible && this.snapshot.categoryVisibility[satellite.category];
    }
    for (let index = 0; index < this.semanticIndices.length; index += 1) {
      const satellite = this.catalog[this.semanticIndices[index] ?? -1];
      const point = this.semanticPrimitives[index];
      if (!satellite || !point) continue;
      point.show = this.visible && this.snapshot.categoryVisibility[satellite.category];
    }
    this.context?.requestRender();
    this.updateRenderTelemetry();
  }

  private updateSelectedTelemetry(index: number): void {
    const telemetry = this.telemetryForIndex(index);
    if (telemetry !== this.snapshot.selectedTelemetry) {
      this.update({ selectedTelemetry: telemetry });
    }
  }

  private updateSelectedOcclusion(position: Cartesian3): void {
    if (!this.context) return;
    const occluder = new Occluder(
      new BoundingSphere(Cartesian3.ZERO, Ellipsoid.WGS84.maximumRadius),
      this.context.scene.camera.positionWC,
    );
    const selectedOccluded = !occluder.isPointVisible(position);
    if (selectedOccluded !== this.snapshot.selectedOccluded) {
      this.update({ selectedOccluded });
    }
  }

  private applyOrbit(
    index: number,
    orbitCoordinates: Float64Array,
    groundTrackCoordinates: Float64Array,
    referenceTimestampUnixMs: number,
  ): void {
    const selectedId = this.snapshot.selectedId;
    if (!selectedId || this.catalog[index]?.id !== selectedId || !this.orbitLines) return;
    const segments = splitOrbitPositions(orbitCoordinates);
    const groundSegments = splitOrbitPositions(groundTrackCoordinates);
    this.orbitLines.removeAll();
    this.trailLines?.removeAll();
    this.directionLines?.removeAll();
    this.removeGroundTrack();
    this.orbitReferenceUnixMs = referenceTimestampUnixMs;
    const color = CATEGORY_COLORS[this.catalog[index]?.category ?? "other"];
    for (const segment of segments) {
      this.orbitLines.add({
        material: Material.fromType("PolylineGlow", {
          color: color.withAlpha(0.82),
          glowPower: 0.16,
        }),
        positions: segment.positions,
        width: 1.35,
      });
    }
    const center = Math.floor(orbitCoordinates.length / 6);
    const centerSegment = segments.find((segment) => center >= segment.firstSampleIndex &&
      center < segment.firstSampleIndex + segment.positions.length);
    if (centerSegment) {
      const centerOffset = center - centerSegment.firstSampleIndex;
      const trailPositions = centerSegment.positions.slice(Math.max(0, centerOffset - 24), centerOffset + 1);
      if (trailPositions.length > 1 && this.trailLines) {
        this.trailLines.add({
          material: Material.fromType("Color", { color: color.withAlpha(0.46) }),
          positions: trailPositions,
          width: 2.15,
        });
      }
      const directionPositions = centerSegment.positions.slice(centerOffset, centerOffset + 6);
      if (directionPositions.length > 1 && this.directionLines) {
        this.directionLines.add({
          material: Material.fromType("PolylineArrow", { color: Color.WHITE.withAlpha(0.74) }),
          positions: directionPositions,
          width: 4.2,
        });
      }
    }
    if (groundSegments.length > 0) this.createGroundTrack(groundSegments.map((segment) => segment.positions));
    this.updateOrbitReferenceFrames();
    this.orbitLines.show = this.visible && this.snapshot.orbitVisible;
    if (this.trailLines) this.trailLines.show = this.visible && this.snapshot.orbitVisible;
    if (this.directionLines) this.directionLines.show = this.visible && this.snapshot.orbitVisible;
    this.context?.requestRender();
  }

  private createGroundTrack(segments: Cartesian3[][]): void {
    if (!this.context) return;
    this.groundTrackPrimitive = new GroundPolylinePrimitive({
      allowPicking: false,
      appearance: new PolylineMaterialAppearance({
        material: Material.fromType("PolylineDash", {
          color: Color.fromCssColorString("#7ce7ff").withAlpha(0.5),
          dashLength: 20,
        }),
      }),
      geometryInstances: segments.map((positions) => new GeometryInstance({
        geometry: new GroundPolylineGeometry({
          granularity: 20_000,
          positions,
          width: 1.2,
        }),
      })),
      show: this.visible && this.snapshot.groundTrackVisible,
    });
    this.context.scene.groundPrimitives.add(this.groundTrackPrimitive);
  }

  private removeGroundTrack(): void {
    if (this.context && this.groundTrackPrimitive) {
      this.context.scene.groundPrimitives.remove(this.groundTrackPrimitive);
    }
    this.groundTrackPrimitive = null;
  }

  private clearSelectedGeometry(): void {
    this.orbitLines?.removeAll();
    this.trailLines?.removeAll();
    this.directionLines?.removeAll();
    this.removeGroundTrack();
  }

  private requestShowcaseOrbits(): void {
    if (!this.worker) return;
    if (this.showcaseIndices.length === 0 || !this.snapshot.orbitVisible) {
      this.showcaseLines?.removeAll();
      this.update({ showcaseOrbitCount: 0 });
      return;
    }
    this.worker.postMessage({
      indices: this.showcaseIndices,
      sampleCount: qualityProfiles[this.quality].orbitSampleCount,
      type: "showcase",
    } satisfies OrbitWorkerRequest);
  }

  private applyShowcaseOrbits(
    orbits: Array<{
      index: number;
      orbitPositionsMeters: Float64Array;
      referenceTimestampUnixMs: number;
    }>,
  ): void {
    if (!this.showcaseLines) return;
    this.showcaseLines.removeAll();
    this.showcaseReferenceUnixMs = null;
    let rendered = 0;
    for (const orbit of orbits) {
      const satellite = this.catalog[orbit.index];
      if (!satellite || !this.snapshot.categoryVisibility[satellite.category]) continue;
      const segments = splitOrbitPositions(orbit.orbitPositionsMeters);
      if (segments.length === 0) continue;
      this.showcaseReferenceUnixMs ??= orbit.referenceTimestampUnixMs;
      const rotation = Matrix3.fromRotationZ(
        orbitReferenceRotation(orbit.referenceTimestampUnixMs, this.showcaseReferenceUnixMs),
        this.rotationScratch,
      );
      const color = CATEGORY_COLORS[satellite.category];
      for (const segment of segments) {
        for (const position of segment.positions) Matrix3.multiplyByVector(rotation, position, position);
        this.showcaseLines.add({
          material: Material.fromType("Color", {
            color: color.withAlpha(satellite.category === "station" ? 0.34 : 0.18),
          }),
          positions: segment.positions,
          width: satellite.category === "station" ? 1.1 : 0.85,
        });
      }
      rendered += 1;
    }
    this.updateOrbitReferenceFrames();
    this.showcaseLines.show = this.visible && this.snapshot.orbitVisible && this.snapshot.selectedId === null;
    this.update({ showcaseOrbitCount: rendered });
    this.updateRenderTelemetry();
    this.context?.requestRender();
  }

  private applyPreviewOrbit(index: number, coordinates: Float64Array, referenceTimestampUnixMs: number): void {
    const hoveredId = this.snapshot.hoveredId;
    const satellite = this.catalog[index];
    if (!hoveredId || satellite?.id !== hoveredId || this.snapshot.selectedId || !this.hoverOrbitLines) {
      return;
    }
    const segments = splitOrbitPositions(coordinates);
    this.hoverOrbitLines.removeAll();
    this.previewReferenceUnixMs = referenceTimestampUnixMs;
    for (const segment of segments) {
      this.hoverOrbitLines.add({
        material: Material.fromType("Color", {
          color: CATEGORY_COLORS[satellite.category].withAlpha(0.55),
        }),
        positions: segment.positions,
        width: 1.6,
      });
    }
    this.updateOrbitReferenceFrames();
    this.hoverOrbitLines.show = this.visible && this.snapshot.orbitVisible;
    this.context?.requestRender();
  }

  private updateOrbitReferenceFrames(): void {
    const bulkTime = this.snapshot.lastUpdatedAt ? Date.parse(this.snapshot.lastUpdatedAt) : Number.NaN;
    const selectedTime = Number.isFinite(this.selectedTimestampUnixMs) ? this.selectedTimestampUnixMs : bulkTime;
    const rotate = (collection: PolylineCollection | null, reference: number | null, target: number) => {
      if (!collection || reference === null || !Number.isFinite(target)) return;
      Matrix3.fromRotationZ(orbitReferenceRotation(reference, target), this.rotationScratch);
      Matrix4.fromRotationTranslation(this.rotationScratch, Cartesian3.ZERO, collection.modelMatrix);
    };
    rotate(this.orbitLines, this.orbitReferenceUnixMs, selectedTime);
    rotate(this.trailLines, this.orbitReferenceUnixMs, selectedTime);
    rotate(this.directionLines, this.orbitReferenceUnixMs, selectedTime);
    rotate(this.hoverOrbitLines, this.previewReferenceUnixMs, bulkTime);
    rotate(this.showcaseLines, this.showcaseReferenceUnixMs, bulkTime);
  }

  private handlePick(position: Cartesian2): void {
    const picked = this.context?.scene.pick(position) as { id?: unknown } | undefined;
    const pickedId = picked?.id;
    if (!isSatellitePickId(pickedId)) return;
    this.selectSatellite(pickedId.satelliteId);
    this.focusSelected();
  }

  private handleHover(position: Cartesian2): void {
    if (!this.visible || !this.workerActive || this.cameraInMotion || this.snapshot.selectedId) return;
    const now = performance.now();
    if (now - this.lastCameraChangeAt < HOVER_AFTER_CAMERA_SETTLE_MS) {
      if (this.snapshot.hoveredId !== null) this.clearHover();
      return;
    }
    if (now - this.lastHoverAt < HOVER_PICK_INTERVAL_MS) return;
    this.lastHoverAt = now;
    const picked = this.context?.scene.pick(position) as { id?: unknown } | undefined;
    const pickedId = picked?.id;
    if (!isSatellitePickId(pickedId)) {
      if (this.snapshot.hoveredId !== null) this.clearHover();
      return;
    }
    const index = this.indexById.get(pickedId.satelliteId) ?? -1;
    const hoverChanged = this.snapshot.hoveredId !== pickedId.satelliteId;
    this.update({
      hoverScreenPosition: { x: position.x, y: position.y },
      hoveredId: pickedId.satelliteId,
      hoveredTelemetry: index >= 0 ? this.telemetryForIndex(index) : null,
    });
    this.refreshHoverVisuals();
    if (hoverChanged && index >= 0) this.scheduleHoverOrbit(index);
  }

  private scheduleHoverOrbit(index: number): void {
    this.clearHoverOrbit();
    if (this.snapshot.selectedId !== null || !this.snapshot.orbitVisible) return;
    this.hoverOrbitTimer = setTimeout(() => {
      this.hoverOrbitTimer = null;
      this.worker?.postMessage({ index, type: "preview" } satisfies OrbitWorkerRequest);
    }, 120);
  }

  private clearHover(): void {
    this.clearHoverOrbit();
    this.hoverPoints?.removeAll();
    this.hoverVisualId = null;
    if (this.snapshot.hoveredId !== null) {
      this.update({
        hoverScreenPosition: null,
        hoveredId: null,
        hoveredTelemetry: null,
      });
    }
  }

  private clearHoverOrbit(): void {
    if (this.hoverOrbitTimer !== null) {
      clearTimeout(this.hoverOrbitTimer);
      this.hoverOrbitTimer = null;
    }
    this.hoverOrbitLines?.removeAll();
    this.context?.requestRender();
  }

  private selectedPosition(): Cartesian3 | null {
    const selectedId = this.snapshot.selectedId;
    if (!selectedId) return null;
    const index = this.indexById.get(selectedId) ?? -1;
    return index >= 0 ? this.positionForIndex(index) : null;
  }

  private positionForIndex(index: number): Cartesian3 | null {
    if (!this.latestPositions || this.latestErrors?.[index] !== 0) return null;
    const offset = index * 3;
    const x = this.latestPositions[offset];
    const y = this.latestPositions[offset + 1];
    const z = this.latestPositions[offset + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
    return Cartesian3.fromElements(x!, y!, z!);
  }

  private updatePosition(index: number, destination: Cartesian3): Cartesian3 | null {
    if (!this.latestPositions || this.latestErrors?.[index] !== 0) return null;
    const offset = index * 3;
    const x = this.latestPositions[offset];
    const y = this.latestPositions[offset + 1];
    const z = this.latestPositions[offset + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
    return Cartesian3.fromElements(x!, y!, z!, destination);
  }

  private telemetryForIndex(index: number): SatelliteTelemetry | null {
    if (!this.latestTelemetry) return null;
    const cartesian = this.positionForIndex(index);
    if (!cartesian) return null;
    const telemetryOffset = index * 2;
    const cartographic = this.context?.scene.globe.ellipsoid.cartesianToCartographic(cartesian);
    return {
      altitudeKm: this.latestTelemetry[telemetryOffset] ?? Number.NaN,
      latitudeDegrees: cartographic ? cartographic.latitude * (180 / Math.PI) : null,
      longitudeDegrees: cartographic ? cartographic.longitude * (180 / Math.PI) : null,
      timestampIso: this.catalog[index]?.id === this.snapshot.selectedId && this.selectedTimestampIso
        ? this.selectedTimestampIso : this.snapshot.lastUpdatedAt ?? new Date().toISOString(),
      velocityKmPerSecond: this.latestTelemetry[telemetryOffset + 1] ?? Number.NaN,
    };
  }

  private update(patch: Partial<SatelliteLayerSnapshot>): void {
    const keys = Object.keys(patch) as Array<keyof SatelliteLayerSnapshot>;
    if (
      keys.length === 0 ||
      keys.every((key) => Object.is(this.snapshot[key], patch[key]))
    ) {
      return;
    }
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }

  private updateRenderTelemetry(): void {
    const primitiveCount =
      (this.points?.length ?? 0) +
      (this.semanticPoints?.length ?? 0) +
      (this.symbols?.length ?? 0) +
      (this.hoverPoints?.length ?? 0) +
      (this.selectionPoints?.length ?? 0) +
      (this.labels?.length ?? 0) +
      (this.orbitLines?.length ?? 0) +
      (this.hoverOrbitLines?.length ?? 0) +
      (this.trailLines?.length ?? 0) +
      (this.directionLines?.length ?? 0) +
      (this.showcaseLines?.length ?? 0) +
      (this.groundTrackPrimitive ? 1 : 0);
    if (primitiveCount !== this.snapshot.primitiveCount) {
      this.update({ primitiveCount });
    }
  }
}

function isSatellitePickId(value: unknown): value is SatellitePickId {
  return typeof value === "object" && value !== null &&
    "kind" in value && value.kind === "satellite" &&
    "satelliteId" in value && typeof value.satelliteId === "string";
}

function signalSize(category: SatelliteCategory): number {
  if (category === "station") return 1.9;
  if (category === "navigation" || category === "weather" || category === "science") return 1.55;
  if (category === "rocket-body") return 1.35;
  if (category === "debris") return 0.82;
  if (category === "starlink" || category === "other") return 0.96;
  return 1.12;
}

function semanticSize(category: SatelliteCategory): number {
  if (category === "station") return 7;
  if (category === "navigation" || category === "weather" || category === "science") return 4.8;
  if (category === "rocket-body") return 5.2;
  if (category === "debris") return 3;
  return 3.6;
}

function signalAlpha(
  category: SatelliteCategory,
  focusedCategory: SatelliteCategory | null,
): number {
  if (focusedCategory) return category === focusedCategory ? 0.82 : 0.06;
  if (category === "station") return 0.82;
  if (category === "debris") return 0.3;
  if (category === "starlink" || category === "other") return 0.34;
  return 0.52;
}

function maximumDisplayDistance(category: SatelliteCategory): number {
  if (category === "station" || category === "rocket-body") return 220_000_000;
  if (category === "navigation" || category === "weather" || category === "science") {
    return 150_000_000;
  }
  if (category === "debris") return 58_000_000;
  return 105_000_000;
}
