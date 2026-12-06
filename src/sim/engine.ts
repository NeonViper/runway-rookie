/**
 * Reciprocating engine + fixed pitch propeller model.
 *
 * Simplified but state-driven: the throttle sets a target RPM, the engine spools
 * toward it with a first order lag, available power falls off with density and
 * RPM, and the engine will not run at all unless it is either cranked by the
 * starter or already above the minimum self-sustaining speed. That gives the
 * player a real start sequence instead of a binary "engine on" flag.
 */

import { clamp, damp, smoothstep } from './math';
import type { AircraftSpec } from './spec';
import type { Controls } from './controls';

export type EngineState = 'OFF' | 'CRANKING' | 'RUNNING' | 'FAILING' | 'STOPPED';

export interface EngineSnapshot {
  state: EngineState;
  rpm: number;
  /** 0..1 fraction of redline. */
  rpmFraction: number;
  /** Manifold pressure in inches of mercury, the number the gauge shows. */
  manifoldInHg: number;
  /** Shaft power delivered to the propeller, W. */
  powerW: number;
  /** Thrust along the propeller axis, N. */
  thrustN: number;
  /** True once the engine is producing usable power. */
  producingPower: boolean;
  /** Fuel remaining, litres. */
  fuelLitres: number;
  /** Fuel flow, litres per hour. */
  fuelFlowLph: number;
  /** Oil temperature degrees C (cosmetic but reacts to power). */
  oilTempC: number;
  /** Cylinder head temperature degrees C. */
  chtC: number;
  /** Amplitude 0..1 of the rough idle, used by the audio engine. */
  roughness: number;
}

const INHG_PER_PA = 1 / 3386.39;

export class Engine {
  private rpm = 0;
  private fuel = 0;
  private oilTempC = 60;
  private chtC = 70;
  private state: EngineState = 'OFF';
  private starterTimeS = 0;
  private runningSinceTime = -1;
  /** Simulation time at which the engine last caught, for the start grace period. */
  private catchTimeS = -99;

  constructor(private spec: AircraftSpec) {
    this.fuel = spec.engine.fuelCapacityL;
  }

  /**
   * Bring the engine up to a warm idle without cranking it.
   *
   * Training scenarios that begin in the air, or with power already available,
   * need an engine that is running; making the player work through the start
   * sequence at the head of every lesson would be tedium rather than training.
   * The clock reference has to come from the caller because only the aircraft
   * knows what "now" is.
   */
  warmStart(timeS: number, fuelLitres?: number): void {
    this.reset(fuelLitres);
    this.state = 'RUNNING';
    this.rpm = this.spec.engine.idleRpm;
    this.runningSinceTime = timeS;
    this.catchTimeS = timeS;
    this.oilTempC = 78;
    this.chtC = 92;
  }

  reset(fuelLitres?: number): void {
    this.rpm = 0;
    this.fuel = fuelLitres ?? this.spec.engine.fuelCapacityL;
    this.oilTempC = 60;
    this.chtC = 70;
    this.state = 'OFF';
    this.starterTimeS = 0;
    this.runningSinceTime = -1;
    this.catchTimeS = -99;
  }

  get fuelLitres(): number {
    return this.fuel;
  }

  /**
   * Simulation time the engine last caught and started running, or -1 if it is
   * not running. The instructor and the training lessons both need to know how
   * long the engine has been up, and only the engine knows when that was.
   */
  get runningSince(): number {
    return this.runningSinceTime;
  }

  get rpmValue(): number {
    return this.rpm;
  }

  /** Refuel without touching the mechanical state. */
  setFuel(litres: number): void {
    this.fuel = clamp(litres, 0, this.spec.engine.fuelCapacityL);
  }

