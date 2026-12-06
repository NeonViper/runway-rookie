/**
 * Airport layout data. This module is pure geometry / query data with no
 * rendering, so both the physics (ground surfaces, runway excursion tests) and
 * the renderer (mesh building, runway lights) read the same source of truth.
 *
 * All positions are WORLD metres: X = East, Y = Up, Z = South.
 * The runway is aligned to the meridian so runway 36 points north (-Z).
 */

import { vec3, type Vec3 } from './math';

export interface RunwaySpec {
  /** Designation of the end that is approached when landing northbound. */
  id: string;
  /** True bearing of the runway centreline, degrees magnetic-ish. */
  headingDeg: number;
  /** Centreline start (threshold) and end positions on the ground. */
  threshold: Vec3;
  /** Centreline end (the opposite threshold). */
  end: Vec3;
  widthM: number;
  lengthM: number;
  /** Surface elevation in metres MSL. */
  elevationM: number;
}

/** Airport elevation used everywhere (400 ft MSL, a friendly regional number). */
export const AIRFIELD_ELEVATION_M = 122;

/** Runway 18/36 — a 1400 m grass-free asphalt strip at a small regional field. */
export const RUNWAY: RunwaySpec = {
  id: '36',
  headingDeg: 360,
  threshold: vec3(0, AIRFIELD_ELEVATION_M, 700),
  end: vec3(0, AIRFIELD_ELEVATION_M, -700),
  widthM: 30,
  lengthM: 1400,
  elevationM: AIRFIELD_ELEVATION_M,
};

export interface AirportSpec {
  name: string;
  icao: string;
  elevationM: number;
  runway: RunwaySpec;
  /** Taxiway centreline polylines (world XZ positions, Y from the terrain). */
  taxiways: Vec3[][];
  /** Ramp / apron rectangle in XZ, used for parking stands. */
  apron: { minX: number; maxX: number; minZ: number; maxZ: number };
  /** Control tower position. */
  tower: Vec3;
  /** Terminal building position and size. */
  terminal: { pos: Vec3; width: number; depth: number; height: number };
  /** Hangar positions. */
  hangars: { pos: Vec3; width: number; depth: number; height: number }[];
  /** Windsock mast position. */
  windsock: Vec3;
  /** Default starting point for a cold-and-dark start: the general aviation ramp. */
  spawn: { pos: Vec3; headingDeg: number };
}

const taxiwayZ = 520;

export const AIRPORT: AirportSpec = {
  name: 'Meridian Regional',
  icao: 'KRMR',
  elevationM: AIRFIELD_ELEVATION_M,
  runway: RUNWAY,
  taxiways: [
    // Parallel taxiway running east from the apron to the runway threshold.
    [
      vec3(-260, AIRFIELD_ELEVATION_M, taxiwayZ),
      vec3(0, AIRFIELD_ELEVATION_M, taxiwayZ),
      vec3(0, AIRFIELD_ELEVATION_M, 700),
    ],
    // Entry from the ramp.
    [vec3(-360, AIRFIELD_ELEVATION_M, 640), vec3(-260, AIRFIELD_ELEVATION_M, 640), vec3(-260, AIRFIELD_ELEVATION_M, taxiwayZ)],
    // Exit on the opposite side for the return taxi.
    [
      vec3(0, AIRFIELD_ELEVATION_M, -700),
      vec3(150, AIRFIELD_ELEVATION_M, -700),
      vec3(150, AIRFIELD_ELEVATION_M, -600),
      vec3(150, AIRFIELD_ELEVATION_M, 430),
      vec3(-260, AIRFIELD_ELEVATION_M, 430),
    ],
  ],
  apron: { minX: -470, maxX: -250, minZ: 560, maxZ: 720 },
  tower: vec3(-300, AIRFIELD_ELEVATION_M, 480),
  terminal: { pos: vec3(-380, AIRFIELD_ELEVATION_M, 600), width: 90, depth: 26, height: 9 },
  hangars: [
    { pos: vec3(-180, AIRFIELD_ELEVATION_M, 640), width: 46, depth: 38, height: 11 },
    { pos: vec3(-120, AIRFIELD_ELEVATION_M, 640), width: 46, depth: 38, height: 11 },
    { pos: vec3(-60, AIRFIELD_ELEVATION_M, 640), width: 40, depth: 34, height: 10 },
  ],
  windsock: vec3(-230, AIRFIELD_ELEVATION_M, 560),
  spawn: { pos: vec3(-360, AIRFIELD_ELEVATION_M, 640), headingDeg: 90 },
};

/**
 * Signed distance from the runway centreline plus the along-runway coordinate.
 * Positive `along` means beyond the runway 36 threshold (south of the field),
 * negative means past the north threshold.
 */
export function runwayFrame(x: number, z: number): { along: number; lateral: number } {
  const along = z - RUNWAY.threshold.z; // -Z is the runway direction
  const lateral = x - RUNWAY.threshold.x;
  return { along, lateral };
}

/** True when a world position is over the paved runway surface. */
export function isOnRunway(x: number, z: number, toleranceM = 0): boolean {
  const { along, lateral } = runwayFrame(x, z);
  return along <= toleranceM && along >= -RUNWAY.lengthM - toleranceM && Math.abs(lateral) <= RUNWAY.widthM / 2 + toleranceM;
}

/** Standard taxiway half-width, metres: wide enough to taxilane along without a guess. */
const TAXIWAY_HALF_WIDTH_M = 18;

/** Distance from a point to a segment, metres. */
function distanceToSegment(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const span = dx * dx + dz * dz;
  const t = span === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / span));
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

/** True when the position is inside a taxiway corridor. */
export function isOnTaxiway(x: number, z: number): boolean {
  for (const path of AIRPORT.taxiways) {
    for (let i = 0; i + 1 < path.length; i++) {
      if (distanceToSegment(x, z, path[i].x, path[i].z, path[i + 1].x, path[i + 1].z) <= TAXIWAY_HALF_WIDTH_M) {
        return true;
      }
    }
  }
  return false;
}

/**
 * True when the position is on a paved movement surface: runway, apron or
 * taxiway.
 *
 * The taxiways count. They are drawn as pavement and the aeroplane is expected
 * to taxilane along them, so treating them as grass gave the wheels a dirt-strip
 * friction coefficient and made every taxi feel like driving into a field.
 */
export function isOnAirportSurface(x: number, z: number): boolean {
  if (isOnRunway(x, z)) return true;
  const a = AIRPORT.apron;
  if (x >= a.minX && x <= a.maxX && z >= a.minZ && z <= a.maxZ) return true;
  return isOnTaxiway(x, z);
}

/** Distance in metres from the runway centreline. */
export function lateralOffsetFromRunway(x: number, z: number): number {
  return Math.abs(runwayFrame(x, z).lateral);
}

/**
 * Along-runway position measured from the runway 36 threshold, positive as the
 * aircraft rolls northbound (i.e. `RUNWAY.lengthM - along`).
 */
export function distanceDownRunway(x: number, z: number): number {
  return -runwayFrame(x, z).along;
}

/** Bearing from a position to the runway 36 threshold, degrees. */
export function bearingToThreshold(x: number, z: number): number {
  const dx = RUNWAY.threshold.x - x;
  const dz = RUNWAY.threshold.z - z;
  const deg = (Math.atan2(dx, -dz) * 180) / Math.PI;
  return (deg + 360) % 360;
}