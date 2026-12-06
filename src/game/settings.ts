/**
 * Player settings and saved progress.
 *
 * Everything here is optional. The game has to remain fully playable when
 * localStorage is missing, blocked by privacy settings or full, so every write
 * goes through a storage wrapper that degrades to memory and every read falls
 * back to the shipped default. Nothing in the game reads storage directly.
 */

import { DEFAULT_WIND, type WindSettings } from '../sim/atmosphere';

export interface KeyBindings {
  pitchUp: string;
  pitchDown: string;
  rollLeft: string;
  rollRight: string;
  yawLeft: string;
  yawRight: string;
  throttleUp: string;
  throttleDown: string;
  trimUp: string;
  trimDown: string;
  flapsUp: string;
  flapsDown: string;
  gear: string;
  brakes: string;
  parkingBrake: string;
  camera: string;
  hud: string;
  pause: string;
  restart: string;
  menu: string;
  starter: string;
  master: string;
  mixtureRich: string;
  mixtureLean: string;
  carbHeat: string;
}

export const DEFAULT_BINDINGS: KeyBindings = {
  pitchUp: 'KeyW',
  pitchDown: 'KeyS',
  rollLeft: 'KeyA',
  rollRight: 'KeyD',
  yawLeft: 'KeyQ',
  yawRight: 'KeyE',
  throttleUp: 'ShiftLeft',
  throttleDown: 'ControlLeft',
  trimUp: 'Period',
  trimDown: 'Comma',
  flapsUp: 'KeyF',
  flapsDown: 'KeyV',
  gear: 'KeyG',
  brakes: 'KeyB',
  parkingBrake: 'KeyK',
  camera: 'KeyC',
  hud: 'KeyH',
  pause: 'KeyP',
  restart: 'KeyR',
  menu: 'Escape',
  starter: 'KeyM',
  master: 'KeyO',
  mixtureRich: 'BracketLeft',
  mixtureLean: 'BracketRight',
  carbHeat: 'KeyX',
};

export type QualityLevel = 'low' | 'medium' | 'high';

export interface Settings {
  bindings: KeyBindings;
  /** Master volume 0..1. */
  volume: number;
  muted: boolean;
  quality: QualityLevel;
  shadows: boolean;
  /** Show the analog panel and the modern HUD together, or HUD only. */
  showInstruments: boolean;
  showHud: boolean;
  showSidebar: boolean;
  /** Flight-control sensitivity multiplier, 0.5..1.5. */
  sensitivity: number;
  /**
   * Ease controls back toward neutral: on key release, and - for pitch - while
   * a key is held but the aeroplane is already answering faster than a healthy
   * rotation asks for. Turning this off leaves the axes holding their position
   * when the keys are released.
   */
  autoCenter: boolean;
  /** Invert the pitch axis, as on a yoke pulled toward you. */
  invertPitch: boolean;
  units: 'imperial' | 'metric';
  /**
   * Fly with the mouse: pointer position relative to the screen centre acts as
   * a self-centring virtual stick, the held right button works the rudder and
   * the wheel works the throttle. Off by default - the keyboard is the primary
   * input - and additive when on, so the keys keep working.
   */
  mouseFlight: boolean;
  /** Step the quality down automatically when the frame rate cannot be held. */
  adaptiveQuality: boolean;
  /** The wind the aeroplane feels: mean speed, direction, gustiness. */
  wind: WindSettings;
}

export const DEFAULT_SETTINGS: Settings = {
  bindings: { ...DEFAULT_BINDINGS },
  volume: 0.7,
  muted: false,
  quality: 'high',
  shadows: true,
  showInstruments: true,
  showHud: true,
  showSidebar: true,
  sensitivity: 1,
  autoCenter: true,
  invertPitch: false,
  units: 'imperial',
  mouseFlight: false,
  adaptiveQuality: true,
  wind: { ...DEFAULT_WIND },
};

/** Progress the player keeps between sessions. */
export interface Progress {
  /** Lesson id -> best score earned, 0..100. */
  lessons: Record<string, number>;
  /** Landing score of the best landing, 0..100, -1 if never landed. */
  bestLanding: number;
  /** Number of landings completed. */
  landings: number;
  /** Total flight time in seconds. */
  flightSeconds: number;
}

export const DEFAULT_PROGRESS: Progress = {
  lessons: {},
  bestLanding: -1,
  landings: 0,
  flightSeconds: 0,
};

export interface SavedState {
  settings: Settings;
  progress: Progress;
}

const STORAGE_KEY = 'runway-rookie.v1';

/** localStorage that never throws, backed by a Map when it is unavailable. */
class SafeStorage {
  private memory = new Map<string, string>();
  private readonly available: boolean;

  constructor() {
    let ok = false;
    try {
      const probe = '__rr_probe__';
      window.localStorage.setItem(probe, '1');
      window.localStorage.removeItem(probe);
      ok = true;
    } catch {
      ok = false;
    }
    this.available = ok;
  }

  get supported(): boolean {
    return this.available;
  }