  /**
   * Advance the engine one physics step.
   * @param timeS simulation clock, used for start sequencing.
   */
  update(
    dt: number,
    timeS: number,
    controls: Controls,
    densityRatio: number,
    altitudeM: number,
    onGround: boolean,
    forwardSpeedMs = 0,
  ): EngineSnapshot {
    const e = this.spec.engine;
    const usableFuel = Math.max(0, this.fuel - e.unusableFuelL);
    const hasFuel = usableFuel > 0.15 && controls.master;

    // ---- state transitions -------------------------------------------------
    const magnetosOff = controls.magnetos === 'OFF';
    if (!hasFuel || magnetosOff) {
      if (this.state === 'RUNNING') this.state = 'FAILING';
    }

    switch (this.state) {
      case 'OFF':
        if (controls.starter && hasFuel && controls.magnetos !== 'OFF' && this.rpm < e.crankRpm * 1.8) {
          this.state = 'CRANKING';
          this.starterTimeS = 0;
        }
        break;
      case 'CRANKING':
        this.starterTimeS += dt;
        // The engine catches once it has been turned over long enough with a
        // little throttle and a rich mixture - roughly the real "hold the starter
        // and add a touch of power" procedure, minus the luck of a cold day.
        const canCatch =
          hasFuel &&
          controls.magnetos !== 'OFF' &&
          this.starterTimeS > 0.55 &&
          controls.throttle > 0.02 &&
          controls.mixture > 0.35;
        if (canCatch) {
          this.state = 'RUNNING';
          this.catchTimeS = timeS;
        } else if (!controls.starter) {
          // Button released before it caught: windmill down or catch if fast enough.
          if (this.rpm > e.minSelfSustainingRpm * 1.05 && canCatch) this.state = 'RUNNING';
          else this.state = 'OFF';
        }
        break;
      case 'RUNNING':
        if (!hasFuel || magnetosOff) this.state = 'FAILING';
        break;
      case 'FAILING':
        if (this.rpm < 60) {
          this.state = 'OFF';
          this.runningSinceTime = -1;
        }
        break;
      case 'STOPPED':
        this.state = 'OFF';
        break;
    }

    if (this.state === 'RUNNING' && this.runningSinceTime < 0) this.runningSinceTime = timeS;

    // ---- target RPM --------------------------------------------------------
    const density = clamp(densityRatio, 0.2, 1.2);
    const throttle = clamp(controls.throttle, 0, 1);
    // Rich mixture at altitude limits how much the engine can pull.
    const mixtureFactor = clamp(0.4 + 0.6 * controls.mixture, 0.3, 1);
    const carbFactor = controls.carbHeat ? 0.94 : 1;
    const producing = this.state === 'RUNNING';

    let targetRpm = 0;
    if (producing) {
      // A fixed pitch propeller only turns inside a fairly narrow band: the
      // engine idles at one end and sits near its maximum for anything past
      // about a third of the lever. That is why, on a trainer like this, the
      // manifold pressure gauge - not the tachometer - tells you the power.
      const rpmCurve = smoothstep(0.02, 0.45, throttle);
      targetRpm = e.idleRpm + (e.rpmAtFullThrottle - e.idleRpm) * rpmCurve;
      // Thinner air lets the engine pull slightly more RPM, a weak mixture caps
      // it, and carburettor heat costs a little.
      targetRpm *= (0.9 + 0.1 * density) * mixtureFactor * carbFactor;
    } else if (this.state === 'CRANKING') {
      targetRpm = e.crankRpm;
    }

    // ---- spool -------------------------------------------------------------
    if (producing) {
      this.rpm = damp(this.rpm, targetRpm, 1 / e.spoolTimeS, dt);
    } else if (this.state === 'CRANKING') {
      this.rpm = damp(this.rpm, targetRpm, 1.6, dt);
    } else {
      // Engine off or failing: the propeller windmills down - quickly while the
      // engine is still turning fast, slowly once friction and drag dominate.
      this.rpm = damp(this.rpm, 0, this.rpm > 250 ? 0.45 : 0.12, dt);
    }
    this.rpm = clamp(this.rpm, 0, e.maxRpm + 200);

    // An engine that cannot hold its own idle speed quits. The test is on the
    // *target* speed and only applies once the catch has had time to spool up,
    // because immediately after catching the RPM is still only starter speed.
    if (producing && timeS - this.catchTimeS > 1.5 && targetRpm < e.minSelfSustainingRpm) {
      this.state = 'FAILING';
    }

    // ---- manifold pressure -------------------------------------------------
    // The throttle is a valve, not a power lever: what the cylinders receive is
    // manifold pressure. That is why the same lever position gives less power at
    // altitude - the engine cannot pull more than ambient - and why a slow or
    // windmilling engine pulls almost no vacuum at all.
    const ambientInHg = 29.92 * density;
    const idleInHg = 13 * density;
    let manifoldInHg = 0;
    if (producing) {
      // Roughly linear in lever travel, matching published cruise settings:
      // idle 13 inHg, a quarter lever 18, half 22, three quarters 25, full 28.
      const pulled = idleInHg + (0.94 * ambientInHg - idleInHg) * Math.pow(throttle, 0.75);
      // An engine turning slowly pulls far less vacuum, which is also what stops
      // a windmilling propeller from looking like a running engine.
      const pull = clamp(this.rpm / e.idleRpm, 0.3, 1);
      manifoldInHg = clamp(pulled * pull * mixtureFactor * carbFactor, 3, 32);
    }

    // ---- power -------------------------------------------------------------
    const rpmFraction = clamp(this.rpm / e.rpmAtFullThrottle, 0, 1.1);
    let powerW = 0;
    if (producing) {
      // Power grows faster than manifold pressure. Pulling the engine back costs
      // pumping work, so half throttle is worth much more than half the pressure
      // suggests - squaring the pressure ratio reproduces published cruise power
      // settings to within a few percent.
      const maxPullInHg = 0.94 * ambientInHg;
      const mapRatio = clamp(manifoldInHg / maxPullInHg, 0, 1);
      // Naturally aspirated: density altitude costs roughly this much power.
      const densityPower = Math.pow(density, 0.85);
      // And the engine only makes its power while it is turning.
      const rpmEfficiency = clamp(0.3 + 0.7 * smoothRpmCurve(rpmFraction), 0.2, 1);
      powerW = e.maxPowerW * densityPower * mapRatio * mapRatio * rpmEfficiency * mixtureFactor * carbFactor;
    }

    // ---- thrust ------------------------------------------------------------
    // A fixed pitch propeller gives most of its thrust at low airspeed and loses
    // it roughly linearly as the aeroplane accelerates, and it can never deliver
    // more than the shaft power supports. Two limits, and the lower one wins:
    //   * disc loading - the static thrust figure fading with speed and density;
    //   * propulsive power - shaft power x propeller efficiency / airspeed, with
    //     efficiency rising as the advance ratio rises.
    // Calibrated against published figures for this engine: about 2600 N static,
    // 2200 N at 62 kt and 1500 N at 130 kt, which reproduces the correct
    // 725 fpm rate of climb at Vy and a 129 kt maximum level speed.
    const propEfficiency = 0.8 * (0.5 + 0.5 * smoothstep(8, 60, forwardSpeedMs));
    // Below roughly taxi speed the propeller is treated as working against a
    // minimum effective speed, so idle thrust stays small instead of exploding.
    const propulsiveThrust = (powerW * propEfficiency) / Math.max(forwardSpeedMs, 20);
    const discThrust =
      e.staticThrustN * Math.pow(density, 0.85) * Math.max(0, 1 - 0.0045 * forwardSpeedMs) * clamp(rpmFraction * 1.2, 0, 1);
    const thrustN = powerW > 0 ? Math.min(discThrust, propulsiveThrust) : 0;

    // ---- fuel, temperatures -------------------------------------------------
    const fuelFlowLph = producing ? e.fuelFlowFullLph * Math.pow(clamp(rpmFraction, 0, 1.2), 1.6) * (controls.mixture > 0.5 ? 1 : 0.72) : 0;
    if (this.state === 'RUNNING' || this.state === 'FAILING') {
      this.fuel = Math.max(0, this.fuel - (fuelFlowLph / 3600) * dt);
    }
    const targetOil = 55 + 45 * clamp(rpmFraction, 0, 1.2) + (onGround ? 8 : 0);
    const targetCht = 70 + 110 * clamp(rpmFraction, 0, 1.2) * (altitudeM > 3000 ? 0.85 : 1);
    this.oilTempC = damp(this.oilTempC, targetOil, 0.02, dt);
    this.chtC = damp(this.chtC, targetCht, 0.05, dt);

    const roughness = producing ? clamp(1.15 - rpmFraction, 0, 1) : 0;

    return {
      state: this.state,
      rpm: this.rpm,
      rpmFraction: clamp(this.rpm / e.maxRpm, 0, 1),
      manifoldInHg,
      powerW,
      thrustN,
      producingPower: producing && powerW > 500,
      fuelLitres: this.fuel,
      fuelFlowLph,
      oilTempC: this.oilTempC,
      chtC: this.chtC,
      roughness,
    };
  }

