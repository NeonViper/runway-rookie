/**
 * Session-level input interlocks.
 *
 * The physics happily retracts the gear while the aeroplane sits on it - that is
 * the honest consequence of the command - but one mis-pressed key should not be
 * able to write the aeroplane off on the ramp, so the session refuses the
 * request before it ever reaches the actuators. The decision lives here, away
 * from the event switch, so it can be tested without a scene or a DOM.
 */

export interface GearToggleOutcome {
  /** True when the switch moved and the command should be applied. */
  applied: boolean;
  /** The gear switch position after the request. */
  gearDown: boolean;
  /** Why the request was refused, when it was. Shown to the player. */
  refusedReason: string | null;
}

/**
 * Resolve a gear-switch press. Extension is always allowed - that is how a belly
 * arrival gets fixed once the aeroplane is back on its feet - but retraction is
 * interlocked while the aeroplane is still on the wheels.
 */
export function resolveGearToggle(gearDown: boolean, onGround: boolean): GearToggleOutcome {
  if (gearDown && onGround) {
    return {
      applied: false,
      gearDown: true,
      refusedReason: 'Gear interlock — the aeroplane is still on the wheels.',
    };
  }
  return { applied: true, gearDown: !gearDown, refusedReason: null };
}