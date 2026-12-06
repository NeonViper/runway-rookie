/**
 * Runway Rookie: the session.
 *
 * This file owns the loop and the state machine, and little else. The flight
 * model is integrated at a fixed step whatever the display does; the picture is
 * interpolated between those steps; and every surface - gauges, HUD, instructor,
 * checklist, audio - reads the same flight data from the same instant.
 *
 * The state machine is deliberately small: MENU, FLYING, PAUSED, RESULTS. Which
 * lesson, which camera, which panel is on are properties of the session rather
 * than states, because a camera change must never be able to strand the player
 * somewhere they cannot get back from.
 */

import * as THREE from 'three';

import { Aircraft, PARKED_HEIGHT_M, type FlightData, type SimEvent } from './sim/aircraft';
import { AIRFIELD_ELEVATION_M, AIRPORT } from './sim/airport';
import { PHYSICS_DT_S } from './sim/constants';
import { createControls, type Controls } from './sim/controls';
import { LandingEvaluator, type LandingReport } from './sim/landing';
import { clamp, quatIdentity, vec3, type Quat } from './sim/math';
import { CESSNA_172 } from './sim/spec';

import { QualityGovernor, QUALITY_TIERS } from './game/adaptiveQuality';
import { AudioEngine } from './game/audio';
import { InputManager, type ControlAction, type InputEventKind, type InputSnapshot } from './game/input';
import { Instructor, type InstructorMessage } from './game/instructor';
import { resolveGearToggle } from './game/interlocks';
import {
  DEFAULT_SETTINGS,
  loadState,
  persistenceAvailable,
  saveState,
  type Progress,
  type Settings,
} from './game/settings';
import {
  createLesson,
  LessonRunner,
  listLessons,
  type LessonResult,
  type LessonSummary,
  type TrainingEvent,
} from './game/training';

import { CAMERA_MODE_LABEL } from './world/cameraRig';
import { FlightScene } from './world/scene';
import type { AircraftVisual } from './world/aircraftMesh';

import { InstrumentPanel } from './ui/instruments';
import type { GaugeInput } from './ui/gauges';
import { Hud } from './ui/hud';
import { InstructorPanel, ObjectivesPanel, StatusPanel, Toast } from './ui/panels';
import { ScreenManager, type ScreenActions, type ScreenData, type ScreenName } from './ui/screens';
import { unitsFor } from './ui/units';

type AppState = 'MENU' | 'FLYING' | 'PAUSED' | 'RESULTS';
type FlightMode = 'TRAINING' | 'FREE';

/** Trim travel per second of held trim key, radians. */
const TRIM_RATE = 0.4;
/** Longest frame the loop will accept before it stops trying to catch up. */
const MAX_FRAME_S = 0.25;
/** Most physics steps in one frame: enough for a slow machine, not a debt repayable. */
const MAX_STEPS_PER_FRAME = 16;
/** How long a wrecked aeroplane lies on the ground before the session lifts it. */
const WRECK_LINGER_S = 3;
/** How often flight time is written to storage. */
const SAVE_INTERVAL_S = 10;

class Game {
  // --- simulation ------------------------------------------------------------
  private readonly aircraft = new Aircraft({ spec: CESSNA_172 });
  private readonly controls: Controls = createControls();
  private data: FlightData;
  private accumulator = 0;
  private elapsedS = 0;
  private saveTimerS = 0;

  // --- services --------------------------------------------------------------
  private readonly settings: Settings;
  private readonly progress: Progress;
  /** Keeps the quality at or below what the machine can hold; see its file. */
  private governor: QualityGovernor;
  private readonly input: InputManager;
  private readonly audio = new AudioEngine();
  private readonly instructor = new Instructor(CESSNA_172);
  /** Free flight grades its own landings; a graded lesson carries its own. */
  private readonly evaluator = new LandingEvaluator();
  private runner: LessonRunner | null = null;

  // --- presentation ----------------------------------------------------------
  private readonly scene: FlightScene;
  private readonly panel: InstrumentPanel;
  private readonly hud: Hud;
  private readonly instructorPanel: InstructorPanel;
  private readonly statusPanel: StatusPanel;
  /** The aside holding both panels. The markup ships it hidden and the panels
   *  only toggle their own children, so the wrapper has to be shown here or
   *  the whole column never appears. */
  private readonly sidebar: HTMLElement;
  private readonly objectivesPanel: ObjectivesPanel;
  private readonly toast: Toast;
  private readonly screens: ScreenManager;

  // --- session ---------------------------------------------------------------
  private state: AppState = 'MENU';
  private mode: FlightMode = 'FREE';
  private lessonId = 1;
  private readonly lessons: LessonSummary[] = listLessons();
  private lastResult: LessonResult | null = null;
  private lastFrameS = 0;
  private rafId = 0;
  private disposed = false;
  private wreckTimerS = -1;
  private landingAnnounced = false;

  // --- mouse flying ----------------------------------------------------------
  /** Raw pointer position normalised to -1..1 from the canvas centre, plus buttons. */
  private readonly mouseAim = { x: 0, y: 0, over: false, rudderHeld: false };
  /** The smoothed virtual stick. It self-centres whenever the mouse steps away. */
  private readonly mouseStick = { pitch: 0, roll: 0, yaw: 0 };

