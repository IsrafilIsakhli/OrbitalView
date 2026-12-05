import { Cartesian3, Matrix3 } from "cesium";
import { eciToEcf } from "@satellite/transforms";
import { gstime } from "@satellite/propagation";
import { describe, expect, it } from "vitest";

import { orbitReferenceRotation, splitOrbitPositions } from "./orbitGeometry";

describe("orbit rendering geometry", () => {
  it("splits invalid samples without joining different sections or shifting sample indices", () => {
    const coordinates = new Float64Array([
      1, 2, 3, 4, 5, 6,
      NaN, NaN, NaN,
      7, 8, 9, 10, 11, 12,
      Infinity, 0, 0,
      13, 14, 15,
    ]);
    const segments = splitOrbitPositions(coordinates);
    expect(segments.map((segment) => segment.firstSampleIndex)).toEqual([0, 3]);
    expect(segments.map((segment) => segment.positions.map(({ x }) => x))).toEqual([[1, 4], [7, 10]]);
  });

  it("rotates a reference-epoch Earth-fixed orbit into the marker's Earth-fixed frame", () => {
    const reference = Date.UTC(2026, 1, 1, 0);
    const target = reference + 3 * 60 * 60_000;
    const inertial = { x: 6_900, y: -2_000, z: 800 };
    const from = eciToEcf(inertial, gstime(new Date(reference)));
    const expected = eciToEcf(inertial, gstime(new Date(target)));
    const rotation = Matrix3.fromRotationZ(orbitReferenceRotation(reference, target));
    const result = Matrix3.multiplyByVector(rotation, new Cartesian3(from.x, from.y, from.z), new Cartesian3());
    expect(result.x).toBeCloseTo(expected.x, 8);
    expect(result.y).toBeCloseTo(expected.y, 8);
    expect(result.z).toBeCloseTo(expected.z, 8);
  });
});
