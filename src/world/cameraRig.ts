/**
 * Camera rig: cockpit, chase, spotter and free orbit.
 *
 * Two design decisions are worth stating because they shape the code.
 *
 * First, switching views is a hard cut, not a fly-over. Interpolating between
 * the cockpit and a ground camera means the camera travels through the fuselage
 * and across the sky, which is both ugly and disorienting. Every sim does the
 * cut; the smoothing that matters is *within* a view, so the chase camera lags
 * the aeroplane instead of being bolted to it.
 *
 * Second, the cockpit eye sits in the cabin and looks out through a shell that
 * is built from front-facing primitives: from inside, the fuselage, wing and
 * cowl are all back-facing and therefore invisible. That is deliberate - a
 * see-through airframe beats a dark one - but it means nothing of the aeroplane
 * may be drawn from that seat either, or its propeller and wing edges would hang
 * in mid-view with no airframe around them. main.ts hides the model entirely in
 * cockpit mode; the instrument panel and HUD drawn over the view are the
 * cockpit, and every external view still gets the full aeroplane.
 */

import * as THREE from 'three';
import type { Vec3 } from '../sim/math';
import { AIRFIELD_ELEVATION_M } from '../sim/airport';
import { terrainHeight } from '../sim/terrain';
import { clamp } from '../sim/math';

export type CameraMode = 'COCKPIT' | 'CHASE' | 'SPOTTER' | 'ORBIT';

export const CAMERA_MODES: CameraMode[] = ['COCKPIT', 'CHASE', 'SPOTTER', 'ORBIT'];

export const CAMERA_MODE_LABEL: Record<CameraMode, string> = {
  COCKPIT: 'Cockpit',
  CHASE: 'Chase',
  SPOTTER: 'Spotter',
  ORBIT: 'Free orbit',
};

const FOV: Record<CameraMode, number> = {
  COCKPIT: 66,
  CHASE: 58,
  SPOTTER: 42,
  ORBIT: 55,
};

/** Pilot's eye relative to the CG: model axes, x right, y up, z aft. */
const EYE_OFFSET: Vec3 = { x: -0.4, y: 0.66, z: -1.86 };
/** Small nose-down tilt so the cowl and the left wing stay in frame. */
const EYE_PITCH_RAD = -0.07;

export interface CameraFrame {
  position: Vec3;
  /** Attitude as a quaternion, model axes (x right, y up, z aft). */
  attitude: THREE.Quaternion;
  velocity: Vec3;
  onGround: boolean;
  groundSpeedMs: number;
  /** Engine roughness 0..1, for the smallest amount of idle vibration. */
  roughness: number;
  /** True when the engine is turning over, which shakes more than it runs. */
  cranking: boolean;
}

export class CameraRig {
  /** Which view is active. Public because the render loop reads it to decide
   * what gets drawn - the cockpit hides the airframe, every other view shows it. */
  mode: CameraMode = 'CHASE';
  private readonly camera: THREE.PerspectiveCamera;

  // Smoothed state, in world space.
  private readonly smoothedPosition = new THREE.Vector3();
  private readonly smoothedAim = new THREE.Vector3();
  private readonly smoothedUp = new THREE.Vector3(0, 1, 0);
  private seeded = false;

  // Orbit state, driven by pointer input in ORBIT mode.
  private orbitYaw = 0.6;
  private orbitPitch = 0.28;
  private orbitDistance = 22;

  constructor(camera: THREE.PerspectiveCamera) {
    this.camera = camera;
    this.camera.fov = FOV.CHASE;
    this.camera.updateProjectionMatrix();
  }

  get currentMode(): CameraMode {
    return this.mode;
  }

  setMode(mode: CameraMode): void {
    if (mode === this.mode) return;
    this.mode = mode;
    // A new view starts un-smoothed so it seeds itself on the next frame rather
    // than flying in from wherever the previous view left the camera.
    this.seeded = false;
    this.camera.fov = FOV[mode];
    this.camera.updateProjectionMatrix();
  }

  cycle(): CameraMode {
    const index = CAMERA_MODES.indexOf(this.mode);
    this.setMode(CAMERA_MODES[(index + 1) % CAMERA_MODES.length]);
    return this.mode;
  }

  /** Pointer drag: rotate the free orbit camera. */
  orbit(dxPixels: number, dyPixels: number): void {
    if (this.mode !== 'ORBIT') return;
    this.orbitYaw -= dxPixels * 0.006;
    this.orbitPitch = clamp(this.orbitPitch + dyPixels * 0.005, -0.35, 1.35);
  }

  /** Wheel: pull the free orbit camera in and out. */
  zoom(delta: number): void {
    if (this.mode !== 'ORBIT') return;
    this.orbitDistance = clamp(this.orbitDistance * (1 + delta * 0.0012), 6, 400);
  }

  update(dt: number, frame: CameraFrame): void {
    const aircraft = new THREE.Vector3(frame.position.x, frame.position.y, frame.position.z);
    // Exponential smoothing factor for this frame, the same one damp() uses.
    const follow = (rate: number) => 1 - Math.exp(-rate * dt);

    if (this.mode === 'COCKPIT') {
      this.updateCockpit(frame, aircraft);
      return;
    }

    if (this.mode === 'ORBIT') {
      this.updateOrbit(aircraft, follow);
      return;
    }

    if (this.mode === 'SPOTTER') {
      this.updateSpotter(frame, aircraft, follow);
      return;
    }

    this.updateChase(frame, aircraft, follow);
  }

