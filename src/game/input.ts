/**
 * Keyboard and pointer input for the flight controls.
 *
 * Two rules shape this file. First, the browser keeps its shortcuts: a binding
 * is only captured when the page has focus and the event is not aimed at a text
 * field, and anything the browser needs (reload, dev tools, find) is never bound
 * by default. Second, controls are analogue: holding W does not slam the
 * elevator to the stop, it ramps toward it and returns toward neutral when
 * released, which is what makes the aircraft flyable with a keyboard.
 */

import type { KeyBindings, Settings } from './settings';
import { clampControl } from '../sim/controls';

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

export type ControlAction = keyof KeyBindings;

/** Actions that are held rather than tapped, and how fast they ramp. */
const AXIS_ACTIONS: { action: ControlAction; rate: number }[] = [
  { action: 'pitchUp', rate: 2.4 },
  { action: 'pitchDown', rate: 2.4 },
  { action: 'rollLeft', rate: 3.0 },
  { action: 'rollRight', rate: 3.0 },
  { action: 'yawLeft', rate: 3.0 },
  { action: 'yawRight', rate: 3.0 },
  { action: 'brakes', rate: 4.0 },
];

/**
 * Pitch rate, in radians per second, past which a held pitch key stops winding
 * the stick and starts easing it back toward neutral. Ten degrees a second is
 * quicker than any healthy rotation asks of the aeroplane; past that rate the
 * extra stick pressure buys nothing but angle of attack.
 *
 * This is the keyboard answer to a real yoke's growing force. A held key ramps
 * to full deflection in well under half a second - far quicker than the nose
 * answers - so without this the stick is already pinned at the stop by the time
 * the aeroplane begins to respond, and every rotation ends with the wing past
 * its critical angle and no neutral left to feather back to. With it, holding
 * the key commands a pitch *rate*: the nose comes up smoothly, the stick eases
 * off as the aeroplane answers, and releasing the key leaves a small residual
 * the pilot can trim out. Gated on the autoCenter setting.
 */
const PITCH_EASE_OFF_RATE = (10 * Math.PI) / 180;

/** Function keys the browser owns; none of them are bindable. */
const RESERVED = new Set(['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12']);

export interface InputSnapshot {
  elevator: number;
  aileron: number;
  rudder: number;
  throttleRate: number;
  brakeLeft: number;
  brakeRight: number;
  trimRate: number;
}

export type InputEventKind =
  | 'GEAR'
  | 'FLAP_UP'
  | 'FLAP_DOWN'
  | 'CAMERA'
  | 'HUD'
  | 'PAUSE'
  | 'RESTART'
  | 'MENU'
  | 'PARKING_BRAKE'
  | 'STARTER'
  | 'MASTER'
  | 'MIXTURE_RICH'
  | 'MIXTURE_LEAN'
  | 'CARB_HEAT';

export interface InputHandlers {
  onAction?: (action: InputEventKind) => void;
  /** Called when a key is pressed that is bound to nothing, for the toast. */
  onUnbound?: (code: string) => void;
}

export class InputManager {
  private readonly held = new Set<string>();
  private readonly bindings: KeyBindings;
  private readonly settings: Settings;
  private readonly handlers: InputHandlers;
  private readonly disposers: (() => void)[] = [];
  private enabled = true;
  /** Last key pressed while rebinding, or null. */
  private captureTarget: ((code: string) => void) | null = null;

  // Smoothed axis values, -1..1.
  private axes = { pitch: 0, roll: 0, yaw: 0, brakes: 0 };
  private throttleHeld = 0;

  constructor(bindings: KeyBindings, settings: Settings, handlers: InputHandlers = {}) {
    this.bindings = bindings;
    this.settings = settings;
    this.handlers = handlers;

    const onKeyDown = (event: KeyboardEvent) => this.handleKeyDown(event);
    const onKeyUp = (event: KeyboardEvent) => {
      this.held.delete(event.code);
    };
    const onBlur = () => {
      this.held.clear();
      this.throttleHeld = 0;
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    this.disposers.push(() => window.removeEventListener('keydown', onKeyDown));
    this.disposers.push(() => window.removeEventListener('keyup', onKeyUp));
    this.disposers.push(() => window.removeEventListener('blur', onBlur));
  }

  /** Rebind a fresh copy of the bindings object; called after the player edits them. */
  setBindings(bindings: KeyBindings): void {
    Object.assign(this.bindings, bindings);
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.held.clear();
      this.throttleHeld = 0;
    }
  }