  /** The two poses a rendered frame interpolates between. */
  private readonly poseFrom = { position: vec3(), attitude: quatIdentity() as Quat };
  private readonly poseTo = { position: vec3(), attitude: quatIdentity() as Quat };
  private readonly drawQuaternion = new THREE.Quaternion();

  constructor() {
    const canvas = document.getElementById('viewport') as HTMLCanvasElement | null;
    if (!canvas) throw new Error('The viewport canvas is missing from the page');

    const saved = loadState();
    // The defaults go under the saved state so a file written by an older build
    // cannot leave a new option undefined.
    this.settings = { ...DEFAULT_SETTINGS, ...saved.settings };
    this.progress = saved.progress;
    this.settings.bindings = { ...this.settings.bindings };

    // Adaptive quality: the chosen level is the ceiling; the governor may step
    // below it while the frame rate is not being held (see its own file).
    this.governor = new QualityGovernor(this.settings.quality);
    // The wind belongs to the airfield and the player, not to the aeroplane:
    // the saved choice outranks the shipped default.
    this.aircraft.setWind({ ...this.settings.wind });

    this.scene = new FlightScene(canvas, this.settings.quality);
    this.scene.setShadows(this.settings.shadows);
    // The menu is a view of the aeroplane on the ramp, not a black rectangle.
    this.scene.setCameraMode('ORBIT');

    this.input = new InputManager(this.settings.bindings, this.settings, {
      onAction: (action) => this.onAction(action),
      onUnbound: (code) => this.toast.show(`${code} is not bound to anything`, 2500),
    });

    this.panel = new InstrumentPanel(document.getElementById('panel') as HTMLElement);
    this.hud = new Hud(document.getElementById('hud') as HTMLElement);
    const sidebar = document.getElementById('sidebar') as HTMLElement;
    this.sidebar = sidebar;
    this.instructorPanel = new InstructorPanel(sidebar.querySelector('#instructor') as HTMLElement);
    this.statusPanel = new StatusPanel(sidebar.querySelector('#status') as HTMLElement);
    this.objectivesPanel = new ObjectivesPanel(document.getElementById('objectives') as HTMLElement);
    this.toast = new Toast(document.getElementById('toast') as HTMLElement);
    this.screens = new ScreenManager(document.getElementById('overlay') as HTMLElement, this.screenActions());

    this.data = this.aircraft.getFlightData(this.controls);
    this.syncPose();

    this.applySettings();
    this.wirePointer(canvas);

    window.addEventListener('resize', () => this.scene.resize());
    // Alt-tabbing away with a key held down is the classic way to end up in the
    // ground: every control is still closed. Drop them all when focus goes.
    window.addEventListener('blur', () => this.input.setEnabled(false));
    window.addEventListener('focus', () => this.input.setEnabled(this.state === 'FLYING'));

    if (!persistenceAvailable()) {
      this.toast.show('This browser will not remember anything: settings and course progress reset on reload.', 7000);
    }

    this.screens.show('menu', this.screenData());
    this.input.setEnabled(false);
    this.lastFrameS = performance.now() / 1000;
    this.rafId = requestAnimationFrame((time) => this.frame(time));
  }

  // --- the loop --------------------------------------------------------------

  private frame(timeMs: number): void {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame((time) => this.frame(time));

    const now = timeMs / 1000;
    let dt = now - this.lastFrameS;
    this.lastFrameS = now;
    if (!Number.isFinite(dt) || dt <= 0) dt = 1 / 60;

    // Adaptive quality watches the *real* frame time before any clamping: the
    // clamp exists to protect the physics, not to hide a slow machine from the
    // governor.
    if (this.settings.adaptiveQuality) {
      const stepped = this.governor.update(Math.min(dt * 1000, MAX_FRAME_S * 1000));
      if (stepped) {
        this.applySettings();
        const lower = QUALITY_TIERS.indexOf(stepped) > QUALITY_TIERS.indexOf(this.governor.quality);
        this.toast.show(
          lower
            ? `Quality lowered to ${stepped} to hold the frame rate.`
            : `Frame rate recovered — quality back at ${stepped}.`,
          3000,
        );
      }
    }
    dt = Math.min(dt, MAX_FRAME_S);

    // Controls are sampled once per rendered frame with the real frame time: how
    // the aeroplane feels must not depend on the size of a physics step. The
    // aircraft's pitch rate goes back in so the keyboard can ease the stick off
    // as the aeroplane answers (see InputManager.PITCH_EASE_OFF_RATE).
    const snapshot = this.input.update(dt, this.aircraft.state.omega.y);
    if (this.state === 'FLYING') this.applyControls(snapshot, dt);

    if (this.state === 'FLYING') {
      this.accumulator += dt;
      let steps = 0;
      while (this.accumulator >= PHYSICS_DT_S && steps < MAX_STEPS_PER_FRAME) {
        this.stepPhysics();
        this.accumulator -= PHYSICS_DT_S;
        steps += 1;
        // A lesson that ended on this step stops the loop from stepping an
        // aeroplane nobody is flying any more.
        if (this.state !== 'FLYING') break;
      }
      // Falling behind is not a debt to repay: dropping the backlog beats a burst
      // of steps that would only drop the frame it lands in.
      if (steps >= MAX_STEPS_PER_FRAME) this.accumulator = 0;
    } else {
      this.accumulator = 0;
    }

    this.advanceWreckTimer(dt);
    this.render(dt);
  }