  read(key: string): string | null {
    try {
      return this.available ? window.localStorage.getItem(key) : (this.memory.get(key) ?? null);
    } catch {
      return this.memory.get(key) ?? null;
    }
  }

  write(key: string, value: string): void {
    this.memory.set(key, value);
    if (!this.available) return;
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // Quota exceeded or blocked: the in-memory copy still works for this session.
    }
  }
}

const storage = new SafeStorage();

/** True when settings will survive a reload; surfaced on the settings screen. */
export const persistenceAvailable = (): boolean => storage.supported;

function mergeBindings(saved: unknown): KeyBindings {
  const bindings = { ...DEFAULT_BINDINGS };
  if (saved && typeof saved === 'object') {
    for (const key of Object.keys(DEFAULT_BINDINGS) as (keyof KeyBindings)[]) {
      const value = (saved as Record<string, unknown>)[key];
      if (typeof value === 'string' && value.length > 0) bindings[key] = value;
    }
  }
  return bindings;
}

const clampUnit = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;

const clampRange = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

/** Merge a saved wind block field by field; anything unusable keeps its default. */
function mergeWind(saved: unknown): WindSettings {
  const wind = { ...DEFAULT_WIND };
  if (saved && typeof saved === 'object') {
    const record = saved as Record<string, unknown>;
    wind.speedMs = clampRange(record.speedMs, 0, 15, wind.speedMs);
    wind.fromDeg = clampRange(record.fromDeg, 0, 360, wind.fromDeg);
    wind.turbulence = clampRange(record.turbulence, 0, 1, wind.turbulence);
    wind.seed = clampRange(record.seed, 1, 1_000_000, wind.seed);
  }
  return wind;
}

export function loadState(): SavedState {
  const fallback: SavedState = {
    settings: { ...DEFAULT_SETTINGS, bindings: { ...DEFAULT_BINDINGS } },
    progress: { ...DEFAULT_PROGRESS, lessons: {} },
  };
  const raw = storage.read(STORAGE_KEY);
  if (!raw) return fallback;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fallback;
  }
  if (!parsed || typeof parsed !== 'object') return fallback;
  const record = parsed as Record<string, unknown>;

  const settings = (record.settings ?? {}) as Record<string, unknown>;
  const progress = (record.progress ?? {}) as Record<string, unknown>;
  const lessons = (progress.lessons ?? {}) as Record<string, unknown>;

  const mergedLessons: Record<string, number> = {};
  for (const [key, value] of Object.entries(lessons)) {
    if (typeof value === 'number' && Number.isFinite(value)) mergedLessons[key] = value;
  }

  return {
    settings: {
      bindings: mergeBindings(settings.bindings),
      volume: clampUnit(settings.volume, DEFAULT_SETTINGS.volume),
      muted: typeof settings.muted === 'boolean' ? settings.muted : DEFAULT_SETTINGS.muted,
      quality: settings.quality === 'low' || settings.quality === 'medium' || settings.quality === 'high' ? settings.quality : DEFAULT_SETTINGS.quality,
      shadows: typeof settings.shadows === 'boolean' ? settings.shadows : DEFAULT_SETTINGS.shadows,
      showInstruments: typeof settings.showInstruments === 'boolean' ? settings.showInstruments : DEFAULT_SETTINGS.showInstruments,
      showHud: typeof settings.showHud === 'boolean' ? settings.showHud : DEFAULT_SETTINGS.showHud,
      showSidebar: typeof settings.showSidebar === 'boolean' ? settings.showSidebar : DEFAULT_SETTINGS.showSidebar,
      sensitivity:
        typeof settings.sensitivity === 'number' && Number.isFinite(settings.sensitivity)
          ? Math.min(1.5, Math.max(0.5, settings.sensitivity))
          : DEFAULT_SETTINGS.sensitivity,
      autoCenter: typeof settings.autoCenter === 'boolean' ? settings.autoCenter : DEFAULT_SETTINGS.autoCenter,
      invertPitch: typeof settings.invertPitch === 'boolean' ? settings.invertPitch : DEFAULT_SETTINGS.invertPitch,
      units: settings.units === 'metric' ? 'metric' : 'imperial',
      mouseFlight: typeof settings.mouseFlight === 'boolean' ? settings.mouseFlight : DEFAULT_SETTINGS.mouseFlight,
      adaptiveQuality: typeof settings.adaptiveQuality === 'boolean' ? settings.adaptiveQuality : DEFAULT_SETTINGS.adaptiveQuality,
      wind: mergeWind(settings.wind),
    },
    progress: {
      lessons: mergedLessons,
      bestLanding: typeof progress.bestLanding === 'number' ? progress.bestLanding : DEFAULT_PROGRESS.bestLanding,
      landings: typeof progress.landings === 'number' ? progress.landings : DEFAULT_PROGRESS.landings,
      flightSeconds: typeof progress.flightSeconds === 'number' ? progress.flightSeconds : DEFAULT_PROGRESS.flightSeconds,
    },
  };
}

export function saveState(state: SavedState): void {
  try {
    storage.write(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Nothing to do: the in-memory copy is already updated by the caller.
  }
}