  /**
   * Wait for the next key press and hand it back. Used by the controls screen
   * when the player clicks a binding to change it.
   */
  captureKey(callback: (code: string) => void): () => void {
    this.captureTarget = callback;
    return () => {
      if (this.captureTarget === callback) this.captureTarget = null;
    };
  }

  isBound(code: string): ControlAction | null {
    for (const action of Object.keys(this.bindings) as ControlAction[]) {
      if (this.bindings[action] === code) return action;
    }
    return null;
  }

  private isTextTarget(event: KeyboardEvent): boolean {
    const target = event.target as HTMLElement | null;
    if (!target) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (this.captureTarget) {
      event.preventDefault();
      const callback = this.captureTarget;
      this.captureTarget = null;
      callback(event.code);
      return;
    }
    if (this.isTextTarget(event)) return;
    // Let the browser keep the keys it needs: reload, fullscreen escape, find,
    // dev tools, and the modifier combinations that belong to the operating system.
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (RESERVED.has(event.code)) return;

    const action = this.isBound(event.code);
    if (!action) {
      if (!event.repeat && event.code.startsWith('Key')) this.handlers.onUnbound?.(event.code);
      return;
    }
    // A key press for an axis always counts as that axis being held, even when
    // the press only carries the action because a rebind pointed another action
    // at the same code. Tracking "held" from the binding lookup alone would let
    // a stale entry survive a keyup it never saw.
    this.held.add(event.code);
    // Single-shot actions fire on the press, not on the repeat.
    if (!event.repeat) {
      const once = this.singleShot(action);
      if (once) {
        event.preventDefault();
        this.handlers.onAction?.(once);
        this.held.add(event.code);
        return;
      }
    }
    this.held.add(event.code);
    if (this.isAxis(action)) event.preventDefault();
  }

  private isAxis(action: ControlAction): boolean {
    return AXIS_ACTIONS.some((entry) => entry.action === action) || action === 'throttleUp' || action === 'throttleDown' || action === 'trimUp' || action === 'trimDown';
  }

  private singleShot(action: ControlAction): InputEventKind | null {
    switch (action) {
      case 'gear':
        return 'GEAR';
      case 'flapsUp':
        return 'FLAP_UP';
      case 'flapsDown':
        return 'FLAP_DOWN';
      case 'camera':
        return 'CAMERA';
      case 'hud':
        return 'HUD';
      case 'pause':
        return 'PAUSE';
      case 'restart':
        return 'RESTART';
      case 'menu':
        return 'MENU';
      case 'parkingBrake':
        return 'PARKING_BRAKE';
      case 'starter':
        return 'STARTER';
      case 'master':
        return 'MASTER';
      case 'mixtureRich':
        return 'MIXTURE_RICH';
      case 'mixtureLean':
        return 'MIXTURE_LEAN';
      case 'carbHeat':
        return 'CARB_HEAT';
      default:
        return null;
    }
  }

  private down(action: ControlAction): boolean {
    return this.held.has(this.bindings[action]);
  }

  /**
   * Whether the key bound to an action is being held right now, for the controls
   * that are momentary rather than toggled - the starter, above all, which has to
   * be held while the engine turns over and released the moment it catches.
   */
  isHeld(action: ControlAction): boolean {
    return this.held.has(this.bindings[action]);
  }

  /**
   * Move the power lever without a key, for pilots flying with the mouse: the
   * wheel winds the same accumulated position the keys do, so the lever keeps
   * its stops and its friction either way.
   */
  nudgeThrottle(amount: number): void {
    this.throttleHeld = clamp01(this.throttleHeld + amount);
  }

  /** Move one smoothed axis toward its target by the rate for this frame. */
  private approach(current: number, target: number, rate: number, dt: number): number {
    const step = rate * dt;
    if (current < target) return Math.min(target, current + step);
    if (current > target) return Math.max(target, current - step);
    return current;
  }