  /**
   * The eye is bolted to the airframe and inherits its attitude exactly. The
   * only motion added is a barely-there vibration while the engine is rough,
   * which is what tells the pilot it is running without making the picture
   * unreadable.
   */
  private updateCockpit(frame: CameraFrame, aircraft: THREE.Vector3): void {
    const eye = new THREE.Vector3(EYE_OFFSET.x, EYE_OFFSET.y, EYE_OFFSET.z).applyQuaternion(frame.attitude).add(aircraft);
    const shake = (frame.cranking ? 0.0035 : 0.0012) * frame.roughness;
    const time = performance.now() * 0.001;
    eye.x += Math.sin(time * 47) * shake;
    eye.y += Math.sin(time * 61) * shake;
    this.camera.position.copy(eye);
    this.camera.quaternion.copy(frame.attitude);
    this.camera.rotateX(EYE_PITCH_RAD);
  }

  /** Spherical offset around the aeroplane, world up, so the horizon stays level. */
  private updateOrbit(aircraft: THREE.Vector3, follow: (rate: number) => number): void {
    const offset = new THREE.Vector3(
      Math.sin(this.orbitYaw) * Math.cos(this.orbitPitch),
      Math.sin(this.orbitPitch),
      Math.cos(this.orbitYaw) * Math.cos(this.orbitPitch),
    ).multiplyScalar(this.orbitDistance);
    const desired = aircraft.clone().add(offset);
    if (!this.seeded) {
      this.smoothedPosition.copy(desired);
      this.smoothedAim.copy(aircraft);
      this.seeded = true;
    } else {
      this.smoothedPosition.lerp(desired, follow(14));
      this.smoothedAim.lerp(aircraft, follow(12));
    }
    this.camera.up.set(0, 1, 0);
    this.camera.position.copy(this.smoothedPosition);
    this.camera.lookAt(this.smoothedAim);
  }

  /**
   * A ground camera that keeps repositioning itself a sensible distance off the
   * aircraft's tail. It never loses the aeroplane and it puts the horizon in
   * the right place, which is what makes it useful for judging a flare - but it
   * stays on the ground, so it reads as an outside eye rather than a camera
   * bolted to the airframe.
   */
  private updateSpotter(frame: CameraFrame, aircraft: THREE.Vector3, follow: (rate: number) => number): void {
    const horizontalSpeed = Math.hypot(frame.velocity.x, frame.velocity.z);
    const heading = horizontalSpeed > 2 ? Math.atan2(frame.velocity.x, -frame.velocity.z) : 0;
    const speedFactor = clamp(frame.groundSpeedMs / 40, 0, 1);
    const distance = 90 + speedFactor * 130;
    const desiredX = aircraft.x - Math.sin(heading) * distance;
    const desiredZ = aircraft.z + Math.cos(heading) * distance;
    const ground = Math.max(terrainHeight(desiredX, desiredZ), AIRFIELD_ELEVATION_M) + 9;

    if (!this.seeded) {
      this.smoothedPosition.set(desiredX, ground, desiredZ);
      this.smoothedAim.copy(aircraft).y += 2;
      this.seeded = true;
    } else {
      this.smoothedPosition.x += (desiredX - this.smoothedPosition.x) * follow(1.6);
      this.smoothedPosition.z += (desiredZ - this.smoothedPosition.z) * follow(1.6);
      // Height follows quickly: the camera should climb with the terrain but
      // not lag behind it into a hillside.
      this.smoothedPosition.y += (ground - this.smoothedPosition.y) * follow(4);
      const aim = aircraft.clone();
      aim.y += 2;
      this.smoothedAim.lerp(aim, follow(6));
    }
    this.camera.up.set(0, 1, 0);
    this.camera.position.copy(this.smoothedPosition);
    this.camera.lookAt(this.smoothedAim);
  }

  /**
   * The camera trails the aircraft along its own attitude but is dragged toward
   * it with a time constant, so hard inputs produce a visible lean and lag
   * rather than a rigid following car. The up vector is blended toward world up:
   * enough roll to feel the bank, not so much that a steep turn spins the
   * horizon.
   */
  private updateChase(frame: CameraFrame, aircraft: THREE.Vector3, follow: (rate: number) => number): void {
    const back = new THREE.Vector3(0, 3.4, 13.5).applyQuaternion(frame.attitude);
    // A little extra pull-back with speed, so fast flight feels faster.
    back.multiplyScalar(1 + clamp(frame.groundSpeedMs / 90, 0, 0.35));
    const desired = aircraft.clone().add(back);

    if (!this.seeded) {
      this.smoothedPosition.copy(desired);
      this.smoothedAim.copy(aircraft);
      this.smoothedUp.set(0, 1, 0);
      this.seeded = true;
    } else {
      this.smoothedPosition.x += (desired.x - this.smoothedPosition.x) * follow(6);
      this.smoothedPosition.y += (desired.y - this.smoothedPosition.y) * follow(5);
      this.smoothedPosition.z += (desired.z - this.smoothedPosition.z) * follow(6);
    }

    // Never let the chase camera go under the ground.
    const floor = Math.max(terrainHeight(this.smoothedPosition.x, this.smoothedPosition.z), AIRFIELD_ELEVATION_M - 60) + 1.8;
    if (this.smoothedPosition.y < floor) this.smoothedPosition.y = floor;

    const ahead = new THREE.Vector3(0, 0.6, -6).applyQuaternion(frame.attitude).add(aircraft);
    this.smoothedAim.lerp(ahead, follow(8));

    const airframeUp = new THREE.Vector3(0, 1, 0).applyQuaternion(frame.attitude);
    const blended = airframeUp.lerp(new THREE.Vector3(0, 1, 0), 0.45).normalize();
    this.smoothedUp.lerp(blended, follow(4));
    this.camera.up.copy(this.smoothedUp);
    this.camera.position.copy(this.smoothedPosition);
    this.camera.lookAt(this.smoothedAim);
  }
}