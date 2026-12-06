/**
 * Every screen that is not in the cockpit: the menu, lesson selection, briefings,
 * pause, settings, the controls reference and the results report.
 *
 * One manager owns the overlay element and shows one screen at a time. Screens
 * are rebuilt from their data each time they are shown rather than kept alive,
 * which costs a few milliseconds and removes an entire class of "the settings
 * screen showed a stale value" bugs.
 */

import type { LandingReport } from '../sim/landing';
import { msToKt } from '../sim/constants';
import { LANDING_TIER_LABEL } from '../sim/landing';
import type { LessonResult, LessonSummary } from '../game/training';
import { keyLabel, type ControlAction } from '../game/input';
import { DEFAULT_BINDINGS, type Progress, type Settings } from '../game/settings';

export type ScreenName = 'menu' | 'lessons' | 'briefing' | 'pause' | 'settings' | 'controls' | 'results' | 'none';

/** What the manager can ask the game to do. Everything a button can mean. */
export interface ScreenActions {
  selectLesson(lessonId: number): void;
  startLesson(lessonId: number): void;
  startFreeFlight(): void;
  resume(): void;
  restart(): void;
  mainMenu(): void;
  /** Called after any settings change so the game can apply and persist it. */
  settingsChanged(): void;
  /** Called when a binding is captured from the keyboard. */
  rebind(action: ControlAction, code: string): void;
  resetBindings(): void;
  retryLesson(): void;
  nextLesson(): void;
  /** Where to go back to when a sub-screen is dismissed. */
  back(): void;
}

export interface ScreenData {
  settings: Settings;
  progress: Progress;
  lessons: LessonSummary[];
  /** Set while a briefing is open. */
  briefingLesson: LessonSummary | null;
  briefingObjectives: { label: string; hint: string }[];
  /** Set when a lesson has finished. */
  result: LessonResult | null;
  /** Set while paused, so the pause screen can say what was happening. */
  pausedSummary: string | null;
  /** Called to ask the user for a key press while rebinding. */
  captureKey: (callback: (code: string) => void) => () => void;
}

/** Build an element without a builder library. */
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function button(label: string, className: string, onClick: () => void): HTMLButtonElement {
  const element = el('button', `button ${className}`, label);
  element.type = 'button';
  element.addEventListener('click', onClick);
  return element;
}

/** A labelled row of choices, used by the settings screen. */
function settingRow(
  name: string,
  control: HTMLElement,
  description: string,
): HTMLElement {
  const row = el('div', 'setting');
  const text = el('div', 'setting__text');
  text.append(el('span', 'setting__name', name), el('span', 'setting__hint', description));
  row.append(text, control);
  return row;
}

function select<T extends string>(options: [T, string][], value: T, onChange: (value: T) => void): HTMLSelectElement {
  const element = el('select', 'setting__control');
  for (const [optionValue, optionLabel] of options) {
    const option = document.createElement('option');
    option.value = optionValue;
    option.textContent = optionLabel;
    option.selected = optionValue === value;
    element.append(option);
  }
  element.addEventListener('change', () => onChange(element.value as T));
  return element;
}

function toggle(value: boolean, onChange: (value: boolean) => void): HTMLInputElement {
  const element = el('input', 'setting__control setting__control--toggle');
  element.type = 'checkbox';
  element.checked = value;
  element.addEventListener('change', () => onChange(element.checked));
  return element;
}

function slider(min: number, max: number, step: number, value: number, onChange: (value: number) => void): HTMLInputElement {
  const element = el('input', 'setting__control setting__control--slider');
  element.type = 'range';
  element.min = String(min);
  element.max = String(max);
  element.step = String(step);
  element.value = String(value);
  element.addEventListener('input', () => onChange(Number(element.value)));
  return element;
}

export class ScreenManager {
  private readonly host: HTMLElement;
  private readonly actions: ScreenActions;
  private current: ScreenName = 'none';
  private cancelCapture: (() => void) | null = null;