  /**
   * Advance the smoothed axes. Called once per rendered frame with the real
   * frame time: control feel must not depend on the physics step size.
   *
   * @param pitchRateRadS Current pitch rate, radians per second, positive nose
   *   up. Used only by the autoCenter ease-off below; pass 0 to disable it.
   */
  update(dt: number, pitchRateRadS = 0): InputSnapshot {
    if (!this.enabled) {
      this.axes.pitch = 0;
      this.axes.roll = 0;
      this.axes.yaw = 0;
      this.axes.brakes = 0;
      this.throttleHeld = 0;
    } else {
      const sensitivity = this.settings.sensitivity;
      let pitchTarget = (this.down('pitchUp') ? 1 : 0) + (this.down('pitchDown') ? -1 : 0);
      const brakeTarget = this.down('brakes') ? 1 : 0;
      // Ease-off (autoCenter): when the aeroplane is already pitching in the
      // held direction faster than a healthy rotation asks for, stop winding the
      // stick further and let it drift back toward neutral. The held key becomes
      // a rate demand instead of a position demand, so it can never outrun the
      // aeroplane's response and pin full aft stick - which is the one input a
      // keyboard cannot feather and the wing cannot forgive.
      if (this.settings.autoCenter && pitchTarget !== 0) {
        const withTheNose = pitchTarget > 0 ? pitchRateRadS : -pitchRateRadS;
        if (withTheNose > PITCH_EASE_OFF_RATE) pitchTarget = 0;
      }
      // Opposite keys cancel rather than add: holding both roll keys puts the
      // ailerons back to neutral. A target is only ever -1, 0 or +1, so a stuck
      // key can never fight its opposite number into a doubled input.
      const rollTarget = (this.down('rollRight') ? 1 : 0) + (this.down('rollLeft') ? -1 : 0);
      const yawTarget = (this.down('yawRight') ? 1 : 0) + (this.down('yawLeft') ? -1 : 0);

      const pitchRate = pitchTarget === 0 ? 4.5 : 2.4;
      const rollRate = rollTarget === 0 ? 5.0 : 3.0;
      const yawRate = yawTarget === 0 ? 5.0 : 3.0;

      // autoCenter off: the axes hold their position when the keys are released,
      // the way a friction-only yoke does, for pilots who prefer absolute stick
      // positions. Brakes spring back and the power lever keeps its friction
      // either way, so those two are unaffected.
      const centering = this.settings.autoCenter;
      const pitchGoal = pitchTarget === 0 && !centering ? this.axes.pitch : clampControl(pitchTarget * sensitivity);
      const rollGoal = rollTarget === 0 && !centering ? this.axes.roll : clampControl(rollTarget * sensitivity);
      const yawGoal = yawTarget === 0 && !centering ? this.axes.yaw : clampControl(yawTarget * sensitivity);

      this.axes.pitch = this.approach(this.axes.pitch, pitchGoal, pitchRate, dt);
      this.axes.roll = this.approach(this.axes.roll, rollGoal, rollRate, dt);
      this.axes.yaw = this.approach(this.axes.yaw, yawGoal, yawRate, dt);
      this.axes.brakes = this.approach(this.axes.brakes, brakeTarget, brakeTarget > this.axes.brakes ? 4 : 6, dt);

      // The power lever has no reverse: it stops at idle and stops at full. Letting
      // the accumulator run negative would mean a second and a half of doing
      // nothing every time the pilot wanted power back after backing it off.
      const throttleTarget = (this.down('throttleUp') ? 1 : 0) + (this.down('throttleDown') ? -1 : 0);
      this.throttleHeld = clamp01(this.throttleHeld + throttleTarget * dt * 0.55);
    }

    return {
      elevator: this.axes.pitch * (this.settings.invertPitch ? -1 : 1),
      aileron: this.axes.roll,
      rudder: this.axes.yaw,
      throttleRate: this.throttleHeld,
      brakeLeft: this.axes.brakes,
      brakeRight: this.axes.brakes,
      trimRate: (this.down('trimUp') ? 1 : 0) + (this.down('trimDown') ? -1 : 0),
    };
  }

  dispose(): void {
    for (const dispose of this.disposers) dispose();
    this.disposers.length = 0;
    this.held.clear();
  }
}

/**
 * Human-readable name for a key code, used on the controls screen and in the
 * on-screen reference. Covers the keys the default bindings use and a few more.
 */
export function keyLabel(code: string): string {
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Arrow')) return code.slice(5).toUpperCase();
  const named: Record<string, string> = {
    ShiftLeft: 'L SHIFT',
    ShiftRight: 'R SHIFT',
    ControlLeft: 'L CTRL',
    ControlRight: 'R CTRL',
    AltLeft: 'L ALT',
    AltRight: 'R ALT',
    Space: 'SPACE',
    Period: '.',
    Comma: ',',
    Escape: 'ESC',
    Enter: 'ENTER',
    Backquote: '`',
    Minus: '-',
    Equal: '=',
    BracketLeft: '[',
    BracketRight: ']',
    Slash: '/',
  };
  return named[code] ?? code;
}