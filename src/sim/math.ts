/**
 * Minimal 3D math used by the flight-dynamics core.
 *
 * The simulation is deliberately free of any Three.js import so that it can be
 * exercised head-lessly by the test suite and kept independent from rendering.
 *
 * Coordinate conventions used throughout the simulator:
 *
 *   WORLD frame (same as the renderer):  X = East, Y = Up, Z = South.
 *     -> North is -Z, level flight over the airfield has +Y up.
 *
 *   MODEL frame (how meshes are authored): nose = -Z, up = +Y, right = +X.
 *     The attitude quaternion maps MODEL -> WORLD.
 *
 *   AERO frame (aeronautical body axes used for every coefficient):
 *     x = forward, y = right wing, z = down.  Right-handed.
 *     Positive roll  = right wing down, positive pitch = nose up,
 *     positive yaw   = nose right.
 */

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Quat {
  x: number;
  y: number;
  z: number;
  w: number;
}

export const vec3 = (x = 0, y = 0, z = 0): Vec3 => ({ x, y, z });

export const cloneVec = (a: Vec3): Vec3 => ({ x: a.x, y: a.y, z: a.z });

export const add = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });

export const sub = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });

export const scale = (a: Vec3, s: number): Vec3 => ({ x: a.x * s, y: a.y * s, z: a.z * s });

export const addScaled = (a: Vec3, b: Vec3, s: number): Vec3 => ({
  x: a.x + b.x * s,
  y: a.y + b.y * s,
  z: a.z + b.z * s,
});

export const dot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z;

export const lengthSq = (a: Vec3): number => a.x * a.x + a.y * a.y + a.z * a.z;

export const length = (a: Vec3): number => Math.sqrt(lengthSq(a));

export const distance = (a: Vec3, b: Vec3): number => length(sub(a, b));

export const cross = (a: Vec3, b: Vec3): Vec3 => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});

export const normalize = (a: Vec3): Vec3 => {
  const l = length(a);
  return l < 1e-12 ? vec3() : scale(a, 1 / l);
};

export const isFiniteVec = (a: Vec3): boolean =>
  Number.isFinite(a.x) && Number.isFinite(a.y) && Number.isFinite(a.z);

/** Rotate a vector expressed in AERO body axes into MODEL space. */
export const aeroToModel = (a: Vec3): Vec3 => ({ x: a.y, y: -a.z, z: -a.x });

/** Rotate a vector expressed in MODEL space into AERO body axes. */
export const modelToAero = (m: Vec3): Vec3 => ({ x: -m.z, y: m.x, z: -m.y });

// ---------------------------------------------------------------------------
// Quaternion helpers (unit quaternion, w last component in the struct order).
// ---------------------------------------------------------------------------

export const quatIdentity = (): Quat => ({ x: 0, y: 0, z: 0, w: 1 });

export const quatClone = (q: Quat): Quat => ({ x: q.x, y: q.y, z: q.z, w: q.w });

export const quatNormalize = (q: Quat): Quat => {
  const l = Math.sqrt(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w);
  if (l < 1e-12) return quatIdentity();
  return { x: q.x / l, y: q.y / l, z: q.z / l, w: q.w / l };
};

export const quatMul = (a: Quat, b: Quat): Quat => ({
  x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
  y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
  z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
  w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
});

/** v' = q * v * q^-1 for a pure vector quaternion. */
export const quatRotate = (q: Quat, v: Vec3): Vec3 => {
  // Optimised rotation: v + 2*w*(q_vec x v) + 2*(q_vec x (q_vec x v))
  const qx = q.x;
  const qy = q.y;
  const qz = q.z;
  const qw = q.w;
  const tx = 2 * (qy * v.z - qz * v.y);
  const ty = 2 * (qz * v.x - qx * v.z);
  const tz = 2 * (qx * v.y - qy * v.x);
  return {
    x: v.x + qw * tx + (qy * tz - qz * ty),
    y: v.y + qw * ty + (qz * tx - qx * tz),
    z: v.z + qw * tz + (qx * ty - qy * tx),
  };
};

/** Integrate q' = 0.5 * q * omega for one step using a first-order update. */
export const quatIntegrate = (q: Quat, omega: Quat, dt: number): Quat => {
  // Straight 0.5 * q (*) omega product, computed explicitly for clarity.
  const dq = {
    x: 0.5 * (q.w * omega.x + q.x * omega.w + q.y * omega.z - q.z * omega.y),
    y: 0.5 * (q.w * omega.y - q.x * omega.z + q.y * omega.w + q.z * omega.x),
    z: 0.5 * (q.w * omega.z + q.x * omega.y - q.y * omega.x + q.z * omega.w),
    w: 0.5 * (-q.x * omega.x - q.y * omega.y - q.z * omega.z + q.w * omega.w),
  };
  return quatNormalize({
    x: q.x + dq.x * dt,
    y: q.y + dq.y * dt,
    z: q.z + dq.z * dt,
    w: q.w + dq.w * dt,
  });
};

