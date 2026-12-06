/**
 * Scene orchestrator: renderer, lighting, world geometry and the draw call.
 *
 * This is the only module that knows Three.js exists on the player's machine.
 * Everything it draws is driven by the simulation - the terrain mesh is built
 * from the same height field the wheels touch, the airport from the same layout
 * data the ground model grades, and the aircraft from its live state - so there
 * is no second copy of the world to drift out of agreement.
 *
 * Lighting is deliberately simple: one shadow-casting sun, one hemisphere fill
 * and a sky dome. A high-wing trainer at 1500 ft does not need more, and the
 * budget it saves goes into a shadow map small enough to stay sharp and a frame
 * time that does not wander.
 */

import * as THREE from 'three';
import { AIRPORT } from '../sim/airport';
import { AircraftMesh, type AircraftVisual } from './aircraftMesh';
import { buildAirport, type AirportBuild } from './airportMesh';
import { buildTerrain, type TerrainBuild } from './terrainMesh';
import { CameraRig, type CameraFrame, type CameraMode } from './cameraRig';
import { CloudField, SkyDome } from './sky';

export type Quality = 'low' | 'medium' | 'high';

interface QualityProfile {
  /** Cap on the device pixel ratio. */
  pixelRatio: number;
  /** Shadow map edge length in texels, 0 disables shadows. */
  shadowMap: number;
  clouds: number;
  antialias: boolean;
}

const QUALITY: Record<Quality, QualityProfile> = {
  low: { pixelRatio: 1, shadowMap: 0, clouds: 48, antialias: false },
  medium: { pixelRatio: 1.5, shadowMap: 1024, clouds: 110, antialias: true },
  high: { pixelRatio: 2, shadowMap: 2048, clouds: 190, antialias: true },
};

/** Terrain grids. Built once: 40 thousand triangles is not worth rebuilding. */
const TERRAIN = { extentM: 30000, coarseCellM: 250, fineSpanM: 5000, fineSubdivisions: 4 };

/** Morning sun: high enough to light the cockpit, low enough to cast long shadows. */
const SUN_AZIMUTH_RAD = (100 * Math.PI) / 180;
const SUN_ELEVATION_RAD = (32 * Math.PI) / 180;
export const SUN_DIRECTION = new THREE.Vector3(
  Math.sin(SUN_AZIMUTH_RAD) * Math.cos(SUN_ELEVATION_RAD),
  Math.sin(SUN_ELEVATION_RAD),
  -Math.cos(SUN_AZIMUTH_RAD) * Math.cos(SUN_ELEVATION_RAD),
).normalize();

const HORIZON_COLOR = new THREE.Color(0xbcd6ea);
const ZENITH_COLOR = new THREE.Color(0x2f6fb5);

/** Half-width of the shadow box that follows the aircraft, metres. */
const SHADOW_REACH_M = 170;

export interface SceneFrame {
  position: { x: number; y: number; z: number };
  /** Attitude quaternion in Three.js form. */
  attitude: THREE.Quaternion;
  velocity: { x: number; y: number; z: number };
  onGround: boolean;
  groundSpeedMs: number;
  roughness: number;
  cranking: boolean;
}

export class FlightScene {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly rig: CameraRig;
  readonly aircraft = new AircraftMesh();

