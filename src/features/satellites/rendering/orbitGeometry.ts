import { Cartesian3 } from "cesium";
import { gstime } from "@satellite/propagation";

export interface OrbitSegment {
  firstSampleIndex: number;
  positions: Cartesian3[];
}

export function splitOrbitPositions(coordinates: Float64Array): OrbitSegment[] {
  const segments: OrbitSegment[] = [];
  let current: OrbitSegment | null = null;
  for (let offset = 0; offset + 2 < coordinates.length; offset += 3) {
    const x = coordinates[offset]!;
    const y = coordinates[offset + 1]!;
    const z = coordinates[offset + 2]!;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      current = null;
      continue;
    }
    if (!current) {
      current = { firstSampleIndex: offset / 3, positions: [] };
      segments.push(current);
    }
    current.positions.push(Cartesian3.fromElements(x, y, z));
  }
  return segments.filter((segment) => segment.positions.length > 1);
}

export function orbitReferenceRotation(referenceUnixMs: number, targetUnixMs: number): number {
  return gstime(new Date(referenceUnixMs)) - gstime(new Date(targetUnixMs));
}