  /** One fixed physics step, and everything that listens to it. */
  private stepPhysics(): void {
    // Where the interpolation starts from is where the last step ended.
    this.poseFrom.position.x = this.poseTo.position.x;
    this.poseFrom.position.y = this.poseTo.position.y;
    this.poseFrom.position.z = this.poseTo.position.z;
    Object.assign(this.poseFrom.attitude, this.poseTo.attitude);

    this.aircraft.step(PHYSICS_DT_S, this.controls);
    this.data = this.aircraft.getFlightData(this.controls);
    this.elapsedS = this.data.time;

    this.progress.flightSeconds += PHYSICS_DT_S;
    this.saveTimerS += PHYSICS_DT_S;
    if (this.saveTimerS >= SAVE_INTERVAL_S) {
      this.saveTimerS = 0;
      this.persist();
    }

    for (const message of this.instructor.update(this.aircraft, this.data, this.controls, PHYSICS_DT_S)) {
      this.onInstructorMessage(message);
    }

    if (this.runner) {
      for (const event of this.runner.update(this.aircraft, this.data, this.controls, PHYSICS_DT_S)) {
        this.onTrainingEvent(event);
      }
    } else {
      // Free flight still grades the landing; there is just no lesson around it.
      // The evaluator keeps returning a finished report, so the announcement keys
      // off the report arriving rather than off a phase it never exposes.
      const report = this.evaluator.update(this.aircraft, this.data);
      if (report && !this.landingAnnounced) {
        this.landingAnnounced = true;
        this.onFreeFlightLanding(report);
      } else if (!report) {
        this.landingAnnounced = false;
      }
    }

    for (const event of this.aircraft.drainEvents()) this.onSimEvent(event);

    // Capture the new pose, but only while the session is still this flight: a
    // frame that interpolated from the crash to the ramp would be a fast flight.
    if (this.state === 'FLYING') this.capturePoseTo();

    if (this.data.crashed && this.wreckTimerS < 0) this.wreckTimerS = WRECK_LINGER_S;
  }

  private applyControls(snapshot: InputSnapshot, dt: number): void {
    // Mouse flying: the pointer adds to the keys rather than replacing them, so
    // nothing stops working when the setting is on. The stick self-centres
    // whenever the pointer leaves the view or the setting is switched off, and
    // a small dead zone around the centre keeps a resting hand off the controls.
    if (this.settings.mouseFlight && this.mouseAim.over) {
      const dead = (v: number): number => {
        const a = Math.abs(v);
        if (a < 0.08) return 0;
        return clamp((a - 0.08) / 0.92, 0, 1) * Math.sign(v);
      };
      const targetPitch = dead(this.mouseAim.y) * (this.settings.invertPitch ? -1 : 1);
      const targetRoll = dead(this.mouseAim.x);
      const targetYaw = this.mouseAim.rudderHeld ? dead(this.mouseAim.x) : 0;
      // Smoothed toward the target so a jumpy pointer move is not a jumpy
      // surface: roughly a fifth of a second to answer.
      const k = Math.min(1, 5 * dt);
      this.mouseStick.pitch += (targetPitch - this.mouseStick.pitch) * k;
      this.mouseStick.roll += (targetRoll - this.mouseStick.roll) * k;
      this.mouseStick.yaw += (targetYaw - this.mouseStick.yaw) * k;
    } else {
      this.mouseStick.pitch = 0;
      this.mouseStick.roll = 0;
      this.mouseStick.yaw = 0;
    }
    this.controls.elevator = clamp(snapshot.elevator + this.mouseStick.pitch, -1, 1);
    this.controls.aileron = clamp(snapshot.aileron + this.mouseStick.roll, -1, 1);
    this.controls.rudder = clamp(snapshot.rudder + this.mouseStick.yaw, -1, 1);
    // The field is named for a rate but holds the lever position the input
    // manager has wound to, which is exactly what the throttle wants.
    this.controls.throttle = clamp(snapshot.throttleRate, 0, 1);
    this.controls.brakeLeft = snapshot.brakeLeft;
    this.controls.brakeRight = snapshot.brakeRight;
    // The starter is momentary: held while the engine turns over, released the
    // instant it catches, which is how a real start is done. It does nothing at
    // all with the master switch off, exactly as it should not.
    this.controls.starter = this.input.isHeld('starter') && this.controls.master;
    if (snapshot.trimRate !== 0) {
      const range = this.aircraft.spec.trimRange;
      this.aircraft.trim = clamp(this.aircraft.trim + snapshot.trimRate * TRIM_RATE * dt, -range, range);
    }
  }

  // --- rendering -------------------------------------------------------------