  constructor(host: HTMLElement, actions: ScreenActions) {
    this.host = host;
    this.actions = actions;
  }

  get screen(): ScreenName {
    return this.current;
  }

  get isOpen(): boolean {
    return this.current !== 'none';
  }

  /** Show one screen. Everything else is torn down. */
  show(name: ScreenName, data: ScreenData): void {
    this.cancelCapture?.();
    this.cancelCapture = null;
    this.current = name;
    this.host.textContent = '';
    this.host.hidden = name === 'none';
    if (name === 'none') return;

    const sheet = el('div', 'sheet');
    this.host.append(sheet);
    switch (name) {
      case 'menu':
        this.buildMenu(sheet, data);
        break;
      case 'lessons':
        this.buildLessons(sheet, data);
        break;
      case 'briefing':
        this.buildBriefing(sheet, data);
        break;
      case 'pause':
        this.buildPause(sheet, data);
        break;
      case 'settings':
        this.buildSettings(sheet, data);
        break;
      case 'controls':
        this.buildControls(sheet, data);
        break;
      case 'results':
        this.buildResults(sheet, data);
        break;
    }
  }

  /** Hide everything. The overlay is empty, so nothing is left to click through. */
  close(): void {
    this.cancelCapture?.();
    this.cancelCapture = null;
    this.current = 'none';
    this.host.textContent = '';
    this.host.hidden = true;
  }

  // --- main menu -------------------------------------------------------------

  private buildMenu(sheet: HTMLElement, data: ScreenData): void {
    sheet.classList.add('sheet--menu');
    sheet.append(el('div', 'sheet__eyebrow', 'FLIGHT TRAINING SIMULATOR'));
    sheet.append(el('h1', 'sheet__title', 'RUNWAY ROOKIE'));
    sheet.append(
      el(
        'p',
        'sheet__lede',
        'A Cessna-style trainer, one runway, and a course of six lessons. Start the engine, taxi, rotate, fly, stall and land it - and find out how the aeroplane was actually behaving the whole time.',
      ),
    );

    const completed = Object.values(data.progress.lessons).filter((score) => score > 0).length;
    const best = data.progress.bestLanding;
    const summary = el('div', 'menu__record');
    summary.append(
      el('span', 'menu__record-item', `${completed} / ${data.lessons.length || 6} lessons completed`),
      el('span', 'menu__record-item', best >= 0 ? `Best landing ${best.toFixed(0)} / 100` : 'No graded landing yet'),
      el('span', 'menu__record-item', `${(data.progress.flightSeconds / 60).toFixed(1)} minutes airborne`),
    );
    sheet.append(summary);

    const actions = el('div', 'sheet__actions');
    actions.append(
      button('TRAINING', 'button--primary', () => this.show('lessons', data)),
      button('FREE FLIGHT', '', () => this.actions.startFreeFlight()),
      button('SETTINGS', '', () => this.show('settings', data)),
      button('CONTROLS', '', () => this.show('controls', data)),
    );
    sheet.append(actions);

    sheet.append(
      el(
        'p',
        'sheet__foot',
        'Keyboard and mouse. W/S pitch, A/D roll, Q/E rudder, L SHIFT / L CTRL throttle, G gear, F/V flaps, B brakes, C camera, P pause, R restart, H HUD, ESC menu.',
      ),
    );
  }

  // --- lesson selection ------------------------------------------------------

