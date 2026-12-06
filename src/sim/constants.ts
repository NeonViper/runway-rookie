/**
 * Physical constants, unit conversions and instrument display scales.
 *
 * INTERNAL UNIT POLICY
 * --------------------
 * The simulation is entirely SI: metres, kilograms, seconds, radians, newtons,
 * pascals, watts. Nothing in the physics core uses knots or feet.
 *
 * The conversion to aviation display units happens in exactly one place (this
 * file) and is used by the instruments, the HUD and the instructor:
 *
 *   airspeed        m/s  -> knots        (x 1.94384)
 *   vertical speed  m/s  -> ft/min       (x 196.850)
 *   altitude        m    -> feet         (x 3.28084)
 *   distance        m    -> feet / nautical miles
 *   temperature     K    -> degrees C
 */

/**
 * Fixed physics step, seconds. The flight model is integrated at this rate
 * whatever the frame rate: a 30 Hz machine and a 240 Hz one fly the same
 * aeroplane, because the number of steps per second of simulated time does not
 * change. Rendering interpolates between steps.
 */
export const PHYSICS_DT_S = 1 / 120;

export const G = 9.80665; // m/s^2, standard gravity
export const R_AIR = 287.058; // J/(kg K), specific gas constant of dry air
export const P_SL = 101325; // Pa, standard sea-level pressure
export const T_SL = 288.15; // K, standard sea-level temperature
export const LAPS = 0.0065; // K/m, standard temperature lapse rate

export const KT = 1.94384449; // m/s -> knots
export const M_TO_FT = 3.280839895; // m -> feet
export const MPS_TO_FPM = 196.850394; // m/s -> feet/min
export const M_TO_NM = 1 / 1852; // m -> nautical miles

/** knots -> m/s */
export const ktToMs = (kt: number): number => kt / KT;
/** m/s -> knots */
export const msToKt = (ms: number): number => ms * KT;
/** metres -> feet */
export const mToFt = (m: number): number => m * M_TO_FT;
/** m/s -> feet per minute */
export const mpsToFpm = (v: number): number => v * MPS_TO_FPM;
/** metres -> nautical miles */
export const mToNm = (m: number): number => m * M_TO_NM;
/** Kelvin -> Celsius */
export const kToC = (k: number): number => k - 273.15;

/** Air density from the ideal gas law. */
export const densityFromPt = (pressurePa: number, temperatureK: number): number =>
  pressurePa / (R_AIR * Math.max(temperatureK, 1));

/** ISA pressure in Pa at a geometric altitude, clamped to the troposphere. */
export function standardPressure(altitudeM: number): number {
  const h = Math.min(Math.max(altitudeM, 0), 11000);
  return P_SL * Math.pow(1 - (LAPS * h) / T_SL, G / (R_AIR * LAPS));
}

/** ISA temperature in K at a geometric altitude. */
export function standardTemperature(altitudeM: number): number {
  const h = Math.min(Math.max(altitudeM, 0), 11000);
  return T_SL - LAPS * h;
}

/**
 * Density altitude in metres: the ISA altitude that carries the same air
 * density. Reported to the player because it explains why the aircraft is
 * sluggish on a hot day.
 */
export function densityAltitudeM(densityRatio: number): number {
  const ratio = Math.max(densityRatio, 1e-4);
  return (T_SL / LAPS) * (1 - Math.pow(ratio, 0.20105));
}

export const formatNumber = (value: number, digits = 0): string =>
  Number.isFinite(value) ? value.toFixed(digits) : '--';