  private render(dt: number): void {
    const flying = this.state === 'FLYING';
    const alpha = flying ? clamp(this.accumulator / PHYSICS_DT_S, 0, 1) : 1;

    const position = vec3(
      this.poseFrom.position.x + (this.poseTo.position.x - this.poseFrom.position.x) * alpha,
      this.poseFrom.position.y + (this.poseTo.position.y - this.poseFrom.position.y) * alpha,
      this.poseFrom.position.z + (this.poseTo.position.z - this.poseFrom.position.z) * alpha,
    );
    // The simulation attitude lives in a model frame of x right, y up, z aft -
    // the same frame the Three.js camera uses - so the quaternion crosses over
    // unchanged rather than through a conversion nobody would notice being wrong.
    const attitude = slerpQuat(this.poseFrom.attitude, this.poseTo.attitude, alpha);
    this.drawQuaternion.set(attitude.x, attitude.y, attitude.z, attitude.w);

    const root = this.scene.aircraft.root;
    root.position.set(position.x, position.y, position.z);
    root.quaternion.copy(this.drawQuaternion);
    // The airframe is built from front-facing primitives, so from a camera parked
    // inside the cabin the shell is invisible and only the parts that stand proud
    // of it - propeller, spinner, blade roots, wing edges - would be left hanging
    // in the middle of the view. In cockpit mode the model is therefore not drawn
    // at all: the panel and HUD are the cockpit, and every external view still
    // gets the full aeroplane and its shadow.
    root.visible = this.scene.rig.mode !== 'COCKPIT';

    // The mesh animates its own surfaces toward a commanded state, so it is told
    // what the pilot asked for rather than what the actuators have reached: two
    // smoothing stages in series would make the flaps answer the handle late.
    const visual: AircraftVisual = {
      elevator: this.controls.elevator,
      aileron: this.controls.aileron,
      rudder: this.controls.rudder,
      flapIndex: this.data.flapCommand,
      gear: this.data.gearDown ? 1 : 0,
      rpm: this.data.engine.rpm,
    };

    this.scene.update(
      dt,
      {
        position,
        attitude: this.drawQuaternion,
        velocity: this.aircraft.state.velocity,
        onGround: this.data.onGround,
        groundSpeedMs: this.data.groundSpeedMs,
        roughness: this.data.engine.roughness,
        cranking: this.controls.starter && this.data.engine.state === 'CRANKING',
      },
      visual,
    );
    this.scene.render();

    this.audio.update({
      engine: this.data.engine,
      airspeedMs: this.data.iasMs,
      groundSpeedMs: this.data.groundSpeedMs,
      onGround: this.data.onGround,
      stalled: this.data.stalled,
      stallSeverity: this.data.stallSeverity,
      gearMoving: this.data.gearDown ? this.data.gearPosition < 0.98 : this.data.gearPosition > 0.02,
      brake: Math.max(this.controls.brakeLeft, this.controls.brakeRight, this.controls.parkingBrake ? 1 : 0),
    });

    const units = unitsFor(this.settings.units);
    const gaugeInput: GaugeInput = {
      data: this.data,
      controls: this.controls,
      units,
      spec: CESSNA_172,
      fieldElevationM: AIRFIELD_ELEVATION_M,
    };

    // The panel belongs to the aeroplane: it only means anything from inside it.
    const inCockpit = this.scene.rig.currentMode === 'COCKPIT';
    const panelOpen = inCockpit && this.settings.showInstruments && this.state !== 'MENU';
    this.panel.setVisible(panelOpen);
    // The stylesheet needs to know the panel is up: the status strip and the
    // toast live at the bottom of the screen, and under a panel they ghost
    // through the instrument canvases instead of being read.
    document.body.classList.toggle('panel-open', panelOpen);
    this.panel.update(gaugeInput, dt);

    this.hud.setUnits(units);
    this.hud.setVisible(this.settings.showHud && this.state !== 'MENU');
    this.hud.update(this.data, this.controls);
    this.hud.setBanner(this.bannerText(), this.data.crashed || this.data.stalled ? 'warning' : 'caution');

    const sidebarVisible = this.settings.showSidebar && this.state !== 'MENU';
    this.sidebar.hidden = !sidebarVisible;
    this.instructorPanel.setVisible(sidebarVisible);
    this.statusPanel.setVisible(sidebarVisible);
    if (sidebarVisible) {
      this.instructorPanel.markElapsed(this.elapsedS);
      this.instructorPanel.update(this.elapsedS);
      this.statusPanel.update(this.data, this.controls, units, this.modeLabel(), this.elapsedS);
    }

    const showObjectives = this.mode === 'TRAINING' && this.runner !== null && this.state !== 'MENU';
    this.objectivesPanel.setVisible(showObjectives);
    if (this.runner && showObjectives) this.objectivesPanel.update(this.runner.progress());
  }

  private modeLabel(): string {
    if (this.mode === 'TRAINING' && this.runner) return `TRAINING · ${this.runner.title}`;
    return 'FREE FLIGHT';
  }

