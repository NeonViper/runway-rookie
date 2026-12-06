/**
 * Adaptive quality: an automatic floor-raiser for slow machines.
 *
 * The settings screen lets the player choose a quality level; this class makes
 * that choice honest on hardware that cannot hold it. It watches the frame time
 * through an exponential moving average and, when the frame rate stays bad long
 * enough to be real rather than a loading hitch, steps the quality down one
 * tier. When the frame rate has been comfortably good for a while longer, it
 * steps back up - but never above the level the player chose, because that
 * choice is a ceiling, not a suggestion.
 *
 * The hysteresis is deliberate in both directions: a stutter must not trigger a
 * downgrade, and a downgrade must not be undone by the first smooth second that
 * follows while shaders rebuild. Everything here is pure arithmetic on supplied
 * frame times, which is what makes it testable without rendering anything.
 */

import type { QualityLevel } from './settings';

/** Frame rate below which the machine is considered to be struggling, fps. */
const SLOW_FPS = 42;
/** Frame rate above which a downgraded machine is considered recovered, fps. */
const RECOVER_FPS = 56;
/** Seconds of sustained slowness before a step down. */
const SLOW_BEFORE_STEP_S = 3;
/** Seconds of sustained headroom before a step up. */
const FAST_BEFORE_STEP_S = 12;
/** Time constant of the frame-time average, seconds. */
const EMA_TAU_S = 0.5;

/** Quality tiers from best to worst; shared so callers can name a direction. */
export const QUALITY_TIERS: QualityLevel[] = ['high', 'medium', 'low'];

export class QualityGovernor {
  /** The best quality the governor may ever ask for. */
  private ceiling: QualityLevel;
  /** The quality in force right now. */
  private current: QualityLevel;
  private frameMsEma = 16.7;
  private slowS = 0;
  private fastS = 0;

  constructor(ceiling: QualityLevel) {
    this.ceiling = ceiling;
    this.current = ceiling;
  }

  /** The quality currently in force. */
  get quality(): QualityLevel {
    return this.current;
  }

  /**
   * The player chose a new quality: it becomes the ceiling and the floor at once.
   * The governor starts fresh from there rather than dragging an old streak into
   * the new setting.
   */
  setCeiling(ceiling: QualityLevel): void {
    this.ceiling = ceiling;
    this.current = ceiling;
    this.frameMsEma = 16.7;
    this.slowS = 0;
    this.fastS = 0;
  }

  /**
   * Fold one rendered frame in.
   *
   * @param frameMs Real wall-clock time since the previous frame, milliseconds.
   * @returns The new quality when this frame changed it, otherwise null.
   */
  update(frameMs: number): QualityLevel | null {
    if (!Number.isFinite(frameMs) || frameMs <= 0) return null;
    const dtS = Math.min(frameMs / 1000, 0.25);
    this.frameMsEma += (frameMs - this.frameMsEma) * Math.min(1, dtS / EMA_TAU_S);

    const slowMs = 1000 / SLOW_FPS;
    const fastMs = 1000 / RECOVER_FPS;

    if (this.frameMsEma > slowMs) {
      this.slowS += dtS;
      this.fastS = 0;
      if (this.slowS >= SLOW_BEFORE_STEP_S) {
        this.slowS = 0;
        return this.stepDown();
      }
    } else if (this.frameMsEma < fastMs) {
      this.fastS += dtS;
      this.slowS = 0;
      if (this.fastS >= FAST_BEFORE_STEP_S) {
        this.fastS = 0;
        return this.stepUp();
      }
    } else {
      // In the dead band neither streak counts: the timers relax toward zero, so
      // an oscillating frame rate never accumulates its way to a change.
      this.slowS = Math.max(0, this.slowS - dtS);
      this.fastS = Math.max(0, this.fastS - dtS);
    }
    return null;
  }

  /** One tier toward the worst quality, if there is one left to take. */
  private stepDown(): QualityLevel | null {
    const index = QUALITY_TIERS.indexOf(this.current);
    if (index < 0 || index >= QUALITY_TIERS.length - 1) return null;
    this.current = QUALITY_TIERS[index + 1];
    return this.current;
  }

  /** One tier toward the player's ceiling, if there is headroom. */
  private stepUp(): QualityLevel | null {
    const index = QUALITY_TIERS.indexOf(this.current);
    if (index <= 0 || this.current === this.ceiling) return null;
    this.current = QUALITY_TIERS[index - 1];
    return this.current;
  }
}