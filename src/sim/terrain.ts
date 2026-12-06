/**
 * Analytic terrain height field.
 *
 * The physics core needs ground height (for gear contact and crash detection)
 * and the renderer needs the same heights to build its mesh, so the terrain is
 * defined here as a pure function rather than baked into geometry. It is
 * deterministic value noise - no library, no assets, identical on every run.
 */

import { AIRFIELD_ELEVATION_M, RUNWAY, isOnAirportSurface, runwayFrame } from './airport';
import { clamp, lerp, smoothstep } from './math';

export type SurfaceType = 'RUNWAY' | 'APRON' | 'GRASS' | 'WATER' | 'ROUGH';

export interface SurfaceSample {
  heightM: number;
  surface: SurfaceType;
  /** Slope magnitude (dh/dx, dh/dz combined) used to detect rough ground. */
  slope: number;
}

/** Sea/lake level in the valley south-west of the field. */
export const WATER_LEVEL_M = 96;

export const LAKE = { x: -2100, z: 1500, radiusM: 1250 };

function hash2(ix: number, iz: number): number {
  let h = ix * 374761393 + iz * 668265263;
  h = (h ^ (h >> 13)) * 1274126177;
  return ((h ^ (h >> 16)) >>> 0) / 4294967295;
}

function valueNoise2(x: number, z: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz);
  const b = hash2(ix + 1, iz);
  const c = hash2(ix, iz + 1);
  const d = hash2(ix + 1, iz + 1);
  return (a + (b - a) * ux) + ((c + (d - c) * ux) - (a + (b - a) * ux)) * uz;
}

function fbm2(x: number, z: number, octaves: number, lacunarity = 2.03, gain = 0.5): number {
  let amp = 1;
  let freq = 1;
  let sum = 0;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * valueNoise2(x * freq, z * freq);
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return sum / Math.max(norm, 1e-6);
}

/** Ridged noise for the mountains on the far sides of the valley. */
function ridge2(x: number, z: number): number {
  const n = fbm2(x, z, 4);
  return 1 - Math.abs(n * 2 - 1);
}

/**
 * Distance from the flat airport plateau, in metres. Measured elliptically so
 * the approach corridor stays flat far down the runway while the sides can rise.
 */
function airportDistance(x: number, z: number): number {
  const dx = x / 900;
  const dz = z / 1900;
  return Math.sqrt(dx * dx + dz * dz) * 1200;
}

/** Natural (unflattened) terrain height. */
function regionalHeight(x: number, z: number): number {
  // Broad rolling country around 120 m.
  let h = 118 + (fbm2(x * 0.00042, z * 0.00042, 4) - 0.5) * 150;

  // A river valley running north-west to south-east through the south field.
  const valleyAxis = (x + z * 0.55 + 900) / 1400;
  const valley = Math.exp(-valleyAxis * valleyAxis * 1.6);
  h -= valley * 92;

  // Mountain ridges to the north-east and south-west, far enough to be landmarks.
  const ridgeMaskNE = smoothstep(2600, 6200, Math.hypot(x - 3400, z + 4200));
  const ridgeMaskSW = smoothstep(3200, 7000, Math.hypot(x + 4200, z - 3600));
  const ridgeMaskW = smoothstep(4200, 8200, Math.hypot(x + 5200, z + 800));
  const ridge = ridge2(x * 0.00035, z * 0.00035);
  h += (ridgeMaskNE * 0.9 + ridgeMaskSW * 1.0 + ridgeMaskW * 0.75) * ridge * 330;

  // The lake basin.
  const lakeDist = Math.hypot(x - LAKE.x, z - LAKE.z) / LAKE.radiusM;
  const lakeMask = smoothstep(1.15, 0.55, lakeDist);
  h = h * (1 - lakeMask) + (WATER_LEVEL_M - 9) * lakeMask;

  return h;
}

/** How far south of the threshold the approach corridor is shaped, metres. */
const APPROACH_CLEARANCE_M = 9000;
/** Half width of the corridor, metres. */
const CORRIDOR_HALF_WIDTH_M = 700;
/**
 * Gradient of the valley floor down the approach, radians. A little over half a
 * degree: the country rises as you come in, the way a valley airport does, but
 * slowly enough that a three degree glide stays a hundred metres or more above
 * the ground the whole way. Clamping the terrain to the glide path instead would
 * leave the aeroplane scraping the hillside thirty metres off its wheels for
 * kilometres, which is a mountain landing, not a training flight.
 */
const APPROACH_FLOOR_GRADIENT = 0.012;
/** Standard 3 degree instrument approach slope, radians. */
const APPROACH_SLOPE_RAD = 3 * (Math.PI / 180);
/** Keep the ground this far below the glide path where the country gets in the way. */
const APPROACH_CLEARANCE_MARGIN_M = 30;
/** Where the corridor stops following the valley floor and starts obeying the glide path. */
const GLIDE_PATH_TAKEOVER_M = 3000;
const GLIDE_PATH_FULL_M = 7000;