  /** The one thing on screen that must not be missed, if anything qualifies. */
  private bannerText(): string | null {
    if (this.data.crashed) return 'AEROPLANE DESTROYED';
    if (this.data.stalled) return 'STALL WARNING — LOWER THE NOSE AND INCREASE AIRSPEED.';
    if (this.data.engine.state === 'FAILING') return 'ENGINE FAILING';
    return null;
  }

  // --- screens ---------------------------------------------------------------

  private screenActions(): ScreenActions {
    return {
      selectLesson: (id) => {
        this.lessonId = clamp(id, 1, this.lessons.length);
        this.screens.show('briefing', this.screenData());
      },
      startLesson: (id) => this.startLesson(id),
      startFreeFlight: () => this.startFreeFlight(),
      resume: () => this.resume(),
      restart: () => this.restartAttempt(),
      mainMenu: () => this.mainMenu(),
      settingsChanged: () => {
        // A new quality choice is a new ceiling for the governor; with adaptive
        // quality off, it simply stops mattering until it is switched back on.
        this.governor.setCeiling(this.settings.quality);
        this.applyWind();
        this.applySettings();
        this.persist();
      },
      rebind: (action: ControlAction, code) => {
        const clash = (Object.keys(this.settings.bindings) as ControlAction[]).find(
          (key) => key !== action && this.settings.bindings[key] === code,
        );
        if (clash) this.toast.show(`That key is already used by ${clash}. The binding is kept.`, 3500);
        this.settings.bindings[action] = code;
        this.input.setBindings(this.settings.bindings);
        this.persist();
        this.toast.show('Binding saved', 1500);
      },
      resetBindings: () => {
        this.settings.bindings = { ...DEFAULT_SETTINGS.bindings };
        this.input.setBindings(this.settings.bindings);
        this.persist();
        this.toast.show('Controls restored to the default layout', 2000);
      },
      retryLesson: () => this.startLesson(this.lessonId),
      nextLesson: () => this.startLesson(this.lessonId + 1),
      back: () => this.screens.show(this.returnScreen(), this.screenData()),
    };
  }

  /** Where a dismissed sub-screen goes: back to the pause menu mid-flight. */
  private returnScreen(): ScreenName {
    if (this.state === 'PAUSED') return 'pause';
    if (this.state === 'RESULTS') return 'results';
    return 'menu';
  }

  private screenData(): ScreenData {
    const lesson = createLesson(this.lessonId);
    return {
      settings: this.settings,
      progress: this.progress,
      lessons: this.lessons,
      briefingLesson: this.lessons.find((entry) => entry.id === this.lessonId) ?? null,
      briefingObjectives: lesson.objectives.map((objective) => ({ label: objective.label, hint: objective.hint })),
      result: this.lastResult,
      pausedSummary: this.pausedSummary(),
      captureKey: (callback) => this.input.captureKey(callback),
    };
  }

  private pausedSummary(): string {
    if (this.mode === 'TRAINING' && this.runner) {
      const progress = this.runner.progress();
      const done = progress.filter((line) => line.complete).length;
      return `${this.runner.title} — ${done} of ${progress.length} objectives complete, ${formatClock(this.elapsedS)} in.`;
    }
    return `Free flight — ${formatClock(this.elapsedS)} in, ${formatClock(this.data.airtime)} of it airborne.`;
  }

  // --- session ---------------------------------------------------------------

  private startLesson(id: number): void {
    this.mode = 'TRAINING';
    this.lessonId = clamp(id, 1, this.lessons.length);
    this.beginAttempt();
    this.runner = new LessonRunner(this.lessonId);
    // The runner puts the aeroplane on the ramp cold and writes this session's
    // starting controls into the object handed in - including the master switch
    // for a lesson that begins with an engine already turning.
    this.runner.begin(this.aircraft, this.controls);
    this.refresh();
    this.objectivesPanel.setLesson(this.lessons.find((entry) => entry.id === this.lessonId) ?? null);
    this.screens.setBriefing(this.runner.briefing);
    this.beginFlight();
    this.toast.show(`Lesson ${this.lessonId}: ${this.lessons[this.lessonId - 1]?.title ?? ''}`, 3000);
  }

  private startFreeFlight(): void {
    this.mode = 'FREE';
    this.runner = null;
    this.beginAttempt();
    // Cold and dark on the general aviation ramp. Everything the first lesson
    // teaches - master, throttle, starter - is here to be learned.
    this.placeOnRamp();
    Object.assign(this.controls, createControls());
    this.refresh();
    this.objectivesPanel.setLesson(null);
    this.beginFlight();
    this.toast.show('Free flight — cold and dark on the ramp. Master, a little throttle, then the starter.', 5000);
  }

  private placeOnRamp(): void {
    this.aircraft.reset({
      position: vec3(AIRPORT.spawn.pos.x, AIRFIELD_ELEVATION_M + PARKED_HEIGHT_M, AIRPORT.spawn.pos.z),
      headingDeg: AIRPORT.spawn.headingDeg,
    });
  }

