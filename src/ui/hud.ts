/**
 * The supplementary heads-up display.
 *
 * The analog panel is the aeroplane's instruments; this is the pilot's quick
 * glance - the four numbers that decide whether an approach is stabilised, and
 * the warnings that must not be missed. It reads the same flight data as the
 * gauges, drawn in DOM rather than canvas because it changes shape with the
 * window and has to stay legible at a glance.
 */

import type { FlightData } from '../sim/aircraft';
import type { Controls } from '../sim/controls';
import { FLAP_SETTINGS } from '../sim/controls';
import type { InstructorSeverity } from '../game/instructor';
import { fmt, fmtAltitude, fmtHeading, fmtSpeed, fmtVerticalSpeed, unitsFor, type UnitSystem } from './units';

/** A readout that only touches the DOM when its number actually changes. */
class Readout {
  private last = '';
  constructor(
    private readonly element: HTMLElement,
    private readonly format: () => string,
  ) {}

  flush(): void {
    const text = this.format();
    if (text === this.last) return;
    this.last = text;
    this.element.textContent = text;
  }

  /** Forget what was written, so the next flush rewrites it. */
  invalidate(): void {
    this.last = '';
  }
}

export class Hud {
  private readonly root: HTMLElement;
  private readonly readouts: Readout[] = [];
  private visible = true;

  private readonly iasValue: HTMLElement;
  private readonly altValue: HTMLElement;
  private readonly vsValue: HTMLElement;
  private readonly hdgValue: HTMLElement;
  private readonly pitchValue: HTMLElement;
  private readonly bankValue: HTMLElement;
  private readonly aglValue: HTMLElement;
  private readonly throttleFill: HTMLElement;
  private readonly throttleValue: HTMLElement;
  private readonly stallBar: HTMLElement;
  private readonly rollBar: HTMLElement;
  private readonly chips: Record<string, HTMLElement> = {};
  private readonly banner: HTMLElement;
  private readonly bannerText: HTMLElement;

  constructor(root: HTMLElement) {
    this.root = root;
    root.innerHTML = `
      <div class="hud__tape hud__tape--left">
        <div class="hud__label">IAS</div>
        <div class="hud__big" data-k="ias">--</div>
        <div class="hud__stall"><div class="hud__stall-fill" data-k="stall"></div></div>
      </div>
      <div class="hud__tape hud__tape--right">
        <div class="hud__label">ALT</div>
        <div class="hud__big" data-k="alt">--</div>
        <div class="hud__sub" data-k="vs">--</div>
        <div class="hud__sub hud__sub--dim" data-k="agl">AGL --</div>
      </div>
      <div class="hud__tape hud__tape--top">
        <div class="hud__label">HDG</div>
        <div class="hud__big" data-k="hdg">---</div>
        <div class="hud__attitude">
          <span>PITCH <b data-k="pitch">0</b>°</span>
          <span>BANK <b data-k="bank">0</b>°</span>
          <div class="hud__roll"><div class="hud__roll-fill" data-k="roll"></div></div>
        </div>
      </div>
      <div class="hud__tape hud__tape--bottom">
        <div class="hud__throttle">
          <div class="hud__label">THR</div>
          <div class="hud__bar"><div class="hud__bar-fill" data-k="throttleFill"></div></div>
          <div class="hud__sub" data-k="throttle">0%</div>
        </div>
        <div class="hud__chips" data-k="chips"></div>
      </div>
      <div class="hud__banner" data-k="banner" hidden>
        <span data-k="bannerText"></span>
      </div>
    `;

    const pick = (key: string): HTMLElement => {
      const element = root.querySelector<HTMLElement>(`[data-k="${key}"]`);
      if (!element) throw new Error(`HUD is missing the ${key} element`);
      return element;
    };

    this.iasValue = pick('ias');
    this.altValue = pick('alt');
    this.vsValue = pick('vs');
    this.aglValue = pick('agl');
    this.hdgValue = pick('hdg');
    this.pitchValue = pick('pitch');
    this.bankValue = pick('bank');
    this.throttleFill = pick('throttleFill');
    this.throttleValue = pick('throttle');
    this.stallBar = pick('stall');
    this.rollBar = pick('roll');
    this.banner = pick('banner');
    this.bannerText = pick('bannerText');

    const chipHost = pick('chips');
    for (const key of ['gear', 'flaps', 'engine', 'master', 'fuel', 'brakes']) {
      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.dataset.k = key;
      chip.hidden = true;
      this.chips[key] = chip;
      chipHost.append(chip);
    }

    // The readouts are the only thing the HUD writes, and each writes when its
    // formatted text changes - a HUD that rewrites every element every frame is
    // the reason HUDs feel slow.
    this.readouts.push(
      new Readout(this.iasValue, () => fmtSpeed(this.data?.iasMs ?? 0, this.units)),
      new Readout(this.altValue, () => fmtAltitude(this.data?.altitudeM ?? 0, this.units)),
      new Readout(this.vsValue, () => `${fmtVerticalSpeed(this.data?.verticalSpeedMs ?? 0, this.units)} ${this.units.vsLabel}`),
      new Readout(this.aglValue, () => `AGL ${fmtAltitude(this.data?.aglM ?? 0, this.units)} ${this.units.altitudeLabel}`),
      new Readout(this.hdgValue, () => fmtHeading(this.data?.headingDeg ?? 0)),
      new Readout(this.pitchValue, () => fmt(this.data?.pitchDeg ?? 0)),
      new Readout(this.bankValue, () => fmt(this.data?.bankDeg ?? 0)),
      new Readout(this.throttleValue, () => `${fmt((this.controls?.throttle ?? 0) * 100)}%`),
    );
  }

