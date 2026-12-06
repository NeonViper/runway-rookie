/**
 * Display units for the instruments, the HUD and the reports.
 *
 * The simulation is SI throughout and always was; this file is the second and
 * last place a number changes scale (the first is src/sim/constants.ts). The
 * analog dials are built from a UnitSystem rather than hard-coding knots and
 * feet, so switching to metric redraws the arcs at the right places instead of
 * leaving a knot dial with kilometre labels on it.
 */

import { KT, M_TO_FT, MPS_TO_FPM, formatNumber } from '../sim/constants';

export type UnitKey = 'imperial' | 'metric';

export interface UnitSystem {
  key: UnitKey;
  speedLabel: string;
  altitudeLabel: string;
  vsLabel: string;
  distanceLabel: string;
  /** m/s -> display units. */
  speed(ms: number): number;
  /** Metres -> display units. */
  altitude(m: number): number;
  /** m/s -> display units per minute. */
  verticalSpeed(mps: number): number;
  /** Metres -> display units. */
  distance(m: number): number;
  /** Full-scale value of the airspeed dial, in display units. */
  airspeedFullScale: number;
  /** Major tick spacing of the airspeed dial, in display units. */
  airspeedStep: number;
  /** Full-scale value of the vertical speed dial, in display units per minute. */
  vsFullScale: number;
  /** Full-scale value of the altimeter counter drum, in display units. */
  altimeterDrum: number;
}

const IMPERIAL: UnitSystem = {
  key: 'imperial',
  speedLabel: 'KT',
  altitudeLabel: 'FT',
  vsLabel: 'FPM',
  distanceLabel: 'FT',
  speed: (ms) => ms * KT,
  altitude: (m) => m * M_TO_FT,
  verticalSpeed: (mps) => mps * MPS_TO_FPM,
  distance: (m) => m * M_TO_FT,
  airspeedFullScale: 160,
  airspeedStep: 20,
  vsFullScale: 2000,
  altimeterDrum: 1000,
};

/**
 * Metric. The airspeed dial is a kilometre-per-hour dial, which is what a European
 * light aircraft actually carries, and the altimeter reads metres.
 */
const METRIC: UnitSystem = {
  key: 'metric',
  speedLabel: 'KM/H',
  altitudeLabel: 'M',
  vsLabel: 'M/MIN',
  distanceLabel: 'M',
  speed: (ms) => ms * 3.6,
  altitude: (m) => m,
  verticalSpeed: (mps) => mps * 60,
  distance: (m) => m,
  airspeedFullScale: 300,
  airspeedStep: 40,
  vsFullScale: 600,
  altimeterDrum: 100,
};

export const unitsFor = (key: UnitKey): UnitSystem => (key === 'metric' ? METRIC : IMPERIAL);

/** A number, or dashes when the simulation has not produced one yet. */
export const fmt = (value: number, digits = 0): string => formatNumber(value, digits);

/** Compass heading to three digits: 007 rather than 7, which is how they are said. */
export const fmtHeading = (deg: number): string => {
  const h = ((Math.round(deg) % 360) + 360) % 360;
  return h.toString().padStart(3, '0');
};

/** Vertical speed signed and rounded to the nearest hundred feet per minute. */
export const fmtVerticalSpeed = (mps: number, units: UnitSystem): string => {
  const v = units.verticalSpeed(mps);
  const rounded = units.key === 'imperial' ? Math.round(v / 50) * 50 : Math.round(v / 10) * 10;
  return (rounded > 0 ? '+' : '') + rounded.toString();
};

/** Altitude or height, no decimals: nobody reads a fraction of a foot in flight. */
export const fmtAltitude = (m: number, units: UnitSystem): string => fmt(units.altitude(m));

/** Airspeed in display units. */
export const fmtSpeed = (ms: number, units: UnitSystem, digits = 0): string => fmt(units.speed(ms), digits);