  /**
   * The engine's present condition, without integrating a step.
   *
   * Flight data is read between steps - by the instruments, by the instructor, and
   * by anything that sets the aeroplane up - so there has to be a way to ask what
   * the engine is doing right now rather than what it was doing at the end of the
   * last step. The quantities that depend on airflow through the engine read zero
   * until a step has computed them: a stale manifold pressure from the previous
   * flight is worse than an honest zero, because the gauge would be showing a
   * number nothing produced.
   */
  snapshot(): EngineSnapshot {
    const producing = this.state === 'RUNNING' || this.state === 'FAILING';
    const rpmFraction = clamp(this.rpm / this.spec.engine.maxRpm, 0, 1);
    return {
      state: this.state,
      rpm: this.rpm,
      rpmFraction,
      manifoldInHg: 0,
      powerW: 0,
      thrustN: 0,
      producingPower: false,
      fuelLitres: this.fuel,
      fuelFlowLph: 0,
      oilTempC: this.oilTempC,
      chtC: this.chtC,
      roughness: producing ? clamp(1.15 - rpmFraction, 0, 1) : 0,
    };
  }

  /** Manifold pressure in Pa (gauge instruments and the HUD use inHg). */
  static inHgToPa(inHg: number): number {
    return inHg * 3386.39;
  }

  static paToInHg(pa: number): number {
    return pa * INHG_PER_PA;
  }
}

/** Propeller efficiency rises quickly off idle then flattens. */
function smoothRpmCurve(x: number): number {
  const t = clamp(x, 0, 1.2);
  return t * t * (3 - 2 * Math.min(t, 1)) + 0.15 * t;
}