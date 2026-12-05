import { describe, expect, it } from "vitest";

import { classifyOrbitalRegime } from "./orbitalRegime";

function elements(periodMinutes: number, eccentricity: number, inclinationDegrees: number) {
  return { eccentricity, inclinationDegrees, meanMotionRevolutionsPerDay: 1_440 / periodMinutes };
}

describe("approximate orbital regime", () => {
  it("distinguishes representative low, medium, and near-geostationary orbits", () => {
    expect(classifyOrbitalRegime(elements(92, 0.001, 51.6)).regime).toBe("leo");
    expect(classifyOrbitalRegime(elements(718, 0.01, 55)).regime).toBe("meo");
    expect(classifyOrbitalRegime(elements(1_436.068, 0.001, 0.1)).regime).toBe("nearGeo");
  });

  it("does not mistake inclined or eccentric synchronous orbits for geostationary", () => {
    expect(classifyOrbitalRegime(elements(1_436.068, 0.001, 30)).regime).toBe("gso");
    expect(classifyOrbitalRegime(elements(1_436.068, 0.1, 0)).regime).toBe("gso");
  });

  it("identifies approximate polar and Molniya characteristics without claiming sun-synchrony", () => {
    expect(classifyOrbitalRegime(elements(100, 0.001, 98)).polar).toBe(true);
    const molniya = classifyOrbitalRegime(elements(718, 0.7, 63.4));
    expect(molniya.regime).toBe("heo");
    expect(molniya.molniyaCandidate).toBe(true);
    expect(classifyOrbitalRegime(elements(718, 0.1, 63.4)).molniyaCandidate).toBe(false);
  });

  it("rejects invalid or Earth-intersecting mean-element approximations", () => {
    expect(classifyOrbitalRegime(elements(90, -0.1, 50)).regime).toBe("unknown");
    expect(classifyOrbitalRegime(elements(90, 0.9, 50)).regime).toBe("unknown");
    expect(classifyOrbitalRegime(elements(90, 0.001, 181)).regime).toBe("unknown");
  });
});
