/**
 * Atmosphere model: standard atmosphere plus a light, deterministic wind and
 * turbulence field. Everything is a pure function of position and time so the
 * simulation stays reproducible in tests (same seed -> same gusts).
 */

import {
  G,
  LAPS,
  P_SL,
  R_AIR,
  T_SL,
  densityFromPt,
  standardPressure,
  standardTemperature,
} from './constants';
import { clamp, type Vec3, vec3 } from './math';

export interface AtmosphereSample {
  pressurePa: number;
  temperatureK: number;
  densityKgM3: number;
  /** Density relative to sea-level standard. Drives engine power. */
  densityRatio: number;
  /** Speed of sound, m/s. Used for compressibility-aware control scaling. */
  speedOfSoundMs: number;
}

export function sampleAtmosphere(altitudeM: number): AtmosphereSample {
  const h = clamp(altitudeM, -500, 12000);
  const pressurePa = standardPressure(h);
  const temperatureK = standardTemperature(h);
  const densityKgM3 = densityFromPt(pressurePa, temperatureK);
  return {
    pressurePa,
    temperatureK,
    densityKgM3,
    densityRatio: densityKgM3 / 1.2250004,
    speedOfSoundMs: Math.sqrt(1.4 * R_AIR * temperatureK),
  };
}

/** ISA geometric altitude for a pressure altitude in feet (inverse of the above). */
export function altitudeFromPressure(pressurePa: number): number {
  const ratio = clamp(pressurePa / P_SL, 1e-4, 1);
  return (T_SL / LAPS) * (1 - Math.pow(ratio, (R_AIR * LAPS) / G));
}

/**
 * Deterministic pseudo-random value in [-1, 1] from an integer hash. Used for
 * turbulence without pulling in a noise library.
 */
function hash1(n: number): number {
  let x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  x -= Math.floor(x);
  return x * 2 - 1;
}

function valueNoise1(t: number, seed: number): number {
  const i = Math.floor(t);
  const f = t - i;
  const a = hash1(i + seed);
  const b = hash1(i + 1 + seed);
  const u = f * f * (3 - 2 * f);
  return a + (b - a) * u;
}

export interface WindSettings {
  /** Mean wind speed at 10 m, m/s. */
  speedMs: number;
  /** Meteorological bearing the wind is coming FROM, degrees. */
  fromDeg: number;
  /** Turbulence intensity 0..1 (0 = mirror calm). */
  turbulence: number;
  seed: number;
}

export const DEFAULT_WIND: WindSettings = {
  speedMs: 3,
  fromDeg: 340,
  turbulence: 0.25,
  seed: 1337,
};

export interface WindSample {
  /** Wind vector in WORLD metres per second (direction it blows TOWARD). */
  world: Vec3;
  gustMs: number;
}

/**
 * Wind at a position and time. The mean component veers slightly with altitude
 * (a crude Ekman-ish shear) and the turbulent part is band-limited noise.
 */
export function sampleWind(pos: Vec3, time: number, settings: WindSettings): WindSample {
  const fromRad = (settings.fromDeg * Math.PI) / 180;
  // Meteorological "from" bearing -> vector the air moves toward.
  const dirX = -Math.sin(fromRad);
  const dirZ = Math.cos(fromRad);
  const altitudeFactor = clamp(0.55 + 0.45 * clamp((pos.y - 60) / 120, 0, 1), 0, 1.15);
  const base = settings.speedMs * altitudeFactor;
  const t = time;
  const gust =
    settings.turbulence *
    (0.9 * valueNoise1(t * 0.35, settings.seed) +
      0.45 * valueNoise1(t * 1.1, settings.seed + 17) +
      0.22 * valueNoise1(t * 2.7, settings.seed + 53));
  const verticalGust =
    settings.turbulence *
    (0.55 * valueNoise1(t * 0.5 + pos.x * 0.002, settings.seed + 101) +
      0.3 * valueNoise1(t * 1.6 + pos.z * 0.002, settings.seed + 211));
  return {
    world: vec3(dirX * (base + gust), verticalGust * base * 0.5, dirZ * (base + gust)),
    gustMs: Math.abs(gust),
  };
}

/** Airspeed vector convenience: velocity relative to the moving air mass. */
export const relativeWind = (velocity: Vec3, wind: Vec3): Vec3 =>
  vec3(velocity.x - wind.x, velocity.y - wind.y, velocity.z - wind.z);