  private buildLessons(sheet: HTMLElement, data: ScreenData): void {
    sheet.append(el('div', 'sheet__eyebrow', 'TRAINING'));
    sheet.append(el('h2', 'sheet__title', 'The course'));

    const list = el('div', 'lesson-list');
    for (const lesson of data.lessons) {
      const score = data.progress.lessons[String(lesson.id)] ?? 0;
      const card = el('button', 'lesson');
      card.type = 'button';
      const head = el('div', 'lesson__head');
      head.append(
        el('span', 'lesson__number', String(lesson.id)),
        el('span', 'lesson__title', lesson.title),
        el('span', 'lesson__state', score > 0 ? `PASSED · ${score.toFixed(0)}` : 'not flown'),
      );
      card.append(head, el('p', 'lesson__summary', lesson.summary));
      const outcomes = el('ul', 'lesson__outcomes');
      for (const outcome of lesson.outcomes) outcomes.append(el('li', '', outcome));
      card.append(outcomes);
      card.addEventListener('click', () => this.actions.selectLesson(lesson.id));
      list.append(card);
    }
    sheet.append(list);

    const actions = el('div', 'sheet__actions');
    actions.append(button('BACK', '', () => this.show('menu', data)));
    sheet.append(actions);
  }

  // --- briefing --------------------------------------------------------------

  private buildBriefing(sheet: HTMLElement, data: ScreenData): void {
    const lesson = data.briefingLesson;
    if (!lesson) {
      this.show('menu', data);
      return;
    }
    sheet.append(el('div', 'sheet__eyebrow', `LESSON ${lesson.id} BRIEFING`));
    sheet.append(el('h2', 'sheet__title', lesson.title));
    sheet.append(el('p', 'sheet__lede', lesson.summary));

    const briefing = el('ul', 'briefing');
    for (const line of this.briefingLines) briefing.append(el('li', '', line));
    sheet.append(briefing);

    if (data.briefingObjectives.length) {
      sheet.append(el('h3', 'sheet__subtitle', 'You are marked on'));
      const objectives = el('ol', 'briefing__objectives');
      for (const objective of data.briefingObjectives) {
        const item = el('li', 'briefing__objective');
        item.append(el('span', '', objective.label), el('span', 'briefing__hint', objective.hint));
        objectives.append(item);
      }
      sheet.append(objectives);
    }

    const actions = el('div', 'sheet__actions');
    actions.append(
      button('BEGIN', 'button--primary', () => this.actions.startLesson(lesson.id)),
      button('BACK', '', () => this.show('lessons', data)),
    );
    sheet.append(actions);
  }

  /** Filled in by the game: the briefing belongs to the lesson runner. */
  private briefingLines: string[] = [];

  setBriefing(lines: readonly string[]): void {
    this.briefingLines = [...lines];
  }

  // --- pause -----------------------------------------------------------------

  private buildPause(sheet: HTMLElement, data: ScreenData): void {
    sheet.append(el('div', 'sheet__eyebrow', 'PAUSED'));
    sheet.append(el('h2', 'sheet__title', 'Holding position in time'));
    if (data.pausedSummary) sheet.append(el('p', 'sheet__lede', data.pausedSummary));

    const actions = el('div', 'sheet__actions sheet__actions--column');
    actions.append(
      button('RESUME FLIGHT', 'button--primary', () => this.actions.resume()),
      button('RESTART ATTEMPT', '', () => this.actions.restart()),
      button('SETTINGS', '', () => this.show('settings', data)),
      button('CONTROLS', '', () => this.show('controls', data)),
      button('MAIN MENU', '', () => this.actions.mainMenu()),
    );
    sheet.append(actions);
  }

  // --- settings --------------------------------------------------------------

