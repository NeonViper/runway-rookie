/**
 * Analog instrument drawing.
 *
 * Every gauge here reads a number out of the flight model and nothing else: there
 * is no decoration in this file that is not fed by the simulation, because an
 * instrument that shows something the aircraft is not doing is worse than no
 * instrument at all. Where a real aeroplane has two needles or a drum counter,
 * this draws them too; where the flight model only carries one value, the gauge
 * says so by showing one value.
 *
 * Conventions used throughout:
 *   - dial angles are degrees clockwise from twelve o'clock;
 *   - every draw function takes a 2D context already scaled for device pixels and
 *     works in CSS pixels, so the same code draws a 150 px panel gauge and a
 *     300 px one;
 *   - the caller clears the canvas; these functions only paint.
 */

import type { Controls } from '../sim/controls';
import { FLAP_SETTINGS } from '../sim/controls';
import type { FlightData } from '../sim/aircraft';
import type { AircraftSpec } from '../sim/spec';
import type { QualityLevel } from '../game/settings';
import { fmt, fmtAltitude, fmtHeading, fmtVerticalSpeed, type UnitSystem } from './units';

// --- palette -----------------------------------------------------------------

const FACE = '#10141a';
const FACE_EDGE = '#05070a';
const BEZEL_LIGHT = '#7c8794';
const BEZEL_DARK = '#1b2027';
const MARK = '#e9eef4';
const MARK_DIM = '#8b96a3';
const NEEDLE = '#f4f7fa';
const NEEDLE_TAIL = '#c8ced6';
const GREEN = '#4bc96b';
const AMBER = '#f0a92e';
const RED = '#e2543d';
const SKY = '#3f86c8';
const GROUND = '#7a5c3a';

export interface GaugeInput {
  data: FlightData;
  controls: Controls;
  units: UnitSystem;
  spec: AircraftSpec;
  /** Field elevation, metres: what the altimeter is set to on the ground. */
  fieldElevationM: number;
}

// --- primitives --------------------------------------------------------------

type Ctx = CanvasRenderingContext2D;

/** Centre and radius of a round instrument inside a w x h box. */
function dial(_ctx: Ctx, w: number, h: number): { cx: number; cy: number; r: number } {
  const r = Math.min(w, h) / 2 - 3;
  return { cx: w / 2, cy: h / 2, r };
}

/** Bezel and face of a round instrument. */
function bezel(ctx: Ctx, cx: number, cy: number, r: number): void {
  const ring = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
  ring.addColorStop(0, BEZEL_LIGHT);
  ring.addColorStop(0.5, '#39414c');
  ring.addColorStop(1, BEZEL_DARK);
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = ring;
  ctx.fill();

  ctx.beginPath();
  ctx.arc(cx, cy, r - Math.max(2, r * 0.055), 0, Math.PI * 2);
  ctx.fillStyle = FACE;
  ctx.fill();
  ctx.strokeStyle = FACE_EDGE;
  ctx.lineWidth = 1;
  ctx.stroke();
}

/** Degrees clockwise from twelve o'clock, converted to canvas radians. */
const toRad = (degClockwiseFromTwelve: number): number => ((degClockwiseFromTwelve - 90) * Math.PI) / 180;

/** Where a value sits on a dial: 0 degrees at the top, increasing clockwise. */
function valueAngle(value: number, min: number, max: number, startDeg: number, sweepDeg: number): number {
  const t = max === min ? 0 : (value - min) / (max - min);
  return startDeg + Math.max(0, Math.min(1, t)) * sweepDeg;
}

/**
 * Smallest text the panel will draw, in CSS pixels.
 *
 * Most of the lettering here is sized as a fraction of the dial radius so that
 * one drawing code serves a 300 px gauge and a 100 px one. The fractions go
 * below readability long before the dials do: at the panel's smaller sizes a
 * tenth of the radius is six pixels, which is a smudge rather than a label. The
 * floor only ever raises text that would have been smaller than this, so the
 * large sizes are untouched.
 */
const MIN_LABEL_PX = 9;

function label(
  ctx: Ctx,
  text: string,
  x: number,
  y: number,
  size: number,
  color = MARK,
  weight = '600',
  align: CanvasTextAlign = 'center',
): void {
  ctx.fillStyle = color;
  ctx.font = `${weight} ${Math.max(MIN_LABEL_PX, size)}px "Barlow Condensed", "Roboto Condensed", system-ui, sans-serif`;
  // The alignment is a parameter, not something the caller sets on the context
  // first: this function used to force 'center' whatever was there, so a table
  // of readings asked to be left- and right-aligned was drawn centred on both
  // edges and half of every word fell outside the tile.
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x, y);
}

function needle(ctx: Ctx, cx: number, cy: number, angleDeg: number, length: number, tail: number, width: number, color = NEEDLE): void {
  const a = toRad(angleDeg);
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(a);
  ctx.beginPath();
  ctx.moveTo(-width / 2, tail);
  ctx.lineTo(width / 2, tail);
  ctx.lineTo(width * 0.28, -length);
  ctx.lineTo(-width * 0.28, -length);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.shadowColor = 'rgba(0,0,0,0.55)';
  ctx.shadowBlur = 3;
  ctx.shadowOffsetY = 1;
  ctx.fill();
  ctx.restore();
}

