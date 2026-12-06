import { describe, expect, it } from 'vitest';
import {
  createLesson,
  LessonRunner,
  LESSON_COUNT,
  listLessons,
  type TrainingEvent,
} from '../../src/game/training';
import type { Aircraft, FlightData } from '../../src/sim/aircraft';
import { createControls, type Controls } from '../../src/sim/controls';
import {
  flyApproachAndLand,
  flyTakeoff,
  makeAircraft,
  PHYS_DT,
  type ApproachOptions,
} from '../helpers';

/**
 * A lesson that marks itself complete because the player read the briefing would
 * pass every test written against it. So these tests fly the lessons: a takeoff
 * lesson is completed by taking off, a landing lesson by landing, and a failure
 * is produced by doing the thing the failure is about.
 *
 * Every check runs against the same flight data the instruments draw, which is
 * the only reason the tests are worth anything.
 */

/** Fly one attempt at one lesson, feeding the runner every physics step. */
function attempt(
  lessonId: number,
  seconds: number,
  script: (t: number, data: FlightData, controls: Controls) => void,
): { runner: LessonRunner; events: TrainingEvent[]; aircraft: Aircraft } {
  const aircraft = makeAircraft();
  const runner = new LessonRunner(lessonId);
  const controls = createControls();
  runner.begin(aircraft, controls);
  const events: TrainingEvent[] = [];
  let data = aircraft.getFlightData(controls);
  const steps = Math.round(seconds / PHYS_DT);
  for (let i = 0; i < steps && runner.status === 'RUNNING'; i++) {
    script(aircraft.state.time, data, controls);
    aircraft.step(PHYS_DT, controls);
    data = aircraft.getFlightData(controls);
    events.push(...runner.update(aircraft, data, controls, PHYS_DT));
  }
  return { runner, events, aircraft };
}

const mistakes = (events: TrainingEvent[]): string[] =>
  events.flatMap((e) => (e.kind === 'ended' && e.result.mistake ? [e.result.mistake] : []));

const objectiveIds = (events: TrainingEvent[]): string[] =>
  events.flatMap((e) => (e.kind === 'objective' ? [e.id] : []));