  private buildSettings(sheet: HTMLElement, data: ScreenData): void {
    const settings = data.settings;
    sheet.append(el('div', 'sheet__eyebrow', 'SETTINGS'));
    sheet.append(el('h2', 'sheet__title', 'Simulation and display'));

    const list = el('div', 'settings');
    list.append(
      settingRow('Quality', select([
        ['low', 'Low'],
        ['medium', 'Medium'],
        ['high', 'High'],
      ], settings.quality, (value) => {
        settings.quality = value;
        this.actions.settingsChanged();
      }), 'Shadow detail, cloud count and render resolution. Lower it if the frame rate drops.'),
      settingRow('Adaptive quality', toggle(settings.adaptiveQuality, (value) => {
        settings.adaptiveQuality = value;
        this.actions.settingsChanged();
      }), 'If the frame rate drops, quality steps itself down to hold it - and steps back up when there is headroom again. Never above the quality you picked.'),
      settingRow('Shadows', toggle(settings.shadows, (value) => {
        settings.shadows = value;
        this.actions.settingsChanged();
      }), 'Sun shadows from the aircraft and the airport buildings.'),
      settingRow('Units', select([
        ['imperial', 'Knots / feet'],
        ['metric', 'Kilometres per hour / metres'],
      ], settings.units, (value) => {
        settings.units = value;
        this.actions.settingsChanged();
      }), 'Every instrument and readout follows this.'),
      settingRow('Control sensitivity', slider(0.4, 1.6, 0.1, settings.sensitivity, (value) => {
        settings.sensitivity = value;
        this.actions.settingsChanged();
      }), 'How far the controls travel for a given key hold.'),
      settingRow('Controls centre themselves', toggle(settings.autoCenter, (value) => {
        settings.autoCenter = value;
        this.actions.settingsChanged();
      }), 'Return the controls to neutral when the keys are released, and ease the elevator off as the aeroplane starts answering.'),
      settingRow('Invert pitch', toggle(settings.invertPitch, (value) => {
        settings.invertPitch = value;
        this.actions.settingsChanged();
      }), 'Pull the stick toward you for nose down, as in some simulators.'),
      settingRow('Mouse flying', toggle(settings.mouseFlight, (value) => {
        settings.mouseFlight = value;
        this.actions.settingsChanged();
      }), 'The mouse joins the flight controls: pointer position from the screen centre works the ailerons and elevator, holding the right button works the rudder, and the wheel works the throttle. The keys keep working.'),
      settingRow('Volume', slider(0, 1, 0.05, settings.volume, (value) => {
        settings.volume = value;
        if (value > 0) settings.muted = false;
        this.actions.settingsChanged();
      }), 'Engine, wind, warnings and gear.'),
      settingRow('Mute', toggle(settings.muted, (value) => {
        settings.muted = value;
        this.actions.settingsChanged();
      }), 'Silence everything.'),
      settingRow('Instrument panel', toggle(settings.showInstruments, (value) => {
        settings.showInstruments = value;
        this.actions.settingsChanged();
      }), 'The analog six-pack. Shown in the cockpit view.'),
      settingRow('Heads-up display', toggle(settings.showHud, (value) => {
        settings.showHud = value;
        this.actions.settingsChanged();
      }), 'Quick-glance numbers and warnings over the 3D view.'),
      settingRow('Instructor and status panels', toggle(settings.showSidebar, (value) => {
        settings.showSidebar = value;
        this.actions.settingsChanged();
      }), 'The remarks and the flight status block on the right.'),
      settingRow('Wind speed', slider(0, 15, 0.5, settings.wind.speedMs, (value) => {
        settings.wind.speedMs = value;
        this.actions.settingsChanged();
      }), 'Mean wind at the airfield, metres per second. Crosswinds need an approach flown crabbed or with a slip.'),
      settingRow('Wind from', slider(0, 360, 5, settings.wind.fromDeg, (value) => {
        settings.wind.fromDeg = value;
        this.actions.settingsChanged();
      }), 'Compass bearing the wind comes FROM, in degrees. 360 is a headwind on runway 36.'),
      settingRow('Turbulence', slider(0, 1, 0.05, settings.wind.turbulence, (value) => {
        settings.wind.turbulence = value;
        this.actions.settingsChanged();
      }), 'How rough the air is. 0 is a mirror-like calm; 1 is a bumpy afternoon.'),
      settingRow(
        'Gust pattern',
        button('NEW PATTERN', '', () => {
          settings.wind.seed = 1 + Math.floor(Math.random() * 999_999);
          this.actions.settingsChanged();
        }),
        'The gusts repeat the same pattern for a given seed. Draw a fresh one when you want different air.',
      ),
    );
    sheet.append(list);

    const actions = el('div', 'sheet__actions');
    actions.append(button('BACK', 'button--primary', () => this.actions.back()));
    sheet.append(actions);
  }