function hub(ctx: Ctx, cx: number, cy: number, r: number): void {
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = '#2b323b';
  ctx.fill();
  ctx.strokeStyle = '#5c6673';
  ctx.lineWidth = 1;
  ctx.stroke();
}

/** A coloured arc band on the rim of a dial, used for speed and power ranges. */
function band(ctx: Ctx, cx: number, cy: number, r: number, fromDeg: number, toDeg: number, width: number, color: string): void {
  ctx.beginPath();
  ctx.arc(cx, cy, r, toRad(fromDeg), toRad(toDeg));
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = 'butt';
  ctx.stroke();
}

function tick(ctx: Ctx, cx: number, cy: number, angleDeg: number, inner: number, outer: number, width: number, color: string): void {
  const a = toRad(angleDeg);
  ctx.beginPath();
  ctx.moveTo(cx + Math.cos(a) * inner, cy + Math.sin(a) * inner);
  ctx.lineTo(cx + Math.cos(a) * outer, cy + Math.sin(a) * outer);
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.stroke();
}

/** Small rectangular readout, as the digital windows on a real panel are. */
function window_(ctx: Ctx, text: string, x: number, y: number, w: number, h: number, color = MARK, size = 13): void {
  ctx.fillStyle = '#05080c';
  ctx.fillRect(x - w / 2, y - h / 2, w, h);
  ctx.strokeStyle = '#2c333d';
  ctx.lineWidth = 1;
  ctx.strokeRect(x - w / 2, y - h / 2, w, h);
  label(ctx, text, x, y + 0.5, size, color, '700');
}

// --- 1. airspeed -------------------------------------------------------------

/**
 * Airspeed indicator. The arcs are the ones that matter: white for the flapped
 * range, green for normal operations, yellow for caution, the red line at Vne.
 * The needle is indicated airspeed, not true - which is the whole point of it.
 */
export function drawAirspeed(ctx: Ctx, w: number, h: number, input: GaugeInput): void {
  const { data, units, spec } = input;
  const { cx, cy, r } = dial(ctx, w, h);
  bezel(ctx, cx, cy, r);

  const ias = units.speed(data.iasMs);
  const max = units.airspeedFullScale;
  const sweep = 330;
  const start = -165;
  const vs = units.speed(spec.speeds.vs);
  const vfe20 = units.speed(FLAP_SETTINGS[2].vfeMs === Infinity ? 0 : FLAP_SETTINGS[2].vfeMs);
  const vfe30 = units.speed(FLAP_SETTINGS[3].vfeMs === Infinity ? 0 : FLAP_SETTINGS[3].vfeMs);
  const vmax = units.speed(spec.speeds.vmax);
  const vne = units.speed(spec.speeds.neverExceed);
  const vw = Math.max(1.5, r * 0.075);

  band(ctx, cx, cy, r * 0.86, valueAngle(vs, 0, max, start, sweep), valueAngle(vfe20 || vs, 0, max, start, sweep), vw, MARK);
  band(ctx, cx, cy, r * 0.86, valueAngle(vs, 0, max, start, sweep), valueAngle(units.speed(spec.speeds.maneuvering), 0, max, start, sweep), vw, GREEN);
  if (vmax > units.speed(spec.speeds.maneuvering)) {
    band(ctx, cx, cy, r * 0.86, valueAngle(units.speed(spec.speeds.maneuvering), 0, max, start, sweep), valueAngle(vmax, 0, max, start, sweep), vw, AMBER);
  }
  if (vne < max) {
    band(ctx, cx, cy, r * 0.86, valueAngle(vne, 0, max, start, sweep), valueAngle(max, 0, max, start, sweep), vw, RED);
  }
  // Flap limit lines: the speed the flaps may not be extended past.
  if (vfe30 > 0) tick(ctx, cx, cy, valueAngle(vfe30, 0, max, start, sweep), r * 0.78, r * 0.94, vw * 0.6, MARK);
  if (vfe20 > 0) tick(ctx, cx, cy, valueAngle(vfe20, 0, max, start, sweep), r * 0.78, r * 0.94, vw * 0.6, MARK);

  for (let v = 0; v <= max; v += units.airspeedStep / 2) {
    const major = Math.abs(v % units.airspeedStep) < 1e-6;
    const a = valueAngle(v, 0, max, start, sweep);
    tick(ctx, cx, cy, a, r * (major ? 0.7 : 0.78), r * 0.82, major ? 2 : 1, major ? MARK : MARK_DIM);
    if (major && v % units.airspeedStep === 0) {
      const t = toRad(a);
      label(ctx, String(Math.round(v)), cx + Math.cos(t) * r * 0.56, cy + Math.sin(t) * r * 0.56, r * 0.19, MARK, '700');
    }
  }

  // Inside the numeral ring, not across it: at 0.42 of the radius this text sat
  // right on top of the 60, 80 and 100 marks and made the whole upper arc hard
  // to read.
  label(ctx, 'AIRSPEED', cx, cy - r * 0.2, r * 0.13, MARK_DIM);
  label(ctx, units.speedLabel, cx, cy + r * 0.34, r * 0.12, MARK_DIM);
  window_(ctx, fmt(ias), cx, cy + r * 0.56, r * 0.62, r * 0.22, data.stalled ? RED : MARK, r * 0.17);

  needle(ctx, cx, cy, valueAngle(ias, 0, max, start, sweep), r * 0.72, r * 0.16, Math.max(3, r * 0.055));
  hub(ctx, cx, cy, r * 0.075);
}