  private data: FlightData | null = null;
  private controls: Controls | null = null;
  private units: UnitSystem = unitsFor('imperial');
  private bannerSeverity: InstructorSeverity | null = null;

  setUnits(units: UnitSystem): void {
    this.units = units;
    // Formatted strings are cached per readout, so the unit change has to clear
    // them or the panel keeps showing the old units until the number moves.
    for (const readout of this.readouts) readout.invalidate();
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.root.hidden = !visible;
  }

  get isVisible(): boolean {
    return this.visible;
  }

  /** Banner for the most serious thing happening right now, or nothing. */
  setBanner(text: string | null, severity: InstructorSeverity | null = null): void {
    if (!text) {
      this.banner.hidden = true;
      this.bannerSeverity = null;
      return;
    }
    if (this.bannerText.textContent !== text || this.bannerSeverity !== severity) {
      this.bannerText.textContent = text;
      this.banner.hidden = false;
      this.banner.dataset.severity = severity ?? 'info';
      this.bannerSeverity = severity;
    }
  }

  update(data: FlightData, controls: Controls): void {
    this.data = data;
    this.controls = controls;
    if (!this.visible) return;
    for (const readout of this.readouts) readout.flush();

    // Airspeed approaching the stall: the bar fills as the aeroplane gets slow.
    const stallSpeed = Math.max(1, data.stallSpeedIasMs);
    const closeness = 1 - Math.min(1, Math.max(0, (data.iasMs - stallSpeed * 0.85) / (stallSpeed * 0.45)));
    this.stallBar.style.transform = `scaleX(${closeness.toFixed(3)})`;
    this.stallBar.classList.toggle('is-critical', data.stalled);

    // Roll position, for the corner of the eye that does not want to look at the
    // attitude indicator.
    const bank = Math.max(-1, Math.min(1, data.bankDeg / 45));
    this.rollBar.style.transform = `translateX(${(bank * 100).toFixed(1)}%)`;

    const throttle = Math.max(0, Math.min(1, controls.throttle));
    this.throttleFill.style.height = `${(throttle * 100).toFixed(1)}%`;

    this.chip('gear', data.gearDown ? (data.gearPosition > 0.97 ? 'GEAR DOWN' : 'GEAR MOVING') : 'GEAR UP',
      data.gearPosition > 0.97 ? 'good' : data.gearPosition > 0.03 ? 'warn' : 'bad', !data.onGround || data.aglM < 60);
    const flap = FLAP_SETTINGS[Math.round(data.flapPosition)] ?? FLAP_SETTINGS[0];
    this.chip('flaps', `FLAPS ${flap.label}`, data.flapCommand === Math.round(data.flapPosition) ? 'dim' : 'warn', data.flapPosition > 0.01);
    this.chip('engine', data.engine.state === 'OFF' ? 'ENGINE OFF' : data.engine.state,
      data.engine.state === 'RUNNING' ? 'good' : data.engine.state === 'FAILING' ? 'bad' : 'warn', true);
    this.chip('master', 'MASTER OFF', 'bad', !controls.master);
    this.chip('fuel', `FUEL ${fmt(data.fuelLitres)} L`, data.fuelLitres < 20 ? 'warn' : 'dim', data.fuelLitres < 20);
    const brakes = Math.max(controls.brakeLeft, controls.brakeRight, controls.parkingBrake ? 1 : 0);
    this.chip('brakes', controls.parkingBrake ? 'PARKING BRAKE' : 'BRAKES', 'warn', brakes > 0.05);
  }

  private chip(key: string, text: string, tone: string, show: boolean): void {
    const chip = this.chips[key];
    if (!chip) return;
    chip.hidden = !show;
    if (chip.dataset.tone !== tone) chip.dataset.tone = tone;
    if (chip.textContent !== text) chip.textContent = text;
  }
}