  /** Wipe everything an attempt owns and start the clock again. */
  private beginAttempt(): void {
    this.elapsedS = 0;
    this.accumulator = 0;
    this.saveTimerS = 0;
    this.wreckTimerS = -1;
    this.landingAnnounced = false;
    this.lastResult = null;
    this.instructor.reset();
    this.evaluator.reset();
    this.instructorPanel.clear();
    this.objectivesPanel.showHint(null);
  }

  private beginFlight(): void {
    this.state = 'FLYING';
    this.input.setEnabled(true);
    this.screens.close();
    this.scene.setCameraMode('COCKPIT');
    this.lastFrameS = performance.now() / 1000;
    // A browser will only start audio from a gesture, and this path was reached
    // by clicking a button.
    void this.audio.start();
  }

  private resume(): void {
    if (this.state !== 'PAUSED') return;
    this.state = 'FLYING';
    this.input.setEnabled(true);
    this.screens.close();
    this.lastFrameS = performance.now() / 1000;
    void this.audio.start();
  }

  private pause(): void {
    if (this.state !== 'FLYING') return;
    this.state = 'PAUSED';
    this.input.setEnabled(false);
    this.persist();
    this.screens.show('pause', this.screenData());
    this.audio.click();
  }

  private restartAttempt(): void {
    if (this.mode === 'TRAINING' && this.runner) {
      this.startLesson(this.lessonId);
      this.toast.show('Attempt restarted', 1800);
      return;
    }
    this.startFreeFlight();
    this.toast.show('Back on the ramp', 1800);
  }

  private mainMenu(): void {
    this.state = 'MENU';
    this.input.setEnabled(false);
    this.runner = null;
    this.persist();
    this.scene.setCameraMode('ORBIT');
    this.screens.show('menu', this.screenData());
  }

  private onLessonEnded(result: LessonResult): void {
    this.lastResult = result;
    if (result.status === 'PASSED') {
      // A graded lesson is judged by its landing, so the checklist alone must not
      // be enough to record a perfect mark.
      const score = result.landing ? result.landing.score : 100;
      const key = String(result.lessonId);
      this.progress.lessons[key] = Math.max(this.progress.lessons[key] ?? 0, score);
      if (result.landing) this.recordLanding(result.landing.score);
      this.audio.success();
    } else {
      this.audio.failure();
    }
    this.persist();

    this.state = 'RESULTS';
    this.input.setEnabled(false);
    this.screens.show('results', this.screenData());
  }

  private onFreeFlightLanding(report: LandingReport | null): void {
    if (!report) return;
    this.recordLanding(report.score);
    this.persist();
    const headline = report.errors[0] ?? report.successes[0] ?? 'That was a clean touchdown.';
    this.toast.show(`Landed — ${Math.round(report.score)}/100. ${headline}`, 7000);
    this.audio.chime();
  }

  private recordLanding(score: number): void {
    this.progress.landings += 1;
    if (score > this.progress.bestLanding) this.progress.bestLanding = score;
  }

  // --- events ----------------------------------------------------------------

  private onAction(action: InputEventKind): void {
    // Any key press is a gesture the audio system is allowed to use.
    void this.audio.start();

    switch (action) {
      case 'MENU':
        if (this.state === 'FLYING') this.pause();
        else if (this.state === 'PAUSED') this.resume();
        else if (this.screens.isOpen && this.screens.screen !== 'menu') this.screens.show('menu', this.screenData());
        return;
      case 'PAUSE':
        if (this.state === 'FLYING') this.pause();
        else if (this.state === 'PAUSED') this.resume();
        return;
      default:
        break;
    }

    // Everything below is a flight control and means nothing on a menu.
    if (this.state !== 'FLYING') {
      if (action === 'RESTART' && this.state === 'RESULTS') this.restartAttempt();
      return;
    }

    switch (action) {
      case 'GEAR': {
        // Weight-on-wheels interlock (see game/interlocks.ts): a real retractable
        // gear will not fold into the wheel wells while the aeroplane is still
        // sitting on them. The refusal goes to the instructor panel as well as
        // the toast, so it reads as instruction rather than scenery - and the
        // instructor's own cooldown keeps a bashed key from spamming it.
        const outcome = resolveGearToggle(this.controls.gearDown, this.aircraft.getFlightData(this.controls).onGround);
        if (!outcome.applied && outcome.refusedReason) {
          this.toast.show(outcome.refusedReason, 2000);
          const message = this.instructor.announce('gear.interlock', outcome.refusedReason, 'caution');
          if (message) this.instructorPanel.push(message);
          break;
        }
        this.controls.gearDown = outcome.gearDown;
        this.audio.click();
        this.toast.show(this.controls.gearDown ? 'Gear down' : 'Gear up', 1500);
        break;
      }
      case 'FLAP_UP':
        this.controls.flap = Math.max(0, this.controls.flap - 1) as Controls['flap'];
        this.audio.click();
        break;
      case 'FLAP_DOWN':
        this.controls.flap = Math.min(3, this.controls.flap + 1) as Controls['flap'];
        this.audio.click();
        break;
      case 'PARKING_BRAKE':
        this.controls.parkingBrake = !this.controls.parkingBrake;
        this.audio.click();
        this.toast.show(this.controls.parkingBrake ? 'Parking brake set' : 'Parking brake released', 1500);
        break;
      case 'MASTER':
        this.controls.master = !this.controls.master;
        this.audio.click();
        this.toast.show(this.controls.master ? 'Master switch on' : 'Master switch off', 1500);
        break;
      case 'MIXTURE_RICH':
        // The mixture is a knob, not a switch: a tenth of travel per press, the
        // way a real control quadrant is stepped by hand.
        this.controls.mixture = clamp(this.controls.mixture + 0.1, 0, 1);
        this.audio.click();
        this.toast.show(`Mixture — ${Math.round(this.controls.mixture * 100)}% rich`, 1400);
        break;
      case 'MIXTURE_LEAN':
        this.controls.mixture = clamp(this.controls.mixture - 0.1, 0, 1);
        this.audio.click();
        this.toast.show(`Mixture — ${Math.round(this.controls.mixture * 100)}% rich`, 1400);
        break;
      case 'CARB_HEAT':
        this.controls.carbHeat = !this.controls.carbHeat;
        this.audio.click();
        this.toast.show(
          this.controls.carbHeat ? 'Carburettor heat on — a little power loss is normal' : 'Carburettor heat off',
          2000,
        );
        break;
      case 'CAMERA':
        this.toast.show(`Camera: ${CAMERA_MODE_LABEL[this.scene.cycleCamera()]}`, 1500);
        break;
      case 'HUD':
        this.settings.showHud = !this.settings.showHud;
        this.applySettings();
        this.persist();
        this.toast.show(this.settings.showHud ? 'Heads-up display on' : 'Heads-up display off', 1500);
        break;
      case 'RESTART':
        this.restartAttempt();
        break;
      default:
        break;
    }
  }

