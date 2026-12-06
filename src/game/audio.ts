/**
 * Synthesised audio.
 *
 * Everything is generated at runtime with the Web Audio API: no sample files,
 * no network requests, nothing to load. The engine note tracks real RPM, the
 * wind tracks real airspeed, and every cue is driven by something the simulation
 * actually reported - a sound that plays on a timer instead of on a condition is
 * a sound the player learns to ignore.
 *
 * The context is created lazily on the first user gesture, because browsers
 * refuse to start one before that, and every node is torn down again when the
 * session ends.
 */

import type { EngineSnapshot } from '../sim/engine';

export interface AudioSettings {
  volume: number;
  muted: boolean;
}

interface WindLayers {
  gain: GainNode;
  filter: BiquadFilterNode;
}

export class AudioEngine {
  private context: AudioContext | null = null;
  private master: GainNode | null = null;
  private settings: AudioSettings = { volume: 0.7, muted: false };

  // Engine: two sawtooth oscillators an octave apart plus a roughness LFO.
  private engineOscillators: OscillatorNode[] = [];
  private engineGain: GainNode | null = null;
  private engineFilter: BiquadFilterNode | null = null;
  private rumbleGain: GainNode | null = null;

  // Wind: filtered noise whose brightness and level follow airspeed.
  private wind: WindLayers | null = null;

  private stallOscillator: OscillatorNode | null = null;
  private stallGain: GainNode | null = null;
  private started = false;
  private lastGearState: 'DOWN' | 'UP' | 'MOVING' = 'DOWN';
  private lastBrake = 0;
  private disposed = false;

  /** True once the context is running; false until the player has interacted. */
  get ready(): boolean {
    return this.started && this.context?.state === 'running';
  }

  setSettings(settings: AudioSettings): void {
    this.settings = { ...settings };
    this.applyVolume();
  }

  private applyVolume(): void {
    if (!this.master || !this.context) return;
    const target = this.settings.muted ? 0 : this.settings.volume * 0.9;
    this.master.gain.setTargetAtTime(target, this.context.currentTime, 0.05);
  }

  /** Must be called from a user gesture (a click or a key press). */
  async start(): Promise<void> {
    if (this.started || this.disposed) return;
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    try {
      this.context = new Ctor();
    } catch {
      return;
    }
    const context = this.context;
    if (context.state === 'suspended') {
      try {
        await context.resume();
      } catch {
        // Stay silent rather than fight the browser.
      }
    }

    this.master = context.createGain();
    this.master.gain.value = 0;
    this.master.connect(context.destination);
    this.applyVolume();

    this.buildEngine(context);
    this.buildWind(context);
    this.buildStallHorn(context);
    this.started = true;
  }

  private noiseBuffer(context: AudioContext, seconds = 2): AudioBuffer {
    const length = Math.floor(context.sampleRate * seconds);
    const buffer = context.createBuffer(1, length, context.sampleRate);
    const data = buffer.getChannelData(0);
    let last = 0;
    for (let i = 0; i < length; i++) {
      // Pink-ish noise: white noise filtered by a one-pole smoother sounds far
      // more like wind than raw white noise does.
      const white = Math.random() * 2 - 1;
      last = 0.97 * last + 0.03 * white;
      data[i] = last * 3.5;
    }
    return buffer;
  }

  private buildEngine(context: AudioContext): void {
    this.engineGain = context.createGain();
    this.engineGain.gain.value = 0;
    this.engineFilter = context.createBiquadFilter();
    this.engineFilter.type = 'lowpass';
    this.engineFilter.frequency.value = 900;
    this.engineFilter.Q.value = 0.8;
    this.engineGain.connect(this.engineFilter);
    this.engineFilter.connect(this.master!);

    // A four-cylinder engine is not a pure tone: the fundamental plus a weak
    // second harmonic and a sub-octave thump reads as a small aircraft engine.
    const harmonics: { ratio: number; gain: number; type: OscillatorType }[] = [
      { ratio: 1, gain: 0.5, type: 'sawtooth' },
      { ratio: 0.5, gain: 0.35, type: 'triangle' },
      { ratio: 2, gain: 0.16, type: 'square' },
    ];
    for (const harmonic of harmonics) {
      const osc = context.createOscillator();
      osc.type = harmonic.type;
      osc.frequency.value = 60 * harmonic.ratio;
      const gain = context.createGain();
      gain.gain.value = harmonic.gain;
      osc.connect(gain);
      gain.connect(this.engineGain);
      osc.start();
      this.engineOscillators.push(osc);
      (osc as OscillatorNode & { __ratio?: number }).__ratio = harmonic.ratio;
    }

    // Rough idle: amplitude modulation whose depth follows the engine's roughness.
    const rumble = context.createBufferSource();
    rumble.buffer = this.noiseBuffer(context, 3);
    rumble.loop = true;
    this.rumbleGain = context.createGain();
    this.rumbleGain.gain.value = 0;
    const rumbleFilter = context.createBiquadFilter();
    rumbleFilter.type = 'bandpass';
    rumbleFilter.frequency.value = 120;
    rumbleFilter.Q.value = 1.2;
    rumble.connect(rumbleFilter);
    rumbleFilter.connect(this.rumbleGain);
    this.rumbleGain.connect(this.engineGain);
    rumble.start();
  }

