import type { SatelliteRecord } from "./satellite";

export type OrbitalRegime = "leo" | "meo" | "nearGeo" | "gso" | "heo" | "other" | "unknown";

export interface OrbitalClassification {
  molniyaCandidate: boolean;
  polar: boolean;
  regime: OrbitalRegime;
}

export function classifyOrbitalRegime(
  satellite: Pick<SatelliteRecord, "eccentricity" | "inclinationDegrees" | "meanMotionRevolutionsPerDay">,
): OrbitalClassification {
  const { eccentricity, inclinationDegrees, meanMotionRevolutionsPerDay } = satellite;
  const unknown: OrbitalClassification = { molniyaCandidate: false, polar: false, regime: "unknown" };
  if (![eccentricity, inclinationDegrees, meanMotionRevolutionsPerDay].every(Number.isFinite) ||
      eccentricity < 0 || eccentricity >= 1 || inclinationDegrees < 0 || inclinationDegrees > 180 ||
      meanMotionRevolutionsPerDay <= 0) return unknown;
  const periodMinutes = 1_440 / meanMotionRevolutionsPerDay;
  const radiansPerSecond = meanMotionRevolutionsPerDay * 2 * Math.PI / 86_400;
  const semiMajorKm = Math.cbrt(398_600.4418 / (radiansPerSecond * radiansPerSecond));
  const perigeeKm = semiMajorKm * (1 - eccentricity) - 6_378.137;
  const apogeeKm = semiMajorKm * (1 + eccentricity) - 6_378.137;
  if (!Number.isFinite(perigeeKm) || !Number.isFinite(apogeeKm) || perigeeKm < 0) return unknown;
  const synchronous = Math.abs(periodMinutes - 1_436.068) <= 14.36068;
  const polar = Math.abs(inclinationDegrees - 90) <= 10;
  const molniyaCandidate = Math.abs(periodMinutes - 718.034) <= 20 &&
    Math.abs(inclinationDegrees - 63.4) <= 3 && eccentricity >= 0.5;
  let regime: OrbitalRegime;
  if (synchronous && eccentricity <= 0.01 && inclinationDegrees <= 5) regime = "nearGeo";
  else if (synchronous) regime = "gso";
  else if (eccentricity >= 0.25 && apogeeKm >= 2_000) regime = "heo";
  else if (apogeeKm < 2_000) regime = "leo";
  else if (perigeeKm >= 2_000 && apogeeKm < 35_786) regime = "meo";
  else regime = "other";
  return { molniyaCandidate, polar, regime };
}
