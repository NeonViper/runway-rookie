/**
 * The aeroplane: a high-wing single of the Cessna 172 family, built from
 * primitives at runtime. No model files, no textures to download.
 *
 * LOCAL FRAME. The mesh is built nose-forward along -Z, right wing along +X and
 * up along +Y. That is exactly the world frame at heading 0 (north), so the
 * aircraft object can simply be given the simulated attitude quaternion and the
 * picture agrees with the physics without any extra conversion.
 *
 * The origin is the centre of gravity, because that is where the simulation's
 * position lives. Everything else is placed relative to it using the gear and
 * tail offsets in the aircraft spec, so the wheels touch the ground exactly
 * where the ground model thinks they do: nose wheel 3.0 m ahead and mains
 * 0.55 m astern and 1.19 m outboard, all 1.15 m below the CG.
 *
 * Control surfaces are real geometry on hinge pivots and they follow the pilot
 * input with a first-order lag rather than snapping, which is both what a cable
 * system does and what stops the picture from jittering on a keyboard.
 */

import * as THREE from 'three';
import { CESSNA_172, type AircraftSpec } from '../sim/spec';
import { FLAP_SETTINGS } from '../sim/controls';

/** Seconds for a control surface to travel from stop to stop. */
const SURFACE_TIME_S = 0.22;
/** Propeller diameter, m. */
const PROP_DIAMETER_M = 2.0;

export interface AircraftVisual {
  /** Commanded surface positions, -1..1. */
  elevator: number;
  aileron: number;
  rudder: number;
  /** Flap detent index, 0..3. */
  flapIndex: number;
  /** Gear actuator position, 0 = up, 1 = down. */
  gear: number;
  /** Engine RPM, for propeller speed and the blur disc. */
  rpm: number;
}

/** One fuselage station: half width and the top/bottom of the section, metres. */
interface Station {
  z: number;
  w: number;
  top: number;
  bottom: number;
}

/**
 * A rounded-rectangle section. The exponent softens the corners: 2 is an
 * ellipse, 4 is the boxy-but-blended shape an aircraft fuselage actually has.
 */
function sectionPoints(station: Station, count: number): THREE.Vector2[] {
  const points: THREE.Vector2[] = [];
  const centreY = (station.top + station.bottom) / 2;
  const halfHeight = (station.top - station.bottom) / 2;
  const n = 4;
  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    // Superellipse parametrisation.
    const sx = Math.sign(cos) * Math.pow(Math.abs(cos), 2 / n);
    const sy = Math.sign(sin) * Math.pow(Math.abs(sin), 2 / n);
    points.push(new THREE.Vector2(sx * station.w, centreY + sy * halfHeight));
  }
  return points;
}