  private buildWind(context: AudioContext): void {
    const source = context.createBufferSource();
    source.buffer = this.noiseBuffer(context, 4);
    source.loop = true;
    const filter = context.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = 400;
    filter.Q.value = 0.6;
    const gain = context.createGain();
    gain.gain.value = 0;
    source.connect(filter);
    filter.connect(gain);
    gain.connect(this.master!);
    source.start();
    this.wind = { gain, filter };
  }

  private buildStallHorn(context: AudioContext): void {
    // The real horn is a square-ish tone around 400 Hz; the simulator uses the
    // same idea because it is what the player will be looking for.
    this.stallOscillator = context.createOscillator();
    this.stallOscillator.type = 'square';
    this.stallOscillator.frequency.value = 420;
    this.stallGain = context.createGain();
    this.stallGain.gain.value = 0;
    this.stallOscillator.connect(this.stallGain);
    this.stallGain.connect(this.master!);
    this.stallOscillator.start();
  }

  /**
   * Push the current flight state into the mix. Called once per frame; the
   * parameters are smoothed by the audio thread itself, so this stays cheap.
   */
  update(frame: {
    engine: EngineSnapshot;
    airspeedMs: number;
    groundSpeedMs: number;
    onGround: boolean;
    stalled: boolean;
    stallSeverity: number;
    gearMoving: boolean;
    brake: number;
  }): void {
    if (!this.ready || !this.context) return;
    const now = this.context.currentTime;
    const tc = 0.08;

    // --- engine -------------------------------------------------------------
    if (this.engineGain && this.engineOscillators.length) {
      const rpm = Math.max(0, frame.engine.rpm);
      // Firing frequency: RPM over 60 gives revolutions per second; a four cylinder
      // fires twice per revolution, which is the note the player actually hears.
      const firingHz = Math.max(18, Math.min(400, (rpm / 60) * 2));
      for (const osc of this.engineOscillators) {
        const ratio = (osc as OscillatorNode & { __ratio?: number }).__ratio ?? 1;
        osc.frequency.setTargetAtTime(firingHz * ratio, now, tc);
      }
      const running = frame.engine.state === 'RUNNING' || frame.engine.producingPower;
      const level = running ? 0.05 + 0.16 * Math.min(1, frame.engine.rpmFraction * 1.4) + 0.1 * frame.engine.powerW / 160000 : 0;
      this.engineGain.gain.setTargetAtTime(level, now, 0.12);
      if (this.engineFilter) {
        this.engineFilter.frequency.setTargetAtTime(500 + 2200 * Math.min(1, frame.engine.rpmFraction), now, tc);
      }
      if (this.rumbleGain) {
        this.rumbleGain.gain.setTargetAtTime(running ? 0.12 + frame.engine.roughness * 0.5 : 0, now, 0.1);
      }
    }

    // --- wind ---------------------------------------------------------------
    if (this.wind) {
      const speed = frame.onGround ? frame.groundSpeedMs : frame.airspeedMs;
      const fraction = Math.min(1, speed / 70);
      this.wind.gain.gain.setTargetAtTime(0.02 + 0.3 * fraction * fraction, now, 0.15);
      this.wind.filter.frequency.setTargetAtTime(280 + 1400 * fraction, now, 0.15);
    }

    // --- stall horn ---------------------------------------------------------
    if (this.stallGain) {
      const audible = frame.stalled || frame.stallSeverity > 0.15;
      const level = audible ? 0.06 + 0.1 * Math.min(1, frame.stallSeverity) : 0;
      this.stallGain.gain.setTargetAtTime(level, now, 0.04);
    }

    // --- gear ---------------------------------------------------------------
    const gearState = frame.gearMoving ? 'MOVING' : 'DOWN';
    if (gearState !== this.lastGearState && gearState === 'MOVING') this.gearMotor();
    this.lastGearState = gearState;

    // --- brakes -------------------------------------------------------------
    if (frame.brake > 0.15 && this.lastBrake <= 0.15) this.squeal(true);
    if (frame.brake <= 0.05 && this.lastBrake > 0.05) this.squeal(false);
    this.lastBrake = frame.brake;
  }