/** Terrain height in metres MSL at a world XZ position. */
export function terrainHeight(x: number, z: number): number {
  const natural = regionalHeight(x, z);
  const flat = smoothstep(1400, 3000, airportDistance(x, z));
  let h = AIRFIELD_ELEVATION_M * (1 - flat) + natural * flat;

  // Keep the runway, both approach corridors and the apron perfectly flat.
  const { along, lateral } = runwayFrame(x, z);
  const inCorridor = along < 1600 && along > -2600 && Math.abs(lateral) < 420;
  if (inCorridor) h = AIRFIELD_ELEVATION_M;

  // The approach over runway 36 runs down a shaped valley floor. The country to
  // the south sits above a three degree glide, so without this the only way in
  // is down a hillside with the ground thirty metres off the wheels - and the
  // first attempt at flattening it produced a sheer cliff at the runway edge
  // instead. A gentle floor rising from the threshold does both jobs: the
  // runway stays landable from any direction and the approach has room under it.
  if (along > 0 && Math.abs(lateral) < CORRIDOR_HALF_WIDTH_M) {
    // Close in the corridor follows the valley floor. Further out the country
    // climbs past anything a gentle floor can describe, so the cap hands over to
    // the obstacle limitation surface for the runway - still thirty metres under
    // the glide path, but no longer pretending the hillside is not there.
    const floor = AIRFIELD_ELEVATION_M + along * APPROACH_FLOOR_GRADIENT;
    const glideCap = AIRFIELD_ELEVATION_M + along * Math.tan(APPROACH_SLOPE_RAD) - APPROACH_CLEARANCE_MARGIN_M;
    const cap = lerp(floor, glideCap, smoothstep(GLIDE_PATH_TAKEOVER_M, GLIDE_PATH_FULL_M, along));
    // Taper the shaping out at the sides and the far end, so the corridor never
    // ends in a cliff. Past the taper the country is simply itself again, which
    // is far enough out that nobody is establishing an approach there.
    const side = 1 - smoothstep(CORRIDOR_HALF_WIDTH_M * 0.6, CORRIDOR_HALF_WIDTH_M, Math.abs(lateral));
    const reach = 1 - smoothstep(APPROACH_CLEARANCE_M * 0.8, APPROACH_CLEARANCE_M, along);
    h = lerp(h, Math.min(h, cap), side * reach);
  }

  return h;
}

/** Surface classification plus height, used by the ground model. */
export function sampleSurface(x: number, z: number): SurfaceSample {
  const heightM = terrainHeight(x, z);
  const lakeDist = Math.hypot(x - LAKE.x, z - LAKE.z);
  if (heightM < WATER_LEVEL_M && lakeDist < LAKE.radiusM * 1.05) {
    return { heightM: WATER_LEVEL_M, surface: 'WATER', slope: 0 };
  }
  if (isOnAirportSurface(x, z)) {
    const { along, lateral } = runwayFrame(x, z);
    const onPaved = along <= 0 && along >= -RUNWAY.lengthM && Math.abs(lateral) <= RUNWAY.widthM / 2;
    return { heightM, surface: onPaved ? 'RUNWAY' : 'APRON', slope: 0 };
  }
  const eps = 12;
  const sx = (terrainHeight(x + eps, z) - terrainHeight(x - eps, z)) / (2 * eps);
  const sz = (terrainHeight(x, z + eps) - terrainHeight(x, z - eps)) / (2 * eps);
  const slope = Math.hypot(sx, sz);
  return { heightM, surface: slope > 0.32 ? 'ROUGH' : 'GRASS', slope };
}

/** Ground effect / crash helper: how far above water a position is. */
export const isWaterAt = (x: number, z: number): boolean => sampleSurface(x, z).surface === 'WATER';

/** Terrain normal (for rendering shading and for slope-aware ground contact). */
export function terrainNormal(x: number, z: number, eps = 8): { x: number; y: number; z: number } {
  const hL = terrainHeight(x - eps, z);
  const hR = terrainHeight(x + eps, z);
  const hD = terrainHeight(x, z - eps);
  const hU = terrainHeight(x, z + eps);
  const nx = hL - hR;
  const nz = hD - hU;
  const ny = 2 * eps;
  const len = Math.hypot(nx, ny, nz) || 1;
  return { x: nx / len, y: ny / len, z: nz / len };
}

/** Colour used by the terrain mesh for a vertex. */
export function terrainColor(x: number, z: number, heightM: number): { r: number; g: number; b: number } {
  const slope = clamp(
    Math.hypot(
      (terrainHeight(x + 14, z) - terrainHeight(x - 14, z)) / 28,
      (terrainHeight(x, z + 14) - terrainHeight(x, z - 14)) / 28,
    ),
    0,
    1,
  );
  const variation = fbm2(x * 0.004, z * 0.004, 2);
  if (heightM <= WATER_LEVEL_M + 1.5) return { r: 0.62, g: 0.55, b: 0.38 };
  if (heightM > 330 && slope < 0.5) {
    const snow = smoothstep(340, 470, heightM) * (1 - slope * 0.6);
    return { r: 0.34 + snow * 0.5, g: 0.35 + snow * 0.52, b: 0.3 + snow * 0.55 };
  }
  if (slope > 0.36) return { r: 0.4 + variation * 0.06, g: 0.37, b: 0.3 };
  const lush = smoothstep(260, 120, heightM);
  return {
    r: 0.2 + variation * 0.07 + lush * 0.03,
    g: 0.34 + variation * 0.1 + lush * 0.06,
    b: 0.16 + variation * 0.05,
  };
}