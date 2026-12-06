import { describe, expect, it } from 'vitest';
import { resolveGearToggle } from '../../src/game/interlocks';

/**
 * The weight-on-wheel interlock is the one control that refuses the pilot, so
 * its whole decision is pinned down here: extension is always allowed,
 * retraction is allowed in the air and refused on the wheels, and a refusal
 * never moves the switch.
 */
describe('gear interlock', () => {
  it('refuses retraction while the aeroplane is on the wheels', () => {
    const outcome = resolveGearToggle(true, true);
    expect(outcome.applied).toBe(false);
    expect(outcome.gearDown).toBe(true);
    expect(outcome.refusedReason).toMatch(/still on the wheels/i);
  });

  it('allows retraction in the air', () => {
    const outcome = resolveGearToggle(true, false);
    expect(outcome.applied).toBe(true);
    expect(outcome.gearDown).toBe(false);
    expect(outcome.refusedReason).toBeNull();
  });

  it('always allows extension, including on the ground', () => {
    const inAir = resolveGearToggle(false, false);
    const onGround = resolveGearToggle(false, true);
    expect(inAir).toMatchObject({ applied: true, gearDown: true, refusedReason: null });
    expect(onGround).toMatchObject({ applied: true, gearDown: true, refusedReason: null });
  });

  it('never reports a refusal together with an applied change', () => {
    for (const gearDown of [true, false]) {
      for (const onGround of [true, false]) {
        const outcome = resolveGearToggle(gearDown, onGround);
        if (!outcome.applied) expect(outcome.refusedReason).toBeTruthy();
        else expect(outcome.refusedReason).toBeNull();
      }
    }
  });
});