  /** A short filtered-noise burst: gear motor, tyre squeal, touchdown thump. */
  private burst(options: { frequency: number; q: number; duration: number; level: number; type?: BiquadFilterType }): void {
    if (!this.ready || !this.context || !this.master) return;
    const context = this.context;
    const source = context.createBufferSource();
    source.buffer = this.noiseBuffer(context, 0.5);
    const filter = context.createBiquadFilter();
    filter.type = options.type ?? 'bandpass';
    filter.frequency.value = options.frequency;
    filter.Q.value = options.q;
    const gain = context.createGain();
    const now = context.currentTime;
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(options.level, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + options.duration);
    source.connect(filter);
    filter.connect(gain);
    gain.connect(this.master);
    source.start(now);
    source.stop(now + options.duration + 0.05);
    source.onended = () => {
      source.disconnect();
      filter.disconnect();
      gain.disconnect();
    };
  }

  private tone(frequency: number, duration: number, level: number, type: OscillatorType = 'sine'): void {
    if (!this.ready || !this.context || !this.master) return;
    const context = this.context;
    const osc = context.createOscillator();
    osc.type = type;
    osc.frequency.value = frequency;
    const gain = context.createGain();
    const now = context.currentTime;
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(level, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(this.master);
    osc.start(now);
    osc.stop(now + duration + 0.05);
    osc.onended = () => {
      osc.disconnect();
      gain.disconnect();
    };
  }

  private gearMotor(): void {
    this.burst({ frequency: 320, q: 3, duration: 1.6, level: 0.12 });
  }

  private squeal(on: boolean): void {
    if (on) this.burst({ frequency: 1800, q: 8, duration: 0.5, level: 0.05 });
  }

  touchdown(impactGs: number): void {
    const strength = Math.min(1, impactGs / 4);
    this.burst({ frequency: 90 + 120 * strength, q: 1.2, duration: 0.25 + 0.3 * strength, level: 0.12 + 0.35 * strength, type: 'lowpass' });
    if (impactGs > 1.5) this.burst({ frequency: 2200, q: 6, duration: 0.3, level: 0.08 * strength });
  }

  /** The starter motor turning the engine over, then the moment it catches. */
  crank(): void {
    this.burst({ frequency: 200, q: 2, duration: 1.1, level: 0.1, type: 'lowpass' });
  }

  engineCaught(): void {
    this.tone(140, 0.35, 0.12, 'sawtooth');
  }

  /** Instructor chime: two notes, quiet enough not to become a nuisance. */
  chime(): void {
    this.tone(880, 0.16, 0.05);
    window.setTimeout(() => this.tone(1320, 0.2, 0.04), 110);
  }

  /** Lesson complete / landing graded: a short ascending arpeggio. */
  success(): void {
    this.tone(660, 0.18, 0.06);
    window.setTimeout(() => this.tone(880, 0.18, 0.06), 130);
    window.setTimeout(() => this.tone(1100, 0.3, 0.06), 260);
  }

  failure(): void {
    this.tone(320, 0.3, 0.07, 'triangle');
    window.setTimeout(() => this.tone(220, 0.45, 0.07, 'triangle'), 180);
  }

  click(): void {
    this.tone(1200, 0.04, 0.03, 'square');
  }

  dispose(): void {
    this.disposed = true;
    for (const osc of this.engineOscillators) {
      try {
        osc.stop();
        osc.disconnect();
      } catch {
        // Already stopped.
      }
    }
    this.engineOscillators = [];
    try {
      this.stallOscillator?.stop();
    } catch {
      // Already stopped.
    }
    this.context?.close().catch(() => undefined);
    this.context = null;
    this.master = null;
    this.started = false;
  }
}