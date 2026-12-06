import { describe, expect, it } from 'vitest';
import { QualityGovernor } from '../../src/game/adaptiveQuality';

/**
 * The governor stands in for the player's frame rate on a slow machine: it must
 * step quality down when the machine is genuinely slow, never over a single
 * hitch, and must respect the player's chosen quality as a ceiling in both
 * directions. Frame times are fed in directly - no rendering involved.
 */

/** Feed `count` frames of `frameMs` milliseconds, collecting every change. */
function feed(governor: QualityGovernor, frameMs: number, count: number): (string | null)[] {
  const changes: (string | null)[] = [];
  for (let i = 0; i < count; i += 1) changes.push(governor.update(frameMs));
  return changes;
}

describe('quality governor', () => {
  it('starts at the chosen quality and says nothing about a healthy frame rate', () => {
    const governor = new QualityGovernor('high');
    expect(governor.quality).toBe('high');
    expect(feed(governor, 16.7, 600).some(Boolean)).toBe(false);
  });

  it('steps down after sustained slowness, not after a single hitch', () => {
    const governor = new QualityGovernor('high');
    // One 300 ms hitch (a shader rebuild, a garbage collection) is nothing.
    expect(governor.update(300)).toBeNull();
    // Four and a half seconds below ~42 fps is real: one step down, no more.
    const changes = feed(governor, 30, 150);
    expect(changes.filter(Boolean)).toEqual(['medium']);
    expect(governor.quality).toBe('medium');
    // Keeping it up steps again, once the streak has run its course.
    expect(feed(governor, 30, 150).filter(Boolean)).toEqual(['low']);
    expect(governor.quality).toBe('low');
  });

  it('never steps below the lowest tier', () => {
    const governor = new QualityGovernor('high');
    feed(governor, 30, 240);
    feed(governor, 30, 240);
    expect(feed(governor, 30, 600).filter(Boolean)).toEqual([]);
    expect(governor.quality).toBe('low');
  });

  it('recovers toward the ceiling after sustained headroom, and no further', () => {
    const governor = new QualityGovernor('high');
    feed(governor, 30, 150); // one step down to medium
    expect(governor.quality).toBe('medium');
    // ~14 ms frames (~70 fps): recovered after the longer streak.
    const changes = feed(governor, 14, 1000);
    expect(changes.filter(Boolean)).toEqual(['high']);
    expect(governor.quality).toBe('high');
    // Ceiling respected: more good frames change nothing.
    expect(feed(governor, 14, 1000).filter(Boolean)).toEqual([]);
  });

  it('never rises above a lower ceiling the player chose', () => {
    const governor = new QualityGovernor('medium');
    expect(governor.quality).toBe('medium');
    feed(governor, 30, 240);
    expect(governor.quality).toBe('low');
    expect(feed(governor, 14, 1000).filter(Boolean)).toEqual(['medium']);
    expect(feed(governor, 14, 1000).filter(Boolean)).toEqual([]);
  });

  it('a new quality choice resets the streaks', () => {
    const governor = new QualityGovernor('high');
    feed(governor, 30, 200); // most of the way through a slow streak
    governor.setCeiling('medium');
    expect(governor.quality).toBe('medium');
    // The old streak is gone: a fresh second of slowness is not yet a step.
    expect(feed(governor, 30, 50).filter(Boolean)).toEqual([]);
  });

  it('ignores frame times that are not real numbers', () => {
    const governor = new QualityGovernor('high');
    expect(governor.update(Number.NaN)).toBeNull();
    expect(governor.update(0)).toBeNull();
    expect(governor.update(-5)).toBeNull();
    expect(governor.quality).toBe('high');
  });
});