  private readonly canvas: HTMLCanvasElement;
  private quality: Quality = 'high';
  private readonly sun: THREE.DirectionalLight;
  private readonly hemi: THREE.HemisphereLight;
  private readonly sky: SkyDome;
  private clouds: CloudField;
  private terrain: TerrainBuild;
  private airport: AirportBuild;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement, quality: Quality = 'high') {
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: QUALITY[quality].antialias,
      powerPreference: 'high-performance',
      // The scene is opaque and fully covered by the sky dome; skipping the
      // composite saves a fill per frame.
      alpha: false,
      stencil: false,
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    this.camera = new THREE.PerspectiveCamera(58, 1, 0.25, 40000);
    this.rig = new CameraRig(this.camera);

    this.scene.fog = new THREE.Fog(HORIZON_COLOR.getHex(), 1200, 22000);

    // --- lighting -------------------------------------------------------------
    this.hemi = new THREE.HemisphereLight(0xcfe2f5, 0x5c6a48, 0.75);
    this.scene.add(this.hemi);

    this.sun = new THREE.DirectionalLight(0xfff2df, 2.3);
    this.sun.castShadow = true;
    // The shadow box is a fixed size that follows the aeroplane, so it is set
    // once here. Snapping the centre to whole texels in update() then keeps the
    // penumbra from creeping while the aircraft moves, which is the only part
    // that needs per-frame attention.
    const shadow = this.sun.shadow.camera;
    shadow.left = -SHADOW_REACH_M;
    shadow.right = SHADOW_REACH_M;
    shadow.top = SHADOW_REACH_M;
    shadow.bottom = -SHADOW_REACH_M;
    shadow.near = 40;
    shadow.far = 1400;
    shadow.updateProjectionMatrix();
    this.sun.shadow.bias = -0.0008;
    this.sun.shadow.normalBias = 0.6;
    this.scene.add(this.sun);
    this.scene.add(this.sun.target);

    // --- world ----------------------------------------------------------------
    this.sky = new SkyDome(this.scene, {
      sunDirection: SUN_DIRECTION,
      horizonColor: HORIZON_COLOR,
      zenithColor: ZENITH_COLOR,
    });

    this.terrain = buildTerrain({
      extentM: TERRAIN.extentM,
      coarseCellM: TERRAIN.coarseCellM,
      fineSpanM: TERRAIN.fineSpanM,
      fineSubdivisions: TERRAIN.fineSubdivisions,
      centre: { x: AIRPORT.runway.threshold.x, z: AIRPORT.runway.threshold.z - AIRPORT.runway.lengthM / 2 },
    });
    this.scene.add(this.terrain.mesh);

    this.airport = buildAirport(true);
    this.scene.add(this.airport.group);

    this.clouds = new CloudField(this.scene, QUALITY[quality].clouds);

    this.scene.add(this.aircraft.root);

    this.setQuality(quality);
    this.resize();
  }

  /** Apply a quality profile: pixel ratio, shadows and cloud count. */
  setQuality(quality: Quality): void {
    this.quality = quality;
    const profile = QUALITY[quality];
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, profile.pixelRatio));
    this.setShadows(this.shadowsEnabled);
    if (profile.shadowMap > 0 && this.sun.shadow.mapSize.x !== profile.shadowMap) {
      this.sun.shadow.mapSize.set(profile.shadowMap, profile.shadowMap);
      // A resized shadow map has to be rebuilt from scratch.
      this.sun.shadow.map?.dispose();
      this.sun.shadow.map = null;
    }
    this.clouds.setVisible(profile.clouds > 0);
    this.resize();
  }

  private shadowsEnabled = true;

  /**
   * Sun shadows on or off, independently of the quality profile.
   *
   * Shadows are the single most expensive thing in the scene, so they get their
   * own switch rather than being folded into a quality level: a machine that can
   * afford the geometry may still want the frames back.
   */
  setShadows(enabled: boolean): void {
    this.shadowsEnabled = enabled;
    const on = enabled && QUALITY[this.quality].shadowMap > 0;
    this.renderer.shadowMap.enabled = on;
    this.sun.castShadow = on;
  }

  get currentQuality(): Quality {
    return this.quality;
  }

  setCameraMode(mode: CameraMode): void {
    this.rig.setMode(mode);
  }

  cycleCamera(): CameraMode {
    return this.rig.cycle();
  }

  orbit(dx: number, dy: number): void {
    this.rig.orbit(dx, dy);
  }

  zoom(delta: number): void {
    this.rig.zoom(delta);
  }

  /** Keep the drawing buffer matched to the CSS size of the canvas. */
  resize(): void {
    const width = this.canvas.clientWidth || window.innerWidth;
    const height = this.canvas.clientHeight || window.innerHeight;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / Math.max(1, height);
    this.camera.updateProjectionMatrix();
  }

  /**
   * Advance everything that is not the aeroplane itself: sky, clouds, sun and
   * the shadow box. The shadow frustum follows the aircraft and is snapped to a
   * whole number of texels, otherwise the shadow edge creeps as it moves.
   */
  update(dt: number, frame: SceneFrame, visual: AircraftVisual): void {
    if (this.disposed) return;
    this.aircraft.update(dt, visual);

    const aircraftPosition = new THREE.Vector3(frame.position.x, frame.position.y, frame.position.z);

    // Sun and shadow box follow the aeroplane. Snapping the centre to the shadow
    // texel grid stops the penumbra from shimmering while the aircraft flies.
    this.sun.position.copy(aircraftPosition).addScaledVector(SUN_DIRECTION, 700);
    this.sun.target.position.copy(aircraftPosition);
    if (this.sun.castShadow) {
      const texel = (SHADOW_REACH_M * 2) / this.sun.shadow.mapSize.x;
      this.sun.position.x += Math.round(aircraftPosition.x / texel) * texel - aircraftPosition.x;
      this.sun.target.position.x += Math.round(aircraftPosition.x / texel) * texel - aircraftPosition.x;
      this.sun.position.z += Math.round(aircraftPosition.z / texel) * texel - aircraftPosition.z;
      this.sun.target.position.z += Math.round(aircraftPosition.z / texel) * texel - aircraftPosition.z;
    }

    const cameraFrame: CameraFrame = {
      position: frame.position,
      attitude: frame.attitude,
      velocity: frame.velocity,
      onGround: frame.onGround,
      groundSpeedMs: frame.groundSpeedMs,
      roughness: frame.roughness,
      cranking: frame.cranking,
    };
    this.rig.update(dt, cameraFrame);
    this.sky.update(this.camera, SUN_DIRECTION);
    this.clouds.update(this.camera);
  }

  render(): void {
    if (this.disposed) return;
    this.renderer.render(this.scene, this.camera);
  }

  /** Triangle count of the whole world, for the settings readout. */
  get triangleCount(): number {
    return this.terrain.triangles;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.aircraft.dispose();
    this.airport.dispose();
    this.clouds.dispose();
    this.sky.dispose();
    this.terrain.geometry.dispose();
    this.terrain.material.dispose();
    this.sun.shadow.map?.dispose();
    this.renderer.dispose();
  }
}