describe('the course', () => {
  it('offers six lessons, each with its own title and checklist', () => {
    expect(LESSON_COUNT).toBe(6);
    const lessons = listLessons();
    expect(lessons.map((l) => l.id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(new Set(lessons.map((l) => l.title)).size).toBe(LESSON_COUNT);
    for (const lesson of lessons) {
      expect(lesson.objectiveCount, `${lesson.title} has no checklist`).toBeGreaterThanOrEqual(3);
      expect(lesson.outcomes.length, `${lesson.title} teaches nothing`).toBeGreaterThanOrEqual(3);
      expect(lesson.summary.length).toBeGreaterThan(0);
    }
  });

  it('builds every lesson with unique objectives and text worth showing', () => {
    for (let id = 1; id <= LESSON_COUNT; id++) {
      const lesson = createLesson(id);
      const ids = lesson.objectives.map((o) => o.id);
      expect(new Set(ids).size, `lesson ${id} repeats an objective id`).toBe(ids.length);
      for (const objective of lesson.objectives) {
        expect(objective.label.trim(), `lesson ${id} has a blank checklist line`).not.toBe('');
        expect(objective.hint.trim(), `${objective.id} has no hint`).not.toBe('');
      }
      expect(lesson.briefing.length, `lesson ${id} has no briefing`).toBeGreaterThan(0);
      expect(typeof lesson.fail).toBe('function');
    }
  });

  it('clamps a lesson id that no longer exists instead of failing', () => {
    // Lesson progress is stored. A save from an older build has to open something.
    expect(createLesson(99).id).toBe(LESSON_COUNT);
    expect(createLesson(-3).id).toBe(1);
    expect(createLesson(2.7).id).toBe(3);
  });
});

describe('the first lesson', () => {
  /** Start the engine, warm it, creep forward, and stop. */
  function flyLesson1(seconds = 200) {
    return attempt(1, seconds, (t: number, data: FlightData, controls: Controls) => {
      if (t < 14) {
        controls.master = true;
        controls.throttle = 0.08;
        controls.starter = data.engine.state !== 'RUNNING';
        return;
      }
      controls.starter = false;
      controls.master = true;
      if (t < 30) {
        // Warm up: hold it at idle.
        controls.throttle = 0.12;
        controls.parkingBrake = true;
        return;
      }
      controls.parkingBrake = false;
      // Creep forward at a walk, holding the speed with throttle and brake.
      const target = 2;
      controls.throttle = Math.max(0, Math.min(0.45, (target - data.groundSpeedMs) * 0.7 + 0.14));
      controls.brakeLeft = data.groundSpeedMs > target + 1 ? 0.5 : 0;
      controls.brakeRight = controls.brakeLeft;
      if (t > 60) {
        // Stopped and held.
        controls.throttle = 0;
        controls.brakeLeft = 1;
        controls.brakeRight = 1;
      }
    });
  }

  it('passes when the aeroplane is really started and driven', () => {
    const { runner, events } = flyLesson1();
    expect(runner.status, `mistakes: ${mistakes(events).join(' | ')}`).toBe('PASSED');
    expect(runner.result!.objectivesCompleted).toBe(runner.result!.objectivesTotal);
    // The checklist filled in one line at a time, in order.
    expect(objectiveIds(events)).toEqual([
      'master',
      'engine',
      'warm',
      'creep',
      'stop',
    ]);
  });

  it('fails when the engine quits after it has caught', () => {
    const { runner, events } = attempt(1, 90, (t: number, data: FlightData, controls: Controls) => {
      controls.master = t < 20;
      controls.throttle = 0.1;
      controls.starter = t < 14 && data.engine.state !== 'RUNNING';
    });
    expect(runner.status).toBe('FAILED');
    expect(mistakes(events).join(' ')).toMatch(/fuel|electrical|master/i);
  });

  it('says nothing to a student who is doing nothing', () => {
    // No inputs at all: the aeroplane sits there, so the only thing worth saying
    // is the hint that eventually comes because they are stuck.
    const { runner, events } = attempt(1, 45, () => {});
    expect(runner.status).toBe('RUNNING');
    expect(events.filter((e) => e.kind === 'objective')).toHaveLength(0);
    expect(events.filter((e) => e.kind === 'hint').length).toBeGreaterThan(0);
  });

  it('can be played again from the beginning', () => {
    const { runner, aircraft } = flyLesson1();
    expect(runner.status).toBe('PASSED');

    // A replay is a fresh attempt, not a continuation: the aeroplane goes back to
    // the ramp cold and dark and the checklist empties. A replay that left the
    // engine running would let the next attempt start halfway through the lesson.
    const controls = createControls();
    runner.begin(aircraft, controls);
    const data = aircraft.getFlightData(controls);
    expect(data.engine.state).toBe('OFF');
    expect(controls.master).toBe(false);
    expect(data.onGround).toBe(true);
    expect(data.groundSpeedMs).toBeLessThan(0.5);
    expect(runner.progress().filter((p) => p.complete)).toHaveLength(0);
    expect(runner.status).toBe('RUNNING');
  });
});

describe('the takeoff lesson', () => {
  it('passes when the aeroplane is actually taken off', () => {
    const aircraft = makeAircraft();
    const runner = new LessonRunner(3);
    const neutral = createControls();
    runner.begin(aircraft, neutral);
    const events: TrainingEvent[] = [];
    flyTakeoff(aircraft, {
      climbSeconds: 25,
      onStep: (data) => events.push(...runner.update(aircraft, data, neutral, PHYS_DT)),
    });

    expect(runner.status, `mistakes: ${mistakes(events).join(' | ')}`).toBe('PASSED');
    const ids = objectiveIds(events);
    // Rotation speed before lift-off, and the gear away once there is a positive
    // rate - in that order, because that is the order the manoeuvre happens in.
    // Holding the climb altitude is the slowest of the four: the gear is already
    // stowed by the time the aeroplane has climbed to it.
    expect(ids.indexOf('rotateSpeed')).toBeLessThan(ids.indexOf('liftoff'));
    expect(ids.indexOf('liftoff')).toBeLessThan(ids.indexOf('cleanUp'));
    expect(ids.indexOf('climb')).toBeGreaterThan(ids.indexOf('liftoff'));
    // The aeroplane did it, not the checklist: it is airborne and climbing.
    const data = aircraft.getFlightData(neutral);
    expect(data.onGround).toBe(false);
    expect(data.verticalSpeedMs).toBeGreaterThan(1);
  });

  it('fails a flight lesson flown into the ground', () => {
    const { runner, events } = attempt(4, 120, (_t: number, _data: FlightData, controls: Controls) => {
      controls.throttle = 0;
      controls.elevator = -1;
    });
    expect(runner.status).toBe('FAILED');
    expect(mistakes(events).join(' ')).toMatch(/ground|terrain/i);
  });

  it('fails the taxi lesson when the aeroplane is driven onto the grass', () => {
    const { runner, events } = attempt(2, 90, (t: number, data: FlightData, controls: Controls) => {
      controls.master = true;
      controls.parkingBrake = t < 14;
      controls.starter = t < 14 && data.engine.state !== 'RUNNING';
      // Taxiing, not launching. The ramp ends 110 m east of the stand, and a
      // sixth of lever gets the aeroplane across it at fourteen knots - quick
      // enough to run off the pavement, slow enough that the lesson still calls
      // it a taxi. A quarter of lever reaches the grass at eighteen knots but
      // spends the last eight seconds of the apron above the fifteen-knot nudge,
      // which fails the lesson for speeding rather than for the grass; past a
      // third it is properly a takeoff and trips the twenty-knot rule.
      controls.throttle = t < 14 ? 0.1 : 0.15;
    });
    expect(runner.status).toBe('FAILED');
    expect(mistakes(events).join(' ')).toMatch(/grass|pavement|taxiway/i);
  });
});

describe('the landing lesson', () => {
  /** Land with the autopilot in the test helpers, graded by the lesson. */
  function graded(options: ApproachOptions = {}) {
    const aircraft = makeAircraft();
    const runner = new LessonRunner(6);
    const neutral = createControls();
    runner.begin(aircraft, neutral);
    const events: TrainingEvent[] = [];
    flyApproachAndLand(aircraft, {
      ...options,
      onStep: (data) => events.push(...runner.update(aircraft, data, neutral, PHYS_DT)),
    });
    return { runner, events };
  }

  it('passes a landing the evaluator agrees with', () => {
    const { runner, events } = graded({ flareStartM: 15 });
    expect(runner.status, `mistakes: ${mistakes(events).join(' | ')}`).toBe('PASSED');
    expect(runner.report).not.toBeNull();
    expect(['EXCELLENT', 'GOOD']).toContain(runner.report!.tier);
  });

  it('fails a landing that ticks every box and arrives badly', () => {
    // A five degree approach with a short flare still touches down on the runway
    // and still stops on it, so every box on the checklist is ticked. The grade is
    // not: it arrives at five and a half hundred feet a minute, which is a hard
    // landing whatever the checklist says.
    const { runner, events } = graded({ flareStartM: 5, glideAngleDeg: 5 });
    expect(runner.status).toBe('FAILED');
    expect(runner.result!.objectivesCompleted).toBe(runner.result!.objectivesTotal);
    expect(mistakes(events).join(' ')).toMatch(/graded|landing/i);
  });
});