/** Loft a series of rings, each ring lying in a plane of constant z. */
function loft(stations: Station[], ringPoints: (station: Station) => THREE.Vector2[], capStart = true, capEnd = true): THREE.BufferGeometry {
  const count = ringPoints(stations[0]).length;
  const positions: number[] = [];
  const indices: number[] = [];

  for (const station of stations) {
    for (const point of ringPoints(station)) positions.push(point.x, point.y, station.z);
  }

  for (let r = 0; r < stations.length - 1; r++) {
    const base = r * count;
    const next = base + count;
    for (let i = 0; i < count; i++) {
      const j = (i + 1) % count;
      // Two triangles per quad, wound so the outside faces outward. The rings run
      // counter-clockwise in section while the stations run nose-to-tail, and that
      // combination wants (i, j, next): the other order winds the tube inside-out,
      // which reads fine from outside but turns the cockpit camera - parked in the
      // cabin - into a stare at the unlit inner skin instead of a view out.
      indices.push(base + i, base + j, next + i);
      indices.push(base + j, next + j, next + i);
    }
  }

  const cap = (ringIndex: number, flip: boolean) => {
    const base = ringIndex * count;
    const centreIndex = positions.length / 3;
    const station = stations[ringIndex];
    // Average the ring to find the cap centre so the fan is not lopsided.
    let cx = 0;
    let cy = 0;
    for (let i = 0; i < count; i++) {
      cx += positions[(base + i) * 3];
      cy += positions[(base + i) * 3 + 1];
    }
    positions.push(cx / count, cy / count, station.z);
    for (let i = 0; i < count; i++) {
      const j = (i + 1) % count;
      if (flip) indices.push(centreIndex, base + j, base + i);
      else indices.push(centreIndex, base + i, base + j);
    }
  };
  if (capStart) cap(0, true);
  if (capEnd) cap(stations.length - 1, false);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

/**
 * A simple wing section: flat-ish underside, curved upper surface. Returned as
 * Vector2 pairs where **x is the chordwise position** (positive aft, from
 * trailing edge to leading edge) and y is the height - the same convention the
 * callers below expect when they place the ring at a spanwise station.
 */
function airfoilPoints(chord: number, thickness: number): THREE.Vector2[] {
  const points: THREE.Vector2[] = [];
  const steps = 10;
  // Upper surface, trailing edge to leading edge.
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    // z runs from +chord/2 (trailing) to -chord/2 (leading).
    const z = chord / 2 - t * chord;
    const bump = Math.sin(Math.PI * Math.pow(1 - t, 0.75)) * thickness;
    points.push(new THREE.Vector2(z, bump));
  }
  // Lower surface, leading edge back to trailing edge.
  for (let i = steps; i >= 0; i--) {
    const t = i / steps;
    const z = chord / 2 - t * chord;
    const bump = -Math.sin(Math.PI * Math.pow(1 - t, 0.75)) * thickness * 0.45;
    points.push(new THREE.Vector2(z, bump));
  }
  return points;
}

/**
 * Build a wing panel by lofting airfoil sections along the span. Each section
 * carries its own spanwise position, chord, thickness, height and leading edge,
 * so taper, dihedral and sweep all come out of the same call. The panel is used
 * for the wing, the flaps, the ailerons, the stabiliser and the elevator, which
 * is why they all share one set of normals and one shading rule.
 */
