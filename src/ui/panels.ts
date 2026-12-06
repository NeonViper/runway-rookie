/**
 * Side panels: what the instructor says, how the flight is going, and what the
 * lesson is asking for.
 *
 * Three separate surfaces because they answer three different questions. The
 * instructor panel answers "what just happened and what should I do". The status
 * block answers "where am I". The objectives panel answers "what am I being
 * marked on" - and it is driven by the lesson runner's real checklist, including
 * the hold timer, so a line only fills in when the aeroplane has actually done
 * the thing for as long as the lesson requires.
 */

import type { FlightData } from '../sim/aircraft';
import type { Controls } from '../sim/controls';
import type { InstructorMessage } from '../game/instructor';
import type { LessonSummary, ObjectiveProgress } from '../game/training';
import { fmt, fmtAltitude, fmtHeading, fmtSpeed, fmtVerticalSpeed, type UnitSystem } from './units';

/** How long a remark stays on the panel before it fades out of the log. */
const MESSAGE_LIFE_S = 12;
/** How many remarks the log keeps at once. */
const MESSAGE_LIMIT = 5;

export class InstructorPanel {
  private readonly host: HTMLElement;
  private readonly log: HTMLElement;
  private visible = true;

  constructor(host: HTMLElement) {
    this.host = host;
    host.classList.add('instructor');
    const heading = document.createElement('div');
    heading.className = 'instructor__heading';
    heading.textContent = 'INSTRUCTOR';
    this.log = document.createElement('div');
    this.log.className = 'instructor__log';
    this.log.setAttribute('aria-live', 'polite');
    host.append(heading, this.log);
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.host.hidden = !visible;
  }

  /** Drop everything: a new attempt should not inherit the last one's remarks. */
  clear(): void {
    this.log.textContent = '';
  }

  /** Add a remark. Repeats of the same rule replace the older copy in place. */
  push(message: InstructorMessage): void {
    const existing = this.log.querySelector<HTMLElement>(`[data-id="${message.id}"]`);
    if (existing) existing.remove();

    const element = document.createElement('div');
    element.className = 'instructor__message';
    element.dataset.severity = message.severity;
    element.dataset.id = message.id;
    element.textContent = message.text;
    this.log.prepend(element);

    while (this.log.children.length > MESSAGE_LIMIT) {
      this.log.lastElementChild?.remove();
    }
  }

  /** Age the log. Called every frame; only touches the DOM when something fades. */
  update(elapsedS: number): void {
    if (!this.visible) return;
    for (const element of Array.from(this.log.children) as HTMLElement[]) {
      const born = Number(element.dataset.born ?? elapsedS);
      const age = elapsedS - born;
      if (age > MESSAGE_LIFE_S) element.remove();
      else element.classList.toggle('is-fading', age > MESSAGE_LIFE_S - 3);
    }
  }

  /** Stamp the arrival time of everything currently on the log. */
  markElapsed(elapsedS: number): void {
    for (const element of Array.from(this.log.children) as HTMLElement[]) {
      if (!element.dataset.born) element.dataset.born = String(elapsedS);
    }
  }
}

/** The always-on flight status block. */
export class StatusPanel {
  private readonly host: HTMLElement;
  private readonly rows = new Map<string, HTMLElement>();
  private readonly cache = new Map<string, string>();
  private visible = true;

  private static readonly FIELDS: [string, string][] = [
    ['mode', 'MODE'],
    ['clock', 'ELAPSED'],
    ['ias', 'AIRSPEED'],
    ['alt', 'ALTITUDE'],
    ['agl', 'HEIGHT AGL'],
    ['vs', 'VERTICAL SPEED'],
    ['hdg', 'HEADING'],
    ['thr', 'THROTTLE'],
    ['rpm', 'ENGINE'],
    ['fuel', 'FUEL'],
    ['surface', 'SURFACE'],
    ['runway', 'RUNWAY 36'],
  ];

  constructor(host: HTMLElement) {
    this.host = host;
    host.classList.add('status');
    const heading = document.createElement('div');
    heading.className = 'status__heading';
    heading.textContent = 'FLIGHT STATUS';
    host.append(heading);
    const grid = document.createElement('div');
    grid.className = 'status__grid';
    for (const [key, text] of StatusPanel.FIELDS) {
      const row = document.createElement('div');
      row.className = 'status__row';
      const name = document.createElement('span');
      name.className = 'status__name';
      name.textContent = text;
      const value = document.createElement('span');
      value.className = 'status__value';
      value.dataset.k = key;
      value.textContent = '--';
      row.append(name, value);
      grid.append(row);
      this.rows.set(key, value);
    }
    host.append(grid);
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.host.hidden = !visible;
  }