  // --- controls --------------------------------------------------------------

  private static readonly CONTROL_ROWS: [ControlAction, string, string][] = [
    ['pitchUp', 'Pitch', 'Nose up - hold to rotate'],
    ['pitchDown', 'Pitch', 'Nose down - lower the nose in a stall'],
    ['rollLeft', 'Roll', 'Left wing down'],
    ['rollRight', 'Roll', 'Right wing down - banking turns'],
    ['yawLeft', 'Rudder', 'Left rudder, nosewheel steering on the ground'],
    ['yawRight', 'Rudder', 'Right rudder'],
    ['throttleUp', 'Throttle', 'Power up'],
    ['throttleDown', 'Throttle', 'Power down'],
    ['trimUp', 'Trim', 'Nose-up trim'],
    ['trimDown', 'Trim', 'Nose-down trim'],
    ['flapsDown', 'Flaps', 'More flaps - slower approach, more drag'],
    ['flapsUp', 'Flaps', 'Fewer flaps - clean the aeroplane up'],
    ['gear', 'Landing gear', 'Extend and retract'],
    ['brakes', 'Brakes', 'Both brakes while held'],
    ['parkingBrake', 'Parking brake', 'Latch on and off'],
    ['starter', 'Starter', 'Hold to crank the engine'],
    ['master', 'Master switch', 'Electrical power'],
    ['mixtureRich', 'Mixture', 'Mixture richer — more power at altitude'],
    ['mixtureLean', 'Mixture', 'Mixture leaner — less fuel flow'],
    ['carbHeat', 'Carb heat', 'Carburettor heat on/off — a little power loss'],
    ['camera', 'Camera', 'Cockpit, chase, spotter, orbit'],
    ['hud', 'HUD', 'Show and hide the overlay'],
    ['pause', 'Pause', 'Pause the flight'],
    ['restart', 'Restart', 'Start the attempt again'],
    ['menu', 'Menu', 'Pause menu and screens'],
  ];

  private buildControls(sheet: HTMLElement, data: ScreenData): void {
    sheet.append(el('div', 'sheet__eyebrow', 'CONTROLS'));
    sheet.append(el('h2', 'sheet__title', 'How to fly it'));
    sheet.append(
      el('p', 'sheet__lede', 'Click any key to rebind it. Browser shortcuts are never captured, and nothing is bound to a key the browser needs.'),
    );

    const table = el('div', 'bindings');
    for (const [action, group, description] of ScreenManager.CONTROL_ROWS) {
      const row = el('div', 'binding');
      row.append(el('span', 'binding__group', group), el('span', 'binding__name', description));
      const key = button(keyLabel(data.settings.bindings[action]), 'binding__key', () => {
        row.classList.add('is-listening');
        const keyButton = row.querySelector<HTMLButtonElement>('.binding__key');
        if (keyButton) keyButton.textContent = 'PRESS A KEY';
        this.cancelCapture?.();
        this.cancelCapture = data.captureKey((code) => {
          row.classList.remove('is-listening');
          this.cancelCapture = null;
          this.actions.rebind(action, code);
          this.show('controls', data);
        });
      });
      row.append(key);
      table.append(row);
    }
    sheet.append(table);

    const actions = el('div', 'sheet__actions');
    actions.append(
      button('RESET TO DEFAULTS', '', () => {
        data.settings.bindings = { ...DEFAULT_BINDINGS };
        this.actions.resetBindings();
        this.show('controls', data);
      }),
      button('BACK', 'button--primary', () => this.actions.back()),
    );
    sheet.append(actions);

    sheet.append(
      el(
        'p',
        'sheet__foot',
        'Mouse: drag to look around in the chase, spotter and orbit cameras, wheel to zoom. In the cockpit the panel gauges are drawn from the same flight model as the 3D view.',
      ),
    );
  }