  private onInstructorMessage(message: InstructorMessage): void {
    this.instructorPanel.push(message);
    // Only the things that matter are announced twice; the rest live in the panel,
    // where the student can read them at their own pace.
    if (message.severity === 'warning') this.audio.chime();
  }

  private onTrainingEvent(event: TrainingEvent): void {
    switch (event.kind) {
      case 'objective':
        this.audio.success();
        this.toast.show(`✓ ${event.label}   (${event.index + 1} of ${event.total})`, 2600);
        break;
      case 'hint':
        this.objectivesPanel.showHint(event.text);
        break;
      case 'ended':
        this.onLessonEnded(event.result);
        break;
    }
  }

  private onSimEvent(event: SimEvent): void {
    switch (event.type) {
      case 'ENGINE_START':
        this.audio.engineCaught();
        break;
      case 'TOUCHDOWN':
        this.audio.touchdown(Number(event.data?.impactGs ?? 1));
        break;
      case 'CRASH':
        this.audio.touchdown(4);
        break;
      case 'GEAR_EXTENDED':
      case 'GEAR_RETRACTED':
        this.audio.click();
        break;
      default:
        break;
    }
  }

  /** After a wreck, give the student a moment to look at it, then lift and set. */
  private advanceWreckTimer(dt: number): void {
    if (this.wreckTimerS < 0 || this.state !== 'FLYING') return;
    this.wreckTimerS -= dt;
    if (this.wreckTimerS > 0) return;
    this.wreckTimerS = -1;
    // A lesson normally fails the moment the aeroplane is destroyed, so reaching
    // here in training means the checklist did not notice. Restart rather than
    // leave the student looking at a wreck with nothing to press.
    if (this.mode === 'TRAINING' && this.runner && this.runner.status === 'RUNNING') {
      this.startLesson(this.lessonId);
      this.toast.show('Attempt restarted — the aeroplane was destroyed.', 3000);
      return;
    }
    if (this.mode === 'FREE') {
      this.placeOnRamp();
      Object.assign(this.controls, createControls());
      this.refresh();
      this.evaluator.reset();
      this.instructor.reset();
      this.toast.show('Back on the ramp. Master switch, then the starter.', 4000);
    }
  }

  // --- settings --------------------------------------------------------------

  private applySettings(): void {
    // With adaptive quality on, the governor's current tier is what ships to
    // the scene; with it off the player's own choice is the whole story.
    const quality = this.settings.adaptiveQuality ? this.governor.quality : this.settings.quality;
    this.scene.setQuality(quality);
    this.scene.setShadows(this.settings.shadows);
    this.panel.setQuality(quality);
    this.audio.setSettings({ volume: this.settings.volume, muted: this.settings.muted });
    this.statusPanel.invalidate();
  }

  /** Push the player's wind choice into the aeroplane. */
  private applyWind(): void {
    this.aircraft.setWind({ ...this.settings.wind });
  }

  private persist(): void {
    saveState({ settings: this.settings, progress: this.progress });
  }

  /** Re-read the model and stop the interpolation from spanning the change. */
  private refresh(): void {
    this.data = this.aircraft.getFlightData(this.controls);
    this.syncPose();
  }

  // --- input plumbing --------------------------------------------------------

