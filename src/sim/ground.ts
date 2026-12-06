/**
 * Landing gear and ground contact model.
 *
 * Each wheel is a spring/damper strut along the local surface normal. The solver
 * returns one reaction force per wheel; the flight model applies them at the
 * contact patch, so nose gear load, rotation about the mains and tipping all
 * follow from r x F without any special cases.
 *
 * Friction is a clamped Coulomb model:
 *   - lateral: resists sideslip up to mu_lat * N (grass and rough ground cut mu),
 *   - longitudinal: rolling resistance always, plus brake force on the mains,
 *   - a "static hold" branch stops the wheels dead when braked below walking
 *     speed, which is what keeps a parked aircraft from creeping.
 */

import { add, clamp, cross, dot, normalize, scale, sub, vec3, type Vec3 } from './math';
import { sampleSurface, terrainNormal, type SurfaceType } from './terrain';
import type { AircraftSpec } from './spec';

export interface WheelGeometry {
  /** Aero body axis offset of the contact patch from the CG, m. */
  x: number;
  y: number;
  z: number;
  label: 'NOSE' | 'LEFT' | 'RIGHT';
  /** True for the steerable nosewheel. */
  steerable: boolean;
  /** Brake pedal fraction applied to this wheel, 0..1. */
  brakePedal: number;
}

export function wheelGeometry(spec: AircraftSpec, gearDown: boolean, brakeLeft: number, brakeRight: number, parkingBrake: boolean): WheelGeometry[] {
  if (!gearDown) return [];
  const parked = parkingBrake ? 1 : 0;
  // Aero body axes are x forward, y RIGHT, z down, so the left main wheel sits at
  // a negative y offset and the right main at a positive one. Getting this the
  // other way round mirrors the differential braking: the left pedal would brake
  // the right wheel and steer the aeroplane away from the pedal that was pressed.
  return [
    { x: spec.noseGear.x, y: spec.noseGear.y, z: spec.noseGear.z, label: 'NOSE', steerable: true, brakePedal: 0 },
    {
      x: spec.mainGear.x,
      y: -spec.mainGear.y,
      z: spec.mainGear.z,
      label: 'LEFT',
      steerable: false,
      brakePedal: clamp(Math.max(brakeLeft, parked), 0, 1),
    },
    {
      x: spec.mainGear.x,
      y: spec.mainGear.y,
      z: spec.mainGear.z,
      label: 'RIGHT',
      steerable: false,
      brakePedal: clamp(Math.max(brakeRight, parked), 0, 1),
    },
  ];
}

export interface WheelPatch {
  label: 'NOSE' | 'LEFT' | 'RIGHT';
  /** World position of the contact patch, m. */
  position: Vec3;
  /** World velocity of the patch (CG velocity + omega x r), m/s. */
  velocity: Vec3;
  /** Vector from the CG to the patch, world space, m. */
  lever: Vec3;
  steerable: boolean;
  brakePedal: number;
}

export interface WheelReaction {
  label: 'NOSE' | 'LEFT' | 'RIGHT';
  /** Reaction force applied at the patch, world space, N. */
  force: Vec3;
  lever: Vec3;
  /** Strut compression, m. */
  compression: number;
  normalN: number;
  surface: SurfaceType;
  /** Patch velocity along the normal, m/s (negative = still descending). */
  normalVelocity: number;
  /** Ground speed at this wheel, m/s. */
  groundSpeed: number;
  /** True when the tyre is sliding laterally beyond grip. */
  sliding: boolean;
  /** Steering angle actually applied, radians (nosewheel only). */
  steerRad: number;
}

export interface GroundSolveOptions {
  spec: AircraftSpec;
  dt: number;
  patches: WheelPatch[];
  /** Nosewheel steering command, radians (positive = steer right). */
  steerRad: number;
  /** Whether the aircraft is moving forward (used to limit steering authority). */
  forwardSpeedMs: number;
  /**
   * The aeroplane's nose direction in world space. A tyre resists sliding across
   * its own plane, and that plane is set by where the aeroplane points, not by
   * where north happens to be: an aeroplane parked facing east and pushed east is
   * rolling straight ahead, not sliding sideways.
   */
  forwardWorld: Vec3;
}

const frictionFor = (surface: SurfaceType, spec: AircraftSpec) => {
  const soft = surface === 'GRASS' || surface === 'ROUGH';
  return {
    lateralMu: spec.ground.lateralMu * (soft ? spec.ground.grassMuScale : 1),
    brakeMu: spec.ground.brakeMu * (soft ? spec.ground.grassMuScale * 1.2 : 1),
    rollingResistance: soft ? spec.ground.grassRollingResistance : spec.ground.rollingResistance,
  };
};

/**
 * Build a surface-aligned basis for a wheel. `travel` is the direction the tyre
 * rolls along and `lateral` the direction it resists sliding across, both rotated
 * by the steering angle. `lateral` points to the aeroplane's right.
 */
function wheelBasis(normal: Vec3, steerRad: number, headingWorld: Vec3): { travel: Vec3; lateral: Vec3 } {
  const n = normalize(normal);
  // The aeroplane's own nose direction, projected onto the surface it is standing on.
  let forward = sub(headingWorld, scale(n, dot(headingWorld, n)));
  if (Math.hypot(forward.x, forward.y, forward.z) < 1e-3) {
    // Pointing straight up or straight down: fall back to something horizontal.
    forward = sub(vec3(0, 0, -1), scale(n, dot(vec3(0, 0, -1), n)));
  }
  if (Math.hypot(forward.x, forward.y, forward.z) < 1e-3) {
    forward = sub(vec3(1, 0, 0), scale(n, dot(vec3(1, 0, 0), n)));
  }
  forward = normalize(forward);
  // Right of travel: travel crossed with up.
  let lateral = normalize(cross(forward, n));
  if (steerRad !== 0) {
    const c = Math.cos(steerRad);
    const s = Math.sin(steerRad);
    const rotatedForward = add(scale(forward, c), scale(lateral, s));
    forward = normalize(rotatedForward);
    lateral = normalize(cross(forward, n));
  }
  return { travel: forward, lateral };
}