  // --- results ---------------------------------------------------------------

  private buildResults(sheet: HTMLElement, data: ScreenData): void {
    const result = data.result;
    if (!result) {
      this.show('menu', data);
      return;
    }
    const passed = result.status === 'PASSED';
    sheet.append(el('div', 'sheet__eyebrow', passed ? 'LESSON COMPLETE' : 'ATTEMPT ENDED'));
    sheet.append(el('h2', 'sheet__title', `${result.objectivesCompleted} / ${result.objectivesTotal} — ${result.title}`));
    sheet.append(
      el('p', 'sheet__lede', result.mistake ?? 'Every objective was completed by flying the aeroplane, not by reading the briefing.'),
    );
    sheet.append(
      el('div', `verdict verdict--${passed ? 'pass' : 'fail'}`, passed ? 'PASSED' : 'NOT PASSED'),
    );

    if (result.landing) sheet.append(this.landingReport(result.landing));

    const actions = el('div', 'sheet__actions');
    if (!passed) actions.append(button('TRY AGAIN', 'button--primary', () => this.actions.retryLesson()));
    else if (result.lessonId < 6) actions.append(button('NEXT LESSON', 'button--primary', () => this.actions.nextLesson()));
    else actions.append(button('FREE FLIGHT', 'button--primary', () => this.actions.startFreeFlight()));
    actions.append(button('MAIN MENU', '', () => this.actions.mainMenu()));
    sheet.append(actions);
  }

  /** The landing breakdown: tier, score, every category, and what to do next. */
  private landingReport(report: LandingReport): HTMLElement {
    const wrap = el('div', 'report');
    const head = el('div', 'report__head');
    head.append(
      el('span', `report__tier report__tier--${report.tier.toLowerCase()}`, LANDING_TIER_LABEL[report.tier]),
      el('span', 'report__score', `${report.score.toFixed(0)} / 100`),
    );
    wrap.append(head);

    const categories = el('div', 'report__categories');
    for (const category of report.categories) {
      const row = el('div', 'report__category');
      const bar = el('div', 'report__bar');
      const fill = el('div', 'report__bar-fill');
      fill.style.width = `${((category.weight > 0 ? category.score / category.weight : 0) * 100).toFixed(0)}%`;
      bar.append(fill);
      row.append(
        el('span', 'report__category-name', category.label),
        bar,
        el('span', 'report__category-score', `${category.score.toFixed(0)} / ${category.weight.toFixed(0)}`),
      );
      if (category.note) row.append(el('span', 'report__note', category.note));
      categories.append(row);
    }
    wrap.append(categories);

    const lists = el('div', 'report__lists');
    const addList = (title: string, items: string[], className: string): void => {
      if (!items.length) return;
      const block = el('div', `report__list ${className}`);
      block.append(el('h4', '', title));
      const ul = el('ul', 'report__list-items');
      for (const item of items) ul.append(el('li', '', item));
      block.append(ul);
      lists.append(block);
    };
    addList('What went wrong', report.errors, 'report__list--errors');
    addList('What went well', report.successes, 'report__list--successes');
    addList('Next time', report.recommendations, 'report__list--tips');
    wrap.append(lists);

    if (report.touchdown) {
      const facts = el('div', 'report__facts');
      facts.append(
        el('span', '', `Touchdown ${msToKt(report.touchdown.iasMs).toFixed(0)} kt`),
        el('span', '', `Sink ${(report.touchdown.verticalSpeedMs).toFixed(1)} m/s`),
        el('span', '', `Peak ${report.touchdown.impactGs.toFixed(1)} g`),
        el('span', '', `Roll-out ${report.rolloutS.toFixed(0)} s`),
        el('span', '', report.stoppedOnRunway ? 'Stopped on the runway' : `Overrun ${report.overrunM.toFixed(0)} m`),
      );
      wrap.append(facts);
    }
    return wrap;
  }

}