function wingPanel(sections: { x: number; chord: number; thickness: number; y: number; leadingZ: number }[]): THREE.BufferGeometry {
  const count = airfoilPoints(1, 1).length;
  const positions: number[] = [];
  const indices: number[] = [];

  for (const section of sections) {
    for (const point of airfoilPoints(section.chord, section.thickness)) {
      // point.x is the chordwise offset, so the leading edge lands where the
      // section says it should and the ring hangs off it aft.
      positions.push(section.x, point.y + section.y, point.x + section.leadingZ);
    }
  }

  for (let s = 0; s < sections.length - 1; s++) {
    const base = s * count;
    const next = base + count;
    for (let i = 0; i < count; i++) {
      const j = (i + 1) % count;
      indices.push(base + i, next + i, base + j);
      indices.push(base + j, next + i, next + j);
    }
  }
  // Root and tip caps.
  const capRing = (ringIndex: number, flip: boolean) => {
    const base = ringIndex * count;
    const centreIndex = positions.length / 3;
    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (let i = 0; i < count; i++) {
      cx += positions[(base + i) * 3];
      cy += positions[(base + i) * 3 + 1];
      cz += positions[(base + i) * 3 + 2];
    }
    positions.push(cx / count, cy / count, cz / count);
    for (let i = 0; i < count; i++) {
      const j = (i + 1) % count;
      if (flip) indices.push(centreIndex, base + j, base + i);
      else indices.push(centreIndex, base + i, base + j);
    }
  };
  capRing(0, true);
  capRing(sections.length - 1, false);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

interface PaintPalette {
  body: number;
  accent: number;
  dark: number;
  glass: number;
  metal: number;
  tyre: number;
}

const PAINT: PaintPalette = {
  body: 0xf2f3f5,
  accent: 0x1f5fa8,
  dark: 0x2b2f36,
  glass: 0x9fc4dd,
  metal: 0x9aa1a8,
  tyre: 0x1c1e22,
};

export class AircraftMesh {
  readonly root = new THREE.Group();

  private readonly spec: AircraftSpec;
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];

  private readonly propeller = new THREE.Group();
  private propDisc: THREE.Mesh | null = null;
  private readonly gearNose = new THREE.Group();
  private readonly gearLeft = new THREE.Group();
  private readonly gearRight = new THREE.Group();
  private readonly elevator = new THREE.Group();
  private readonly rudder = new THREE.Group();
  private readonly aileronLeft = new THREE.Group();
  private readonly aileronRight = new THREE.Group();
  private readonly flaps: THREE.Group[] = [];

  // Smoothed surface positions so keyboard input does not snap the picture.
  private surfaces = { elevator: 0, aileron: 0, rudder: 0, flap: 0, gear: 1 };
  private propAngle = 0;

  constructor(spec: AircraftSpec = CESSNA_172) {
    this.spec = spec;
    this.root.name = 'aircraft';
    this.build();
    this.surfaces.gear = 1;
  }

  private material(options: THREE.MeshPhongMaterialParameters): THREE.MeshPhongMaterial {
    const material = new THREE.MeshPhongMaterial(options);
    this.materials.push(material);
    return material;
  }

  private add(geometry: THREE.BufferGeometry, material: THREE.Material, parent: THREE.Object3D, name = ''): THREE.Mesh {
    this.geometries.push(geometry);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    mesh.castShadow = true;
    mesh.receiveShadow = false;
    parent.add(mesh);
    return mesh;
  }

  private build(): void {
    const bodyMaterial = this.material({ color: PAINT.body, shininess: 55, specular: 0x303030 });
    const accentMaterial = this.material({ color: PAINT.accent, shininess: 60, specular: 0x282828 });
    const darkMaterial = this.material({ color: PAINT.dark, shininess: 20 });
    const glassMaterial = this.material({ color: PAINT.glass, shininess: 110, specular: 0x888888, transparent: true, opacity: 0.55 });
    const metalMaterial = this.material({ color: PAINT.metal, shininess: 80, specular: 0x505050 });
    const tyreMaterial = this.material({ color: PAINT.tyre, shininess: 8 });

    // --- fuselage -------------------------------------------------------------
    // Stations are placed so the CG sits where the gear geometry says it does.
    const stations: Station[] = [
      { z: -4.15, w: 0.12, top: 0.06, bottom: -0.16 },
      { z: -3.85, w: 0.34, top: 0.28, bottom: -0.30 },
      { z: -3.35, w: 0.58, top: 0.50, bottom: -0.52 },
      { z: -2.75, w: 0.74, top: 0.66, bottom: -0.66 },
      { z: -1.95, w: 0.86, top: 0.82, bottom: -0.78 },
      { z: -1.15, w: 0.93, top: 0.94, bottom: -0.86 },
      { z: -0.15, w: 0.95, top: 0.98, bottom: -0.88 },
      { z: 0.85, w: 0.86, top: 0.86, bottom: -0.78 },
      { z: 1.85, w: 0.64, top: 0.64, bottom: -0.58 },
      { z: 2.85, w: 0.42, top: 0.42, bottom: -0.38 },
      { z: 3.65, w: 0.24, top: 0.26, bottom: -0.22 },
      { z: 4.35, w: 0.11, top: 0.13, bottom: -0.12 },
    ];
    const fuselage = this.add(loft(stations, (s) => sectionPoints(s, 12)), bodyMaterial, this.root, 'fuselage');
    fuselage.castShadow = true;

    // The cabin glazing: two side windows and a windscreen, as thin boxes that
    // read correctly from every angle without needing a curved-glass mesh.
    const windscreen = this.add(new THREE.BoxGeometry(1.34, 0.86, 0.06), glassMaterial, this.root, 'windscreen');
    windscreen.position.set(0, 0.55, -1.62);
    windscreen.rotation.x = -0.62;
    windscreen.castShadow = false;
    for (const side of [-1, 1]) {
      const window = this.add(new THREE.BoxGeometry(0.06, 0.5, 1.1), glassMaterial, this.root, 'cabin-window');
      window.position.set(side * 0.9, 0.5, -0.75);
      window.castShadow = false;
      const rear = this.add(new THREE.BoxGeometry(0.06, 0.36, 0.6), glassMaterial, this.root, 'rear-window');
      rear.position.set(side * 0.88, 0.52, 0.25);
      rear.castShadow = false;
    }

    // Cheat line along the flanks, the one stripe that makes it read as a Cessna.
    for (const side of [-1, 1]) {
      const stripe = this.add(new THREE.BoxGeometry(0.02, 0.16, 5.4), accentMaterial, this.root, 'stripe');
      stripe.position.set(side * 0.86, -0.02, -0.3);
      stripe.castShadow = false;
    }

    // --- wing -----------------------------------------------------------------
    // High wing carried on the cabin roof, 2 degrees of dihedral.
    const wingY = 1.02;
    const span = this.spec.spanM;
    const half = span / 2;
    const wingSections = [
      { x: -0.95, chord: 1.62, thickness: 0.15, y: wingY, leadingZ: -1.28 },
      { x: -half + 0.35, chord: 1.34, thickness: 0.11, y: wingY + 0.06, leadingZ: -1.16 },
      { x: -half, chord: 1.16, thickness: 0.09, y: wingY + 0.09, leadingZ: -1.06 },
      { x: half, chord: 1.16, thickness: 0.09, y: wingY + 0.09, leadingZ: -1.06 },
      { x: half - 0.35, chord: 1.34, thickness: 0.11, y: wingY + 0.06, leadingZ: -1.16 },
      { x: 0.95, chord: 1.62, thickness: 0.15, y: wingY, leadingZ: -1.28 },
    ];
    // The panel is built as three separate lofts so the flaps and ailerons can
    // be hinged independently: centre section, then outboard panels carrying
    // the moving surfaces at their trailing edges.
    const centreSections = wingSections.slice(1, 5).map((s) => ({ ...s, chord: s.chord }));
    centreSections.sort((a, b) => a.x - b.x);
    this.add(wingPanel(centreSections), bodyMaterial, this.root, 'wing-centre');

    // Ailerons outboard of x = +/- 2.7, flaps inboard of x = +/- 2.6.
    const flapEnd = 2.6;
    const aileronStart = 2.75;
    for (const side of [-1, 1]) {
      const hingeZ = 0.24;
      // Flap: inboard segment.
      const flapPivot = new THREE.Group();
      flapPivot.position.set(side * ((flapEnd + 0.95) / 2), wingY - 0.02, hingeZ);
      this.root.add(flapPivot);
      this.flaps.push(flapPivot);
      const flapPanel = wingPanel(
        [
          { x: -(flapEnd - 0.95) / 2, chord: 0.4, thickness: 0.06, y: 0, leadingZ: -0.2 },
          { x: (flapEnd - 0.95) / 2, chord: 0.4, thickness: 0.06, y: 0, leadingZ: -0.2 },
        ],
      );
      this.add(flapPanel, accentMaterial, flapPivot, 'flap');

      // Aileron: outboard segment, on its own pivot.
      const aileronPivot = side < 0 ? this.aileronLeft : this.aileronRight;
      aileronPivot.position.set(side * ((half + aileronStart) / 2), wingY + 0.08, hingeZ);
      this.root.add(aileronPivot);
      const aileronPanel = wingPanel(
        [
          { x: -(half - aileronStart) / 2, chord: 0.3, thickness: 0.05, y: 0, leadingZ: -0.15 },
          { x: (half - aileronStart) / 2, chord: 0.3, thickness: 0.05, y: 0, leadingZ: -0.15 },
        ],
      );
      this.add(aileronPanel, bodyMaterial, aileronPivot, 'aileron');
    }

    // --- tail -----------------------------------------------------------------
    // The fin is a leaning plate: thin across, tall, and swept back.
    const fin = this.add(new THREE.BoxGeometry(0.16, 1.85, 1.5), bodyMaterial, this.root, 'fin');
    fin.position.set(0, 1.15, 3.65);
    fin.rotation.x = 0.34;

    const stabSpan = 4.4;
    const stab = wingPanel(
      [
        { x: -stabSpan / 2, chord: 0.95, thickness: 0.07, y: 0.34, leadingZ: 3.28 },
        { x: 0, chord: 1.15, thickness: 0.08, y: 0.34, leadingZ: 3.2 },
        { x: stabSpan / 2, chord: 0.95, thickness: 0.07, y: 0.34, leadingZ: 3.28 },
      ],
    );
    this.add(stab, bodyMaterial, this.root, 'stabiliser');

    // Elevator on a hinge just aft of the stabiliser trailing edge.
    this.elevator.position.set(0, 0.34, 4.16);
    this.root.add(this.elevator);
    const elevatorPanel = wingPanel(
      [
        { x: -stabSpan / 2, chord: 0.42, thickness: 0.05, y: 0, leadingZ: -0.21 },
        { x: 0, chord: 0.42, thickness: 0.05, y: 0, leadingZ: -0.21 },
        { x: stabSpan / 2, chord: 0.42, thickness: 0.05, y: 0, leadingZ: -0.21 },
      ],
    );
    this.add(elevatorPanel, accentMaterial, this.elevator, 'elevator');

    // Rudder hinged on the fin's trailing edge.
    this.rudder.position.set(0, 1.55, 4.3);
    this.root.add(this.rudder);
    const rudderPanel = this.add(new THREE.BoxGeometry(0.13, 1.5, 0.42), accentMaterial, this.rudder, 'rudder');
    rudderPanel.position.set(0, 0.35, 0.21);

    // --- landing gear ---------------------------------------------------------
    // Wheel centres sit 0.19 m above the contact patch so the tyres touch down
    // on the -1.15 m below the CG that the ground model uses. Each leg lives in
    // its own group whose origin is the trunnion, because that is the point the
    // leg actually pivots about when it retracts.
    const wheelRadius = 0.19;
    const wheelY = -1.15 + wheelRadius;
    const mainZ = -this.spec.mainGear.x; // aero x is negative aft: +0.55 m astern

    const noseTrunnion: [number, number, number] = [0, -0.52, -this.spec.noseGear.x + 0.35];
    this.gearNose.position.set(...noseTrunnion);
    this.root.add(this.gearNose);
    this.buildStrut(this.gearNose, [0, 0, 0], [0, wheelY - noseTrunnion[1], -0.35], metalMaterial, darkMaterial);
    this.buildWheel(this.gearNose, 0, wheelY - noseTrunnion[1], -0.35, 0.16, tyreMaterial, metalMaterial);

    for (const side of [-1, 1]) {
      const group = side < 0 ? this.gearLeft : this.gearRight;
      const trunnion: [number, number, number] = [side * 0.38, -0.46, mainZ];
      group.position.set(...trunnion);
      this.root.add(group);
      // The mains are the sprung steel legs: they leave the fuselage inboard and
      // high, then angle out and down to the wheel.
      const wheelOffset: [number, number, number] = [side * (this.spec.mainGear.y - 0.38), wheelY - trunnion[1], 0];
      this.buildStrut(group, [0, 0, 0], wheelOffset, metalMaterial, darkMaterial);
      this.buildWheel(group, ...wheelOffset, 0.19, tyreMaterial, metalMaterial);
    }

    // --- propeller -------------------------------------------------------------
    this.propeller.position.set(0, 0.06, -4.2);
    this.root.add(this.propeller);
    const spinner = this.add(new THREE.ConeGeometry(0.2, 0.42, 12), accentMaterial, this.propeller, 'spinner');
    spinner.rotation.x = -Math.PI / 2;
    spinner.position.z = -0.18;
    for (let i = 0; i < 2; i++) {
      const blade = this.add(new THREE.BoxGeometry(0.13, PROP_DIAMETER_M / 2 - 0.1, 0.05), darkMaterial, this.propeller, 'blade');
      blade.position.set(0, (PROP_DIAMETER_M / 4) * (i === 0 ? 1 : -1), 0);
      blade.rotation.z = i === 0 ? 0.06 : -0.06;
    }
    // A translucent disc fades in as the RPM rises, which is far cheaper than
    // trying to render two blurred blades at three thousand revs a minute.
    const discMaterial = this.material({ color: 0x33383f, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide });
    const disc = this.add(new THREE.CircleGeometry(PROP_DIAMETER_M / 2, 24), discMaterial, this.propeller, 'prop-disc');
    disc.position.z = 0.02;
    disc.castShadow = false;
    this.propDisc = disc;

    // --- navigation lights -----------------------------------------------------
    const lightGeometry = new THREE.SphereGeometry(0.09, 8, 6);
    this.geometries.push(lightGeometry);
    const navLights: { position: [number, number, number]; color: number }[] = [
      { position: [-half - 0.05, wingY + 0.12, -1.0], color: 0xff2020 },
      { position: [half + 0.05, wingY + 0.12, -1.0], color: 0x20ff40 },
      { position: [0, 1.35, 4.42], color: 0xffffff },
    ];
    for (const light of navLights) {
      const material = this.material({ color: light.color, emissive: light.color, emissiveIntensity: 0.6, shininess: 0 });
      const mesh = new THREE.Mesh(lightGeometry, material);
      mesh.position.set(...light.position);
      mesh.name = 'nav-light';
      this.root.add(mesh);
    }
  }

  /** A tubular leg between two points, used for the gear struts. */
  private buildStrut(parent: THREE.Object3D, from: [number, number, number], to: [number, number, number], material: THREE.Material, sleeveMaterial: THREE.Material): void {
    const start = new THREE.Vector3(...from);
    const end = new THREE.Vector3(...to);
    const direction = end.clone().sub(start);
    const length = direction.length();
    if (length < 0.01) return;
    const geometry = new THREE.CylinderGeometry(0.055, 0.07, length, 8);
    this.geometries.push(geometry);
    const strut = new THREE.Mesh(geometry, material);
    strut.position.copy(start).addScaledVector(direction, 0.5);
    // CylinderGeometry points along +Y; aim it down the leg.
    strut.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction.clone().normalize());
    strut.castShadow = true;
    parent.add(strut);

    // Oleo: a slightly thicker sleeve over the lower half reads as a shock strut.
    const sleeveGeometry = new THREE.CylinderGeometry(0.085, 0.085, length * 0.45, 8);
    this.geometries.push(sleeveGeometry);
    const sleeve = new THREE.Mesh(sleeveGeometry, sleeveMaterial);
    sleeve.position.copy(start).addScaledVector(direction, 0.72);
    sleeve.quaternion.copy(strut.quaternion);
    sleeve.castShadow = true;
    parent.add(sleeve);
  }

  private buildWheel(parent: THREE.Object3D, x: number, y: number, z: number, radius: number, tyre: THREE.Material, hub: THREE.Material): void {
    const geometry = new THREE.CylinderGeometry(radius, radius, radius * 0.75, 14);
    this.geometries.push(geometry);
    const wheel = new THREE.Mesh(geometry, tyre);
    // The axle runs along X, so the disc has to be stood on end.
    wheel.rotation.z = Math.PI / 2;
    wheel.position.set(x, y, z);
    wheel.castShadow = true;
    wheel.name = 'wheel';
    parent.add(wheel);

    const hubGeometry = new THREE.CylinderGeometry(radius * 0.45, radius * 0.45, radius * 0.8, 10);
    this.geometries.push(hubGeometry);
    const hubMesh = new THREE.Mesh(hubGeometry, hub);
    hubMesh.rotation.z = Math.PI / 2;
    hubMesh.position.set(x, y, z);
    parent.add(hubMesh);
  }

  /**
   * Advance the visual state. Surfaces lag their command slightly, the gear
   * actuator animates and the propeller integrates its own angle so the blur
   * disc can fade in with revs.
   */
  update(dt: number, visual: AircraftVisual): void {
    const follow = Math.min(1, dt / SURFACE_TIME_S);
    this.surfaces.elevator += (visual.elevator - this.surfaces.elevator) * follow;
    this.surfaces.aileron += (visual.aileron - this.surfaces.aileron) * follow;
    this.surfaces.rudder += (visual.rudder - this.surfaces.rudder) * follow;

    const flapTarget = FLAP_SETTINGS[Math.max(0, Math.min(3, visual.flapIndex))].degrees;
    this.surfaces.flap += (flapTarget - this.surfaces.flap) * Math.min(1, dt / 1.2);
    this.surfaces.gear += (visual.gear - this.surfaces.gear) * Math.min(1, dt / 3.5);

    // Elevator: positive command is nose up, which moves the trailing edge up.
    this.elevator.rotation.x = -this.surfaces.elevator * (this.spec.elevatorMaxDeg * Math.PI) / 180;
    // Ailerons oppose each other; positive command rolls right, so the right
    // surface goes up and the left goes down.
    const aileronRad = (this.surfaces.aileron * this.spec.aileronMaxDeg * Math.PI) / 180;
    this.aileronRight.rotation.x = -aileronRad;
    this.aileronLeft.rotation.x = aileronRad;
    // Rudder: positive command yaws right, so the surface trails to the left.
    this.rudder.rotation.y = this.surfaces.rudder * (this.spec.rudderMaxDeg * Math.PI) / 180;

    // Flaps rotate down about their hinge.
    const flapRad = (this.surfaces.flap * Math.PI) / 180;
    for (const pivot of this.flaps) pivot.rotation.x = flapRad;

    // Gear: 1 is down and locked, 0 is up and stowed. The nose leg folds forward
    // and up about its trunnion under the cowling; the mains swing inboard and
    // up into the belly, which is the direction a retractable leg actually goes.
    const gearAmount = Math.max(0, Math.min(1, this.surfaces.gear));
    const stowed = 1 - gearAmount;
    this.gearNose.rotation.x = stowed * 1.6;
    // Left swings one way about the roll axis, right the other: both tuck inboard.
    this.gearLeft.rotation.z = -stowed * 1.35;
    this.gearRight.rotation.z = stowed * 1.35;
    for (const leg of [this.gearNose, this.gearLeft, this.gearRight]) {
      leg.visible = gearAmount > 0.015;
    }

    // Propeller: revolutions per second, capped so the mesh does not strobe.
    const revsPerSecond = Math.max(0, visual.rpm) / 60;
    this.propAngle = (this.propAngle + revsPerSecond * dt * Math.PI * 2) % (Math.PI * 2);
    this.propeller.rotation.z = this.propAngle;
    if (this.propDisc) {
      const material = this.propDisc.material as THREE.MeshPhongMaterial;
      material.opacity = Math.max(0, Math.min(0.42, (revsPerSecond - 3) * 0.06));
      this.propDisc.visible = material.opacity > 0.01;
    }
  }

  dispose(): void {
    for (const geometry of this.geometries) geometry.dispose();
    for (const material of this.materials) material.dispose();
    this.root.clear();
  }
}