  set(key: string, text: string): void {
    if (!this.visible) return;
    if (this.cache.get(key) === text) return;
    this.cache.set(key, text);
    const row = this.rows.get(key);
    if (row) row.textContent = text;
  }

  invalidate(): void {
    this.cache.clear();
  }

  update(data: FlightData, controls: Controls, units: UnitSystem, mode: string, elapsedS: number): void {
    if (!this.visible) return;
    this.set('mode', mode);
    this.set('clock', `${fmt(elapsedS / 60)}:${fmt(Math.floor(elapsedS % 60)).padStart(2, '0')}`);
    this.set('ias', `${fmtSpeed(data.iasMs, units)} ${units.speedLabel}`);
    this.set('alt', `${fmtAltitude(data.altitudeM, units)} ${units.altitudeLabel}`);
    this.set('agl', `${fmtAltitude(data.aglM, units)} ${units.altitudeLabel}`);
    this.set('vs', `${fmtVerticalSpeed(data.verticalSpeedMs, units)} ${units.vsLabel}`);
    this.set('hdg', `${fmtHeading(data.headingDeg)}°`);
    this.set('thr', `${fmt(controls.throttle * 100)}%`);
    this.set('rpm', `${fmt(data.engine.rpm)} RPM`);
    this.set('fuel', `${fmt(data.fuelLitres)} L`);
    this.set('surface', data.onGround ? data.groundSurface : 'AIRBORNE');
    this.set('runway', data.onRunway ? `${fmt(data.runwayDistanceM)} m down` : data.onGround ? 'off the runway' : '—');
  }
}

/** The lesson checklist, with the hold timer on the line being worked on. */
export class ObjectivesPanel {
  private readonly host: HTMLElement;
  private readonly title: HTMLElement;
  private readonly list: HTMLElement;
  private readonly hint: HTMLElement;
  private visible = false;
  private currentLesson: LessonSummary | null = null;

  constructor(host: HTMLElement) {
    this.host = host;
    host.classList.add('objectives');
    this.title = document.createElement('div');
    this.title.className = 'objectives__title';
    this.list = document.createElement('ol');
    this.list.className = 'objectives__list';
    this.hint = document.createElement('div');
    this.hint.className = 'objectives__hint';
    this.hint.hidden = true;
    host.append(this.title, this.list, this.hint);
  }

  setLesson(lesson: LessonSummary | null): void {
    this.currentLesson = lesson;
    this.title.textContent = lesson ? `LESSON ${lesson.id} — ${lesson.title}` : '';
    this.list.textContent = '';
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.host.hidden = !visible;
  }

  /** Show a hint the runner offered, and clear it when the next one arrives. */
  showHint(text: string | null): void {
    this.hint.hidden = !text;
    if (text) this.hint.textContent = text;
  }

  update(progress: ObjectiveProgress[]): void {
    if (!this.visible) return;
    if (this.list.children.length !== progress.length) {
      this.list.textContent = '';
      for (const objective of progress) {
        const item = document.createElement('li');
        item.className = 'objectives__item';
        item.dataset.k = objective.id;
        const box = document.createElement('span');
        box.className = 'objectives__box';
        const text = document.createElement('span');
        text.className = 'objectives__text';
        const hold = document.createElement('span');
        hold.className = 'objectives__hold';
        item.append(box, text, hold);
        this.list.append(item);
      }
    }

    progress.forEach((objective, index) => {
      const item = this.list.children[index] as HTMLElement;
      if (!item) return;
      item.classList.toggle('is-complete', objective.complete);
      item.classList.toggle('is-current', objective.current && !objective.complete);
      const text = item.querySelector<HTMLElement>('.objectives__text');
      if (text && text.textContent !== objective.label) text.textContent = objective.label;
      const hold = item.querySelector<HTMLElement>('.objectives__hold');
      if (hold) {
        const showing = !objective.complete && objective.holdFrac > 0.02;
        hold.hidden = !showing;
        if (showing) hold.style.width = `${(objective.holdFrac * 100).toFixed(0)}%`;
      }
      const box = item.querySelector<HTMLElement>('.objectives__box');
      if (box) box.textContent = objective.complete ? '✓' : String(index + 1);
    });
    void this.currentLesson;
  }
}

/** Transient messages for things the game did in response to a key press. */
export class Toast {
  private readonly host: HTMLElement;
  private timer: number | null = null;

  constructor(host: HTMLElement) {
    this.host = host;
  }

  show(text: string, ms = 2200): void {
    this.host.textContent = text;
    this.host.classList.add('is-visible');
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.host.classList.remove('is-visible');
      this.timer = null;
    }, ms);
  }

  dispose(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
  }
}