/**
 * Solve all wheel reactions for one physics step.
 */
export function solveGround(options: GroundSolveOptions): WheelReaction[] {
  const { spec, dt, patches } = options;
  const reactions: WheelReaction[] = [];
  if (patches.length === 0) return reactions;

  const massPerWheel = spec.massKg / patches.length;
  const invDt = 1 / Math.max(dt, 1e-5);

  for (const patch of patches) {
    const surfaceSample = sampleSurface(patch.position.x, patch.position.z);
    const friction = frictionFor(surfaceSample.surface, spec);
    const normal =
      surfaceSample.surface === 'RUNWAY' || surfaceSample.surface === 'APRON' || surfaceSample.surface === 'WATER'
        ? vec3(0, 1, 0)
        : terrainNormal(patch.position.x, patch.position.z);

    // Vertical penetration below the surface.
    const penetration = Math.max(0, surfaceSample.heightM - patch.position.y);
    const normalVelocity = dot(patch.velocity, normal);

    let normalN = 0;
    if (penetration > 0) {
      const spring = spec.ground.stiffnessNPerM * penetration;
      const damper = -spec.ground.dampingNsPerM * normalVelocity;
      normalN = Math.max(0, spring + damper);
      // Cap the impulse so a rough field cannot catapult the aircraft.
      normalN = Math.min(normalN, spec.massKg * 9.80665 * 14);
    }

    const steer = patch.steerable ? options.steerRad : 0;
    const { travel, lateral } = wheelBasis(normal, steer, options.forwardWorld);

    // Decompose the patch velocity.
    const vNormal = normalVelocity;
    const vLat = dot(patch.velocity, lateral);
    const horizontal = sub(patch.velocity, scale(normal, vNormal));
    const speedTangent = Math.hypot(horizontal.x, horizontal.y, horizontal.z);
    const travelSign = speedTangent > 1e-3 ? Math.sign(dot(horizontal, travel)) : 0;

    let lateralN = 0;
    let travelN = 0;
    let sliding = false;

    if (normalN > 1) {
      // Lateral grip: the force needed to cancel sideslip this step, capped by mu N.
      const lateralRequired = -vLat * massPerWheel * invDt;
      const lateralLimit = friction.lateralMu * normalN;
      lateralN = clamp(lateralRequired, -lateralLimit, lateralLimit);
      sliding = Math.abs(lateralRequired) > lateralLimit;

      // Rolling resistance always opposes travel.
      const rollLimit = friction.rollingResistance * normalN;
      travelN = -travelSign * Math.min(rollLimit, speedTangent * massPerWheel * invDt);

      // Brakes: proportional force capped by grip and by what is needed to stop.
      if (patch.brakePedal > 0.01) {
        const brakeLimit = friction.brakeMu * normalN * patch.brakePedal;
        const toStop = speedTangent * massPerWheel * invDt;
        travelN -= travelSign * Math.min(brakeLimit, toStop);
        // Static hold: below walking speed the brakes lock the wheels.
        if (speedTangent < 0.5) {
          travelN = -travelSign * Math.min(brakeLimit + rollLimit, toStop);
        }
      }
    }

    const force = add(
      add(scale(normal, normalN), scale(lateral, lateralN)),
      scale(travel, travelN),
    );

    reactions.push({
      label: patch.label,
      force,
      lever: patch.lever,
      compression: penetration,
      normalN,
      surface: surfaceSample.surface,
      normalVelocity,
      groundSpeed: speedTangent,
      sliding,
      steerRad: steer,
    });
  }

  return reactions;
}

/** Total normal load and nose fraction, for the instructor and the HUD. */
export function summariseGround(reactions: WheelReaction[]): {
  totalNormalN: number;
  noseLoadFraction: number;
  anyContact: boolean;
  surface: SurfaceType;
  groundSpeedMs: number;
} {
  let total = 0;
  let nose = 0;
  let any = false;
  let surface: SurfaceType = 'GRASS';
  let groundSpeed = 0;
  for (const r of reactions) {
    total += r.normalN;
    if (r.label === 'NOSE') nose += r.normalN;
    if (r.normalN > 20) {
      any = true;
      surface = r.surface;
    }
    groundSpeed = Math.max(groundSpeed, r.groundSpeed);
  }
  return {
    totalNormalN: total,
    noseLoadFraction: total > 1 ? nose / total : 0,
    anyContact: any,
    surface,
    groundSpeedMs: groundSpeed,
  };
}

/**
 * Vertical load factor at touchdown, expressed in g. Used by the landing
 * evaluator to grade the impact.
 */
export function touchdownImpactGs(reactions: WheelReaction[], spec: AircraftSpec): number {
  let peak = 0;
  for (const r of reactions) peak = Math.max(peak, r.normalN);
  return peak / (spec.massKg * 9.80665);
}

export const clampVec = (v: Vec3): Vec3 => ({ x: clamp(v.x, -1e6, 1e6), y: clamp(v.y, -1e6, 1e6), z: clamp(v.z, -1e6, 1e6) });

export { cross as groundCross };