// --- 2. attitude -------------------------------------------------------------

/**
 * Artificial horizon. The picture is a window onto the outside world: sky above,
 * ground below, and the horizon line moves the other way when the aeroplane
 * rolls. Pitch ladder in tens, bank scale at the top, slip ball at the bottom.
 */
export function drawAttitude(ctx: Ctx, w: number, h: number, input: GaugeInput): void {
  const { data } = input;
  const { cx, cy, r } = dial(ctx, w, h);
  // Bezel and face first, like every other instrument here. The horizon is
  // painted into the face, so drawing the bezel afterwards would fill the whole
  // dial with FACE and erase the picture that was just put there.
  bezel(ctx, cx, cy, r);
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r - Math.max(2, r * 0.05), 0, Math.PI * 2);
  ctx.clip();

  const pxPerDeg = r * 0.022 * 4.2;
  const bankRad = (-data.bankDeg * Math.PI) / 180;
  const offset = data.pitchDeg * pxPerDeg;

  ctx.translate(cx, cy);
  ctx.rotate(bankRad);
  ctx.translate(0, offset);

  ctx.fillStyle = SKY;
  ctx.fillRect(-r * 2, -r * 4, r * 4, r * 4);
  ctx.fillStyle = GROUND;
  ctx.fillRect(-r * 2, 0, r * 4, r * 4);
  ctx.strokeStyle = '#dfe6ee';
  ctx.lineWidth = Math.max(1, r * 0.012);
  ctx.beginPath();
  ctx.moveTo(-r * 2, 0);
  ctx.lineTo(r * 2, 0);
  ctx.stroke();

  // Pitch ladder.
  ctx.strokeStyle = MARK;
  ctx.fillStyle = MARK;
  ctx.font = `600 ${r * 0.11}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let deg = -30; deg <= 30; deg += 10) {
    if (deg === 0) continue;
    const y = -deg * pxPerDeg;
    const halfW = deg % 20 === 0 ? r * 0.34 : r * 0.18;
    ctx.lineWidth = Math.max(1, r * 0.012);
    ctx.beginPath();
    ctx.moveTo(-halfW, y);
    ctx.lineTo(halfW, y);
    ctx.stroke();
    if (deg % 20 === 0) {
      ctx.fillText(String(Math.abs(deg)), -halfW - r * 0.1, y);
      ctx.fillText(String(Math.abs(deg)), halfW + r * 0.1, y);
    }
  }
  ctx.restore();

  // Bank scale.
  ctx.save();
  ctx.translate(cx, cy);
  ctx.strokeStyle = MARK;
  ctx.lineWidth = Math.max(1, r * 0.012);
  for (const deg of [-60, -45, -30, -20, -10, 0, 10, 20, 30, 45, 60]) {
    const a = toRad(deg);
    const long = deg === 0 || Math.abs(deg) === 30 || Math.abs(deg) === 60;
    tick(ctx, 0, 0, deg, r * (long ? 0.78 : 0.84), r * 0.9, long ? 2 : 1, MARK);
    void a;
  }
  // Bank pointer: a triangle that stays put while the card turns under it.
  ctx.rotate((-data.bankDeg * Math.PI) / 180);
  ctx.beginPath();
  ctx.moveTo(0, -r * 0.74);
  ctx.lineTo(-r * 0.055, -r * 0.64);
  ctx.lineTo(r * 0.055, -r * 0.64);
  ctx.closePath();
  ctx.fillStyle = AMBER;
  ctx.fill();
  ctx.restore();

  // Fixed aircraft symbol.
  ctx.save();
  ctx.translate(cx, cy);
  ctx.strokeStyle = AMBER;
  ctx.lineWidth = Math.max(2, r * 0.028);
  ctx.beginPath();
  ctx.moveTo(-r * 0.42, 0);
  ctx.lineTo(-r * 0.14, 0);
  ctx.lineTo(-r * 0.07, r * 0.09);
  ctx.moveTo(r * 0.42, 0);
  ctx.lineTo(r * 0.14, 0);
  ctx.lineTo(r * 0.07, r * 0.09);
  ctx.stroke();
  ctx.restore();

  // Slip ball, driven by the sideslip angle the model actually computes.
  const ballX = Math.max(-1, Math.min(1, data.betaDeg / 12)) * r * 0.5;
  ctx.beginPath();
  ctx.arc(cx + ballX, cy + r * 0.66, r * 0.075, 0, Math.PI * 2);
  ctx.fillStyle = '#dfe6ee';
  ctx.fill();
  ctx.strokeStyle = '#0b0e12';
  ctx.lineWidth = Math.max(1, r * 0.02);
  ctx.beginPath();
  ctx.moveTo(cx - r * 0.16, cy + r * 0.66);
  ctx.lineTo(cx + r * 0.16, cy + r * 0.66);
  ctx.stroke();

  // Rim only: the face is already down from the bezel at the top of this
  // function, and refilling it here would cover the horizon again.
  ctx.beginPath();
  ctx.arc(cx, cy, r - Math.max(2, r * 0.05), 0, Math.PI * 2);
  ctx.strokeStyle = FACE_EDGE;
  ctx.lineWidth = 1;
  ctx.stroke();

  window_(ctx, `${fmt(data.pitchDeg)}° / ${fmt(data.bankDeg)}°`, cx, cy + r * 0.36, r * 0.8, r * 0.2, MARK_DIM, r * 0.12);
}

// --- 3. altimeter -----------------------------------------------------------

/**
 * Altimeter. Two needles: the short one counts hundreds of feet, the long one
 * thousands, which is why a student can always tell them apart at a glance. The
 * drum shows the whole number so nothing is left to interpretation, and the
 * Kollsman window shows the setting the needles are read against.
 */
export function drawAltimeter(ctx: Ctx, w: number, h: number, input: GaugeInput): void {
  const { data, units, fieldElevationM } = input;
  const { cx, cy, r } = dial(ctx, w, h);
  bezel(ctx, cx, cy, r);

  const altitude = units.altitude(data.altitudeM);
  const drum = units.altimeterDrum;
  const sweep = 360;

  for (let i = 0; i < 10; i++) {
    const a = valueAngle(i, 0, 10, 0, sweep);
    tick(ctx, cx, cy, a, r * 0.76, r * 0.86, 2, MARK);
    const t = toRad(a);
    label(ctx, String(i), cx + Math.cos(t) * r * 0.6, cy + Math.sin(t) * r * 0.6, r * 0.22, MARK, '700');
  }
  for (let i = 0; i < 50; i++) {
    if (i % 5 === 0) continue;
    tick(ctx, cx, cy, valueAngle(i / 5, 0, 10, 0, sweep), r * 0.82, r * 0.86, 1, MARK_DIM);
  }

  label(ctx, 'ALTITUDE', cx, cy - r * 0.4, r * 0.12, MARK_DIM);
  label(ctx, units.altitudeLabel, cx, cy + r * 0.62, r * 0.11, MARK_DIM);

  // Kollsman window: what the instrument is set to, in inches or hectopascals.
  const setting = data.atmosphere.pressurePa / 3386.39;
  window_(ctx, fmt(setting, 2), cx, cy + r * 0.36, r * 0.5, r * 0.18, MARK_DIM, r * 0.12);

  // Hundreds needle: one turn per drum unit.
  const hundreds = (altitude % drum) / drum;
  needle(ctx, cx, cy, hundreds * sweep, r * 0.5, r * 0.12, Math.max(3, r * 0.05), NEEDLE_TAIL);
  // Thousands needle.
  const thousands = (altitude % (drum * 10)) / (drum * 10);
  needle(ctx, cx, cy, thousands * sweep, r * 0.74, r * 0.14, Math.max(3, r * 0.055));

  hub(ctx, cx, cy, r * 0.07);
  window_(ctx, fmtAltitude(data.altitudeM, units), cx, cy - r * 0.2, r * 0.66, r * 0.2, MARK, r * 0.16);

  // A field elevation the aircraft is sitting at is worth knowing before takeoff.
  if (data.aglM < 30) {
    label(ctx, `AGL ${fmtAltitude(data.aglM, units)}`, cx, cy + r * 0.14, r * 0.11, AMBER);
  }
  void fieldElevationM;
}

// --- 4. heading --------------------------------------------------------------

/** Compass card that turns under a lubber line, plus the digital readout. */
export function drawHeading(ctx: Ctx, w: number, h: number, input: GaugeInput): void {
  const { data } = input;
  const { cx, cy, r } = dial(ctx, w, h);
  bezel(ctx, cx, cy, r);

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r - Math.max(2, r * 0.06), 0, Math.PI * 2);
  ctx.clip();
  ctx.translate(cx, cy);
  ctx.rotate((-data.headingDeg * Math.PI) / 180);

  const words: Record<number, string> = { 0: 'N', 90: 'E', 180: 'S', 270: 'W' };
  for (let deg = 0; deg < 360; deg += 10) {
    const a = toRad(deg);
    const major = deg % 30 === 0;
    tick(ctx, 0, 0, deg, r * (major ? 0.74 : 0.8), r * 0.86, major ? 2 : 1, MARK);
    if (major) {
      const text = words[deg] ?? String(deg / 10);
      ctx.save();
      ctx.rotate(a + Math.PI / 2);
      label(ctx, text, 0, -r * 0.62, r * (words[deg] ? 0.19 : 0.15), words[deg] ? MARK : MARK_DIM, '700');
      ctx.restore();
    }
  }
  ctx.restore();

  // Lubber line and the aeroplane symbol it belongs to.
  ctx.beginPath();
  ctx.moveTo(cx, cy - r * 0.9);
  ctx.lineTo(cx, cy - r * 0.62);
  ctx.strokeStyle = AMBER;
  ctx.lineWidth = Math.max(2, r * 0.03);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx - r * 0.22, cy - r * 0.3);
  ctx.lineTo(cx + r * 0.22, cy - r * 0.3);
  ctx.moveTo(cx, cy - r * 0.3);
  ctx.lineTo(cx, cy + r * 0.16);
  ctx.strokeStyle = AMBER;
  ctx.lineWidth = Math.max(1.5, r * 0.022);
  ctx.stroke();

  hub(ctx, cx, cy, r * 0.07);
  label(ctx, 'HDG', cx, cy + r * 0.34, r * 0.12, MARK_DIM);
  window_(ctx, fmtHeading(data.headingDeg), cx, cy + r * 0.56, r * 0.5, r * 0.2, MARK, r * 0.16);
}

// --- 5. vertical speed -------------------------------------------------------

/** Vertical speed indicator: a centred zero with a needle that goes either way. */
export function drawVerticalSpeed(ctx: Ctx, w: number, h: number, input: GaugeInput): void {
  const { data, units } = input;
  const { cx, cy, r } = dial(ctx, w, h);
  bezel(ctx, cx, cy, r);

  const vs = units.verticalSpeed(data.verticalSpeedMs);
  const full = units.vsFullScale;
  const sweep = 300;
  const start = -150;

  for (let v = -full; v <= full; v += full / 10) {
    const major = Math.abs(v % (full / 2)) < 1e-6;
    const a = valueAngle(v, -full, full, start, sweep);
    tick(ctx, cx, cy, a, r * (major ? 0.72 : 0.8), r * 0.86, major ? 2 : 1, major ? MARK : MARK_DIM);
    if (major) {
      const t = toRad(a);
      const shown = units.key === 'imperial' ? Math.abs(v) / 100 : Math.abs(v) / 100;
      label(ctx, fmt(shown, 1), cx + Math.cos(t) * r * 0.56, cy + Math.sin(t) * r * 0.56, r * 0.16, MARK, '700');
    }
  }

  // Climb and descent sectors, tinted so the eye finds them without counting.
  band(ctx, cx, cy, r * 0.9, start, valueAngle(0, -full, full, start, sweep), Math.max(1.5, r * 0.05), 'rgba(75,201,107,0.55)');
  band(ctx, cx, cy, r * 0.9, valueAngle(0, -full, full, start, sweep), start + sweep, Math.max(1.5, r * 0.05), 'rgba(226,84,61,0.45)');

  label(ctx, 'VERTICAL SPEED', cx, cy - r * 0.4, r * 0.11, MARK_DIM);
  label(ctx, units.vsLabel, cx, cy - r * 0.26, r * 0.1, MARK_DIM);
  window_(ctx, fmtVerticalSpeed(data.verticalSpeedMs, units), cx, cy + r * 0.5, r * 0.74, r * 0.2, MARK, r * 0.14);

  needle(ctx, cx, cy, valueAngle(vs, -full, full, start, sweep), r * 0.72, r * 0.14, Math.max(3, r * 0.05));
  hub(ctx, cx, cy, r * 0.07);
}

// --- 6. tachometer -----------------------------------------------------------

/** Engine revolutions per minute, with the green arc and the red line. */
export function drawTachometer(ctx: Ctx, w: number, h: number, input: GaugeInput): void {
  const { data, spec } = input;
  const { cx, cy, r } = dial(ctx, w, h);
  bezel(ctx, cx, cy, r);

  const e = spec.engine;
  const max = e.maxRpm;
  const sweep = 300;
  const start = -150;
  const vw = Math.max(1.5, r * 0.06);

  band(ctx, cx, cy, r * 0.86, valueAngle(e.idleRpm, 0, max, start, sweep), valueAngle(2450, 0, max, start, sweep), vw, GREEN);
  band(ctx, cx, cy, r * 0.86, valueAngle(2450, 0, max, start, sweep), valueAngle(max, 0, max, start, sweep), vw, RED);

  for (let v = 0; v <= max; v += 200) {
    const major = v % 500 === 0;
    const a = valueAngle(v, 0, max, start, sweep);
    tick(ctx, cx, cy, a, r * (major ? 0.72 : 0.79), r * 0.84, major ? 2 : 1, major ? MARK : MARK_DIM);
    if (major) {
      const t = toRad(a);
      label(ctx, String(v / 100), cx + Math.cos(t) * r * 0.56, cy + Math.sin(t) * r * 0.56, r * 0.19, MARK, '700');
    }
  }

  // Above the hub rather than up in the numeral ring: at the size these dials
  // are drawn the "10" and "15" numerals crowd the top of the face, and a
  // caption placed out among them lands on top of the "10".
  label(ctx, 'RPM ×100', cx, cy - r * 0.24, r * 0.11, MARK_DIM);
  label(ctx, data.engine.state === 'OFF' ? 'ENGINE OFF' : data.engine.state, cx, cy + r * 0.3, r * 0.12,
    data.engine.state === 'RUNNING' ? GREEN : data.engine.state === 'FAILING' ? RED : MARK_DIM);
  window_(ctx, fmt(data.engine.rpm), cx, cy + r * 0.54, r * 0.6, r * 0.2, MARK, r * 0.16);

  needle(ctx, cx, cy, valueAngle(data.engine.rpm, 0, max, start, sweep), r * 0.7, r * 0.15, Math.max(3, r * 0.05));
  hub(ctx, cx, cy, r * 0.07);
}

// --- 7. power ----------------------------------------------------------------

/**
 * Power lever and manifold pressure. The throttle is a valve, so what it is worth
 * is not the lever position but the pressure it has pulled into the engine - both
 * are shown, and they disagree at altitude, which is the lesson.
 */
export function drawPower(ctx: Ctx, w: number, h: number, input: GaugeInput): void {
  const { data, controls } = input;
  const pad = 6;
  const barW = Math.min(w * 0.26, 26);
  const barH = h - pad * 2 - 26;
  const x = pad + 6;
  const y = pad + 18;

  ctx.fillStyle = '#05080c';
  ctx.fillRect(x, y, barW, barH);
  ctx.strokeStyle = '#2c333d';
  ctx.lineWidth = 1;
  ctx.strokeRect(x, y, barW, barH);

  const frac = Math.max(0, Math.min(1, controls.throttle));
  const fill = ctx.createLinearGradient(0, y + barH, 0, y);
  fill.addColorStop(0, '#2f6f45');
  fill.addColorStop(0.7, GREEN);
  fill.addColorStop(1, AMBER);
  ctx.fillStyle = fill;
  ctx.fillRect(x + 1, y + barH * (1 - frac) + 1, barW - 2, barH * frac - 2);

  // The handle.
  const hy = y + barH * (1 - frac);
  ctx.fillStyle = '#dfe6ee';
  ctx.fillRect(x - 4, hy - 3, barW + 8, 6);
  ctx.fillStyle = '#8b96a3';
  ctx.fillRect(x - 4, hy - 1, barW + 8, 2);

  label(ctx, 'THROTTLE', x + barW / 2, pad + 8, 10, MARK_DIM);
  label(ctx, `${fmt(frac * 100)}%`, x + barW / 2, y + barH + 12, 12, MARK, '700');

  const tx = x + barW + 14;
  const tw = w - tx - pad;
  label(ctx, 'MANIFOLD', tx + tw / 2, pad + 8, 10, MARK_DIM, '600');
  // One window per third of the column, caption and value together. At strip
  // height there is room for a single line of type per row: a caption above its
  // value collides with the window under it, so the caption rides inside the
  // window ("HEAT OFF", "MIX 100%") and the rows stay disjoint by construction.
  const rowH = barH / 3;
  const winH = Math.max(10, rowH - 3);
  const winFont = Math.max(9, Math.min(12, winH - 4));
  const mx = tx + tw / 2;
  window_(ctx, `${fmt(data.engine.manifoldInHg, 1)} INHG`, mx, y + rowH * 0.5, tw - 4, winH, MARK, winFont);
  window_(ctx, `HEAT ${controls.carbHeat ? 'ON' : 'OFF'}`, mx, y + rowH * 1.5, tw - 4, winH, controls.carbHeat ? AMBER : MARK_DIM, winFont);
  window_(ctx, `MIX ${fmt(controls.mixture * 100)}%`, mx, y + rowH * 2.5, tw - 4, winH, MARK, winFont);
}

// --- 8. fuel -----------------------------------------------------------------

/** Fuel quantity. One tank in this aeroplane, so the gauge is one gauge. */
export function drawFuel(ctx: Ctx, w: number, h: number, input: GaugeInput): void {
  const { data, spec } = input;
  const { cx, cy, r } = dial(ctx, w, h);
  bezel(ctx, cx, cy, r);

  const capacity = spec.engine.fuelCapacityL;
  const usable = capacity - spec.engine.unusableFuelL;
  const remaining = data.fuelLitres;
  const sweep = 250;
  const start = -135;
  const vw = Math.max(1.5, r * 0.06);

  band(ctx, cx, cy, r * 0.86, valueAngle(0, 0, capacity, start, sweep), valueAngle(usable, 0, capacity, start, sweep), vw, GREEN);
  band(ctx, cx, cy, r * 0.86, valueAngle(usable, 0, capacity, start, sweep), valueAngle(capacity, 0, capacity, start, sweep), vw, AMBER);

  const marks: [number, string][] = [[0, 'E'], [usable / 2, '½'], [capacity, 'F']];
  for (const [value, text] of marks) {
    const a = valueAngle(value, 0, capacity, start, sweep);
    tick(ctx, cx, cy, a, r * 0.72, r * 0.84, 2, MARK);
    const t = toRad(a);
    label(ctx, text, cx + Math.cos(t) * r * 0.58, cy + Math.sin(t) * r * 0.58, r * 0.17, MARK, '700');
  }

  label(ctx, 'FUEL', cx, cy - r * 0.38, r * 0.12, MARK_DIM);
  const low = remaining < spec.engine.unusableFuelL * 1.5;
  // The unit rides inside the window and the flow rate is not here at all. At
  // the size this dial is drawn there is one line of type that fits between the
  // needle and the rim, and "113 L" says more than "113" with LITRES under it
  // and a flow rate on top of both. The flow has its own row on the engine
  // tile, next to the other engine numbers it belongs with.
  window_(ctx, `${fmt(remaining)} L`, cx, cy + r * 0.42, r * 0.62, r * 0.22, low ? AMBER : MARK, r * 0.15);

  needle(ctx, cx, cy, valueAngle(remaining, 0, capacity, start, sweep), r * 0.7, r * 0.14, Math.max(3, r * 0.045));
  hub(ctx, cx, cy, r * 0.07);
}

// --- 9. flaps ----------------------------------------------------------------

/**
 * Flap position indicator. Two numbers, and the difference between them is the
 * point: where the lever is commanded, and where the surfaces actually are. The
 * surfaces take a couple of seconds to travel, so the two disagree for a moment
 * every time the handle moves, and the indicator says so.
 */
export function drawFlaps(ctx: Ctx, w: number, h: number, input: GaugeInput): void {
  const { data } = input;
  const pad = 8;
  label(ctx, 'FLAPS', w / 2, pad + 4, 11, MARK_DIM);

  const detents = FLAP_SETTINGS.length - 1;
  const left = pad + 6;
  const right = w - pad - 6;
  const y = h * 0.46;
  ctx.strokeStyle = '#2c333d';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(left, y);
  ctx.lineTo(right, y);
  ctx.stroke();

  for (let i = 0; i <= detents; i++) {
    const x = left + ((right - left) * i) / detents;
    ctx.beginPath();
    ctx.arc(x, y, 3, 0, Math.PI * 2);
    ctx.fillStyle = '#4c5765';
    ctx.fill();
    label(ctx, FLAP_SETTINGS[i].label, x, y + 14, 10, MARK_DIM);
  }

  // Commanded detent.
  const commandedX = left + ((right - left) * data.flapCommand) / detents;
  ctx.beginPath();
  ctx.moveTo(commandedX, y - 9);
  ctx.lineTo(commandedX - 5, y - 17);
  ctx.lineTo(commandedX + 5, y - 17);
  ctx.closePath();
  ctx.fillStyle = MARK_DIM;
  ctx.fill();

  // Actual actuator position.
  const actualX = left + ((right - left) * Math.max(0, Math.min(detents, data.flapPosition))) / detents;
  ctx.beginPath();
  ctx.arc(actualX, y, 6, 0, Math.PI * 2);
  ctx.fillStyle = Math.abs(actualX - commandedX) > 1 ? AMBER : GREEN;
  ctx.fill();
  ctx.strokeStyle = '#0b0e12';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  label(ctx, `${fmt(FLAP_SETTINGS[Math.round(data.flapPosition)]?.degrees ?? 0)}°`, w / 2, h - 14, 12, MARK, '700');
}

// --- 10. landing gear --------------------------------------------------------

/**
 * Gear position lights. Three wheels, three lamps, and the colour comes from the
 * the actuator position the flight model reports - not from the switch, which is
 * how a real indicator behaves and how a student learns to check it.
 */
export function drawGear(ctx: Ctx, w: number, h: number, input: GaugeInput): void {
  const { data } = input;
  const pad = 8;
  label(ctx, 'LANDING GEAR', w / 2, pad + 4, 11, MARK_DIM);

  const position = Math.max(0, Math.min(1, data.gearPosition));
  const down = position > 0.97;
  const moving = !down && position > 0.03;
  const colour = down ? GREEN : moving ? AMBER : RED;
  const state = down ? 'DOWN' : moving ? 'IN TRANSIT' : 'UP';

  const wheelR = Math.min(w / 9, h / 6);
  const centres: [number, number][] = [
    [w / 2, h * 0.42],
    [w * 0.26, h * 0.66],
    [w * 0.74, h * 0.66],
  ];
  centres.forEach(([x, y], index) => {
    ctx.beginPath();
    ctx.arc(x, y, wheelR, 0, Math.PI * 2);
    ctx.fillStyle = '#161b22';
    ctx.fill();
    ctx.strokeStyle = down ? colour : '#39414c';
    ctx.lineWidth = 2.5;
    ctx.stroke();
    // The oleo shows how far the leg has come out: a real indicator cannot tell
    // a wheel that is down from one that is still moving, so neither can this.
    ctx.beginPath();
    ctx.arc(x, y - wheelR * (1 - position), wheelR * 0.42, 0, Math.PI * 2);
    ctx.fillStyle = colour;
    ctx.globalAlpha = down ? 0.9 : 0.35 + 0.5 * position;
    ctx.fill();
    ctx.globalAlpha = 1;
    if (index === 0) label(ctx, 'N', x, y + wheelR + 9, 9, MARK_DIM);
    if (index === 1) label(ctx, 'L', x, y + wheelR + 9, 9, MARK_DIM);
    if (index === 2) label(ctx, 'R', x, y + wheelR + 9, 9, MARK_DIM);
  });

  label(ctx, state, w / 2, h - 12, 12, colour, '700');
}

// --- 11. engine status -------------------------------------------------------

/**
 * Engine monitoring: the electrical state, the temperatures and the fuel flow,
 * all read from the model. This is the gauge that tells the student why the
 * engine quit, which is the difference between a failure and a frustration.
 */
export function drawEngineStatus(ctx: Ctx, w: number, h: number, input: GaugeInput): void {
  const { data, controls } = input;
  const pad = 8;

  const state = data.engine.state;
  const colour = state === 'RUNNING' ? GREEN : state === 'FAILING' || state === 'CRANKING' ? AMBER : MARK_DIM;

  const rows: [string, string, string][] = [
    ['MASTER', controls.master ? 'ON' : 'OFF', controls.master ? GREEN : MARK_DIM],
    ['MAGS', controls.magnetos, controls.magnetos === 'BOTH' ? MARK : controls.magnetos === 'OFF' ? RED : AMBER],
    ['OIL', `${fmt(data.engine.oilTempC)}°C`, data.engine.oilTempC > 115 ? AMBER : MARK_DIM],
    ['CHT', `${fmt(data.engine.chtC)}°C`, data.engine.chtC > 250 ? RED : data.engine.chtC > 200 ? AMBER : MARK_DIM],
    ['FLOW', `${fmt(data.engine.fuelFlowLph)} L/H`, MARK_DIM],
    ['FUEL', `${fmt(data.fuelLitres)} L`, data.fuelLitres < 20 ? AMBER : MARK_DIM],
  ];

  // In a strip that is three tiles wide the readings go in two columns beside
  // the header instead of six rows down the middle of it. Six rows of ten pixel
  // type do not fit in a strip this short, and a table squeezed into six rows
  // is a table nobody can read at a glance.
  if (w > h * 2) {
    const headW = Math.min(136, w * 0.3);
    label(ctx, 'ENGINE', pad + headW / 2, pad + 14, 11, MARK_DIM);
    label(ctx, state, pad + headW / 2, pad + 33, 15, colour, '700');
    if (controls.starter) label(ctx, 'STARTING', pad + headW / 2, pad + 52, 10, AMBER);

    const top = pad + 6;
    const colW = (w - headW - pad * 3) / 2;
    const rowH = (h - top * 2) / 3;
    rows.forEach(([name, value, valueColour], index) => {
      const x = pad + headW + pad + (index < 3 ? 0 : colW);
      const y = top + rowH * (index % 3) + rowH / 2;
      label(ctx, name, x, y, 10, MARK_DIM, '600', 'left');
      label(ctx, value, x + colW - pad, y, 11, valueColour, '700', 'right');
    });
    return;
  }

  label(ctx, 'ENGINE', w / 2, pad + 4, 11, MARK_DIM);
  label(ctx, state, w / 2, pad + 18, 13, colour, '700');

  // The starter notice gets its own line of space rather than landing on top of
  // the last reading.
  const foot = controls.starter ? 16 : 8;
  const top = pad + 30;
  const rowH = (h - top - foot) / rows.length;
  rows.forEach(([name, value, valueColour], index) => {
    const y = top + rowH * index + rowH / 2;
    label(ctx, name, pad + 4, y, 10, MARK_DIM, '600', 'left');
    label(ctx, value, w - pad - 4, y, 11, valueColour, '700', 'right');
  });

  if (controls.starter) {
    label(ctx, 'STARTING', w / 2, h - 8, 10, AMBER);
  }
}

/**
 * All eleven instruments, in the order and sizes the panel lays them out.
 *
 * `wide` marks the rectangular tiles; `cols` is how many of the panel's six
 * columns they take. The six round instruments fill the first row exactly, and
 * the strips underneath are sized so that every cell is filled - power and fuel
 * and flaps make six columns between them, and gear and engine make six more.
 * A grid with holes in it looks like a panel missing instruments.
 */
export const INSTRUMENTS = [
  { key: 'airspeed', label: 'Airspeed', draw: drawAirspeed },
  { key: 'attitude', label: 'Attitude', draw: drawAttitude },
  { key: 'altimeter', label: 'Altimeter', draw: drawAltimeter },
  { key: 'heading', label: 'Heading', draw: drawHeading },
  { key: 'verticalSpeed', label: 'Vertical speed', draw: drawVerticalSpeed },
  { key: 'tachometer', label: 'Tachometer', draw: drawTachometer },
  { key: 'power', label: 'Power', draw: drawPower, wide: true, cols: 2 },
  { key: 'fuel', label: 'Fuel', draw: drawFuel },
  { key: 'flaps', label: 'Flaps', draw: drawFlaps, wide: true, cols: 3 },
  { key: 'gear', label: 'Gear', draw: drawGear, wide: true, cols: 3 },
  { key: 'engineStatus', label: 'Engine', draw: drawEngineStatus, wide: true, cols: 3 },
] as const;

export type InstrumentKey = (typeof INSTRUMENTS)[number]['key'];

/** Quality decides how often the panel repaints: a slow machine gets fewer frames. */
export const PANEL_REPAINT_INTERVAL_S: Record<QualityLevel, number> = {
  low: 1 / 15,
  medium: 1 / 30,
  high: 1 / 60,
};