  private wirePointer(canvas: HTMLCanvasElement): void {
    let dragging = false;
    let lastX = 0;
    let lastY = 0;
    // Where the pointer is, normalised to -1..1 from the centre of the canvas.
    // This is read every frame by the mouse-flying stick; it is kept up to date
    // whether or not any button is held.
    const trackAim = (event: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      this.mouseAim.over = true;
      this.mouseAim.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      this.mouseAim.y = 1 - ((event.clientY - rect.top) / rect.height) * 2;
    };
    canvas.addEventListener('pointerdown', (event) => {
      void this.audio.start();
      // The right button is the rudder while mouse flying is on, so it never
      // also drags the camera.
      if (event.button === 2) {
        this.mouseAim.rudderHeld = true;
        return;
      }
      if (event.button !== 0) return;
      dragging = true;
      lastX = event.clientX;
      lastY = event.clientY;
      canvas.setPointerCapture(event.pointerId);
    });
    const release = (event: PointerEvent) => {
      if (event.button === 2) this.mouseAim.rudderHeld = false;
      if (event.button !== 0) return;
      dragging = false;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    };
    canvas.addEventListener('pointerup', release);
    canvas.addEventListener('pointercancel', release);
    canvas.addEventListener('pointermove', (event) => {
      trackAim(event);
      if (!dragging) return;
      // Only the free orbit camera answers a drag; the others keep flying.
      this.scene.orbit(event.clientX - lastX, event.clientY - lastY);
      lastX = event.clientX;
      lastY = event.clientY;
    });
    canvas.addEventListener('pointerleave', () => {
      // The stick centres itself the moment the pointer leaves the view.
      this.mouseAim.over = false;
      this.mouseAim.rudderHeld = false;
    });
    canvas.addEventListener('contextmenu', (event) => {
      // The right button is the rudder while mouse flying is on.
      if (this.settings.mouseFlight) event.preventDefault();
    });
    canvas.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault();
        // With mouse flying on, the wheel works the throttle in flight; the
        // zoom it otherwise drives belongs to the free orbit camera.
        if (this.settings.mouseFlight && this.state === 'FLYING') {
          this.input.nudgeThrottle(event.deltaY < 0 ? 0.06 : -0.06);
          return;
        }
        this.scene.zoom(event.deltaY);
      },
      { passive: false },
    );
  }

  // --- render pose -----------------------------------------------------------

  /** Snap both ends of the interpolation to where the aeroplane is now. */
  private syncPose(): void {
    const position = this.aircraft.state.position;
    for (const pose of [this.poseFrom, this.poseTo]) {
      pose.position.x = position.x;
      pose.position.y = position.y;
      pose.position.z = position.z;
      Object.assign(pose.attitude, this.aircraft.state.attitude);
    }
  }

  private capturePoseTo(): void {
    const position = this.aircraft.state.position;
    this.poseTo.position.x = position.x;
    this.poseTo.position.y = position.y;
    this.poseTo.position.z = position.z;
    Object.assign(this.poseTo.attitude, this.aircraft.state.attitude);
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    this.persist();
    this.input.dispose();
    this.audio.dispose();
    this.panel.dispose();
    this.toast.dispose();
    this.scene.dispose();
  }
}

/** Short clock, mm:ss, for anything reporting elapsed time. */
function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * Interpolate between two attitudes, the short way round. A frame of steady
 * flight is a fraction of a degree, but a stall break or a touchdown is not, and
 * a naive blend would take the long way through a wing-down.
 */
function slerpQuat(a: Quat, b: Quat, t: number): Quat {
  let dot = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w;
  let bx = b.x;
  let by = b.y;
  let bz = b.z;
  let bw = b.w;
  if (dot < 0) {
    dot = -dot;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  if (dot > 0.9995) {
    const x = a.x + (bx - a.x) * t;
    const y = a.y + (by - a.y) * t;
    const z = a.z + (bz - a.z) * t;
    const w = a.w + (bw - a.w) * t;
    const norm = Math.hypot(x, y, z, w) || 1;
    return { x: x / norm, y: y / norm, z: z / norm, w: w / norm };
  }
  const theta = Math.acos(Math.min(1, dot));
  const sinTheta = Math.sin(theta) || 1;
  const wa = Math.sin((1 - t) * theta) / sinTheta;
  const wb = Math.sin(t * theta) / sinTheta;
  return { x: a.x * wa + bx * wb, y: a.y * wa + by * wb, z: a.z * wa + bz * wb, w: a.w * wa + bw * wb };
}

function boot(): void {
  const fatal = document.getElementById('fatal');
  try {
    const game = new Game();
    // A failing loop should say so rather than leave a frozen picture of an
    // aeroplane that has stopped behaving.
    window.addEventListener('error', (event) => {
      if (!fatal) return;
      fatal.hidden = false;
      fatal.innerHTML = `<div><b>Something went wrong.</b><br>${event.message ?? 'Unknown error'}<br><br>Reload the page to start again.</div>`;
    });
    // Handy from the console, and how an automated check drives a session.
    (window as unknown as Record<string, unknown>).runwayRookie = game;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (fatal) {
      fatal.hidden = false;
      fatal.innerHTML = `<div><b>The simulator could not start.</b><br>${message}<br><br>This game needs WebGL. Try another browser, or switch on hardware acceleration.</div>`;
    }
    console.error(error);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}