/**
 * Quaternion for a compass attitude.
 *
 *   yawRad   - compass heading, positive clockwise from north (east = +90).
 *   pitchRad - nose up positive.
 *   rollRad  - right wing down positive.
 *
 * Applied as yaw about world +Y (negated, because a positive rotation about
 * +Y swings the nose to the left), then pitch about the model +X axis, then
 * roll about the model nose axis (-Z).
 */
export const quatFromEuler = (yawRad: number, pitchRad: number, rollRad: number): Quat => {
  const cy = Math.cos(yawRad / 2);
  const sy = Math.sin(yawRad / 2);
  const cp = Math.cos(pitchRad / 2);
  const sp = Math.sin(pitchRad / 2);
  const cr = Math.cos(rollRad / 2);
  const sr = Math.sin(rollRad / 2);
  // Rotation about +Y by -yaw swings -Z (the nose) toward +X (east) for +yaw.
  const qYaw: Quat = { x: 0, y: -sy, z: 0, w: cy };
  const qPitch: Quat = { x: sp, y: 0, z: 0, w: cp };
  const qRoll: Quat = { x: 0, y: 0, z: -sr, w: cr };
  return quatNormalize(quatMul(quatMul(qYaw, qPitch), qRoll));
};

/** Quaternion that points the MODEL -Z axis along `forward` with `upHint` for roll. */
export const quatLookAlong = (forward: Vec3, upHint: Vec3): Quat => {
  const f = normalize(forward);
  let r = normalize(cross(upHint, f));
  if (lengthSq(r) < 1e-9) r = normalize(cross(vec3(0, 1, 0), f));
  const u = normalize(cross(f, r));
  // Columns of the rotation matrix are MODEL basis vectors in WORLD space:
  //   right = +X_model, up = +Y_model, back = +Z_model = -forward
  const m00 = r.x;
  const m01 = u.x;
  const m02 = -f.x;
  const m10 = r.y;
  const m11 = u.y;
  const m12 = -f.y;
  const m20 = r.z;
  const m21 = u.z;
  const m22 = -f.z;
  const trace = m00 + m11 + m22;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    return quatNormalize({ x: (m21 - m12) / s, y: (m02 - m20) / s, z: (m10 - m01) / s, w: s / 4 });
  }
  if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    return quatNormalize({ x: s / 4, y: (m01 + m10) / s, z: (m02 + m20) / s, w: (m21 - m12) / s });
  }
  if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    return quatNormalize({ x: (m01 + m10) / s, y: s / 4, z: (m12 + m21) / s, w: (m02 - m20) / s });
  }
  const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
  return quatNormalize({ x: (m02 + m20) / s, y: (m12 + m21) / s, z: s / 4, w: (m10 - m01) / s });
};

/** Inverse rotation: world vector -> MODEL vector. */
export const quatInverseRotate = (q: Quat, v: Vec3): Vec3 =>
  quatRotate({ x: -q.x, y: -q.y, z: -q.z, w: q.w }, v);

// ---------------------------------------------------------------------------
// 3x3 matrix helpers (used for the asymmetric inertia tensor).
// ---------------------------------------------------------------------------

export type Mat3 = [number, number, number, number, number, number, number, number, number];

export const mat3Identity = (): Mat3 => [1, 0, 0, 0, 1, 0, 0, 0, 1];

export const mat3MulVec = (m: Mat3, v: Vec3): Vec3 => ({
  x: m[0] * v.x + m[1] * v.y + m[2] * v.z,
  y: m[3] * v.x + m[4] * v.y + m[5] * v.z,
  z: m[6] * v.x + m[7] * v.y + m[8] * v.z,
});

/** General 3x3 inverse; falls back to identity for singular input. */
export const mat3Inverse = (m: Mat3): Mat3 => {
  const b01 = m[8] * m[4] - m[5] * m[7];
  const b11 = -m[8] * m[3] + m[5] * m[6];
  const b21 = m[7] * m[3] - m[4] * m[6];
  let det = m[0] * b01 + m[1] * b11 + m[2] * b21;
  if (Math.abs(det) < 1e-12) return mat3Identity();
  det = 1 / det;
  return [
    b01 * det,
    (-m[8] * m[1] + m[2] * m[7]) * det,
    (m[5] * m[1] - m[2] * m[4]) * det,
    b11 * det,
    (m[8] * m[0] - m[2] * m[6]) * det,
    (-m[5] * m[0] + m[2] * m[3]) * det,
    b21 * det,
    (-m[7] * m[0] + m[1] * m[6]) * det,
    (m[4] * m[0] - m[1] * m[3]) * det,
  ];
};

export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/** Frame-rate independent exponential smoothing. */
export const damp = (current: number, target: number, rate: number, dt: number): number =>
  lerp(current, target, 1 - Math.exp(-rate * dt));

/** Smoothstep between two edges. */
export const smoothstep = (edge0: number, edge1: number, x: number): number => {
  const t = clamp((x - edge0) / (edge1 - edge0 || 1e-9), 0, 1);
  return t * t * (3 - 2 * t);
};

export const DEG2RAD = Math.PI / 180;
export const RAD2DEG = 180 / Math.PI;