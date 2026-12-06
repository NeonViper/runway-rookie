/**
 * Airport geometry: runway, markings, taxiway, apron, buildings, lights.
 *
 * Everything is built from the airport description in src/sim/airport.ts, so the
 * pavement the player sees is the pavement the ground model grades. Markings are
 * real geometry laid a few centimetres above the asphalt rather than a texture:
 * they stay crisp at any distance, cost one merged draw call, and the runway
 * number can be drawn once into a canvas without stretching it over 1.4 km.
 */

import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { AIRFIELD_ELEVATION_M, AIRPORT, RUNWAY } from '../sim/airport';

/** Height of the pavement above the terrain, so nothing z-fights. */
const PAVE_LIFT_M = 0.06;
/** Height of painted markings above the pavement. */
const PAINT_LIFT_M = 0.03;

interface PaintedQuad {
  /** Centre in world XZ. */
  x: number;
  z: number;
  /** Width across the runway, metres. */
  width: number;
  /** Length along the runway, metres. */
  length: number;
  /** Rotation about the vertical axis, radians. */
  rotation?: number;
}

/** Build flat quads on the XZ plane at a fixed height and merge them. */
function quadGeometry(quads: PaintedQuad[], y: number): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  for (const quad of quads) {
    const geometry = new THREE.PlaneGeometry(quad.width, quad.length);
    geometry.rotateX(-Math.PI / 2);
    if (quad.rotation) geometry.rotateY(quad.rotation);
    geometry.translate(quad.x, y, quad.z);
    parts.push(geometry);
  }
  const merged = mergeGeometries(parts, false);
  for (const part of parts) part.dispose();
  return merged ?? new THREE.BufferGeometry();
}

/** The runway number, drawn once into a canvas and used as a decal. */
function runwayNumberTexture(digits: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 256;
  const context = canvas.getContext('2d');
  if (context) {
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#f2f2f2';
    context.font = 'bold 190px Georgia, serif';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    // Digits are stacked the way a real runway number is painted.
    const glyphs = digits.split('');
    glyphs.forEach((glyph, index) => {
      context.fillText(glyph, canvas.width / 2, 70 + index * 116);
    });
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

export interface AirportBuild {
  group: THREE.Group;
  /** Positions of the runway edge lights, for the night rendering pass. */
  lights: THREE.InstancedMesh | null;
  dispose(): void;
}

export function buildAirport(shadowCasters: boolean): AirportBuild {
  const group = new THREE.Group();
  group.name = 'airport';
  const disposables: { dispose(): void }[] = [];
  const thresholdZ = RUNWAY.threshold.z;
  const centreX = RUNWAY.threshold.x;
  const halfWidth = RUNWAY.widthM / 2;

  // --- runway surface --------------------------------------------------------
  const runwayGeometry = new THREE.PlaneGeometry(RUNWAY.widthM + 4, RUNWAY.lengthM + 60);
  runwayGeometry.rotateX(-Math.PI / 2);
  runwayGeometry.translate(centreX, AIRFIELD_ELEVATION_M + PAVE_LIFT_M, thresholdZ - RUNWAY.lengthM / 2 + 10);
  const runwayMaterial = new THREE.MeshLambertMaterial({ color: 0x33363b });
  const runway = new THREE.Mesh(runwayGeometry, runwayMaterial);
  runway.name = 'runway-36';
  runway.receiveShadow = true;
  group.add(runway);
  disposables.push(runwayGeometry, runwayMaterial);

  // --- apron and taxiway -----------------------------------------------------
  const apronWidth = AIRPORT.apron.maxX - AIRPORT.apron.minX;
  const apronDepth = AIRPORT.apron.maxZ - AIRPORT.apron.minZ;
  const apronGeometry = new THREE.PlaneGeometry(apronWidth, apronDepth);
  apronGeometry.rotateX(-Math.PI / 2);
  apronGeometry.translate(
    (AIRPORT.apron.minX + AIRPORT.apron.maxX) / 2,
    AIRFIELD_ELEVATION_M + PAVE_LIFT_M,
    (AIRPORT.apron.minZ + AIRPORT.apron.maxZ) / 2,
  );
  const apronMaterial = new THREE.MeshLambertMaterial({ color: 0x4a4d52 });
  const apron = new THREE.Mesh(apronGeometry, apronMaterial);
  apron.receiveShadow = true;
  group.add(apron);
  disposables.push(apronGeometry, apronMaterial);

  // Taxiway centreline ribbons, one flat strip per polyline leg.
  const taxiQuads: PaintedQuad[] = [];
  for (const line of AIRPORT.taxiways) {
    for (let i = 0; i < line.length - 1; i++) {
      const a = line[i];
      const b = line[i + 1];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const length = Math.hypot(dx, dz);
      if (length < 1) continue;
      taxiQuads.push({
        x: (a.x + b.x) / 2,
        z: (a.z + b.z) / 2,
        width: 18,
        length,
        rotation: Math.atan2(dx, -dz),
      });
    }
  }
  if (taxiQuads.length) {
    const taxiGeometry = quadGeometry(taxiQuads, AIRFIELD_ELEVATION_M + PAVE_LIFT_M - 0.01);
    const taxiMaterial = new THREE.MeshLambertMaterial({ color: 0x3d4045 });
    const taxi = new THREE.Mesh(taxiGeometry, taxiMaterial);
    taxi.receiveShadow = true;
    group.add(taxi);
    disposables.push(taxiGeometry, taxiMaterial);
  }

  // --- markings --------------------------------------------------------------
  const white: PaintedQuad[] = [];
  const yellow: PaintedQuad[] = [];

  // Centreline dashes: 15 m dash, 25 m gap, the standard pattern.
  for (let distance = 30; distance < RUNWAY.lengthM - 30; distance += 40) {
    white.push({ x: centreX, z: thresholdZ - distance, width: 0.9, length: 15 });
  }
  // Threshold bars: eight stripes across the first 30 m.
  for (let i = 0; i < 8; i++) {
    const lateral = -halfWidth + 2 + i * ((RUNWAY.widthM - 4) / 7);
    white.push({ x: centreX + lateral, z: thresholdZ - 15, width: 1.8, length: 30 });
  }
  // Aiming point: a pair of thick bars 300 m down the runway.
  for (const side of [-1, 1]) {
    white.push({ x: centreX + side * 5.5, z: thresholdZ - 300, width: 3.6, length: 30 });
  }
  // Touchdown zone markings at 150 m and 300 m.
  for (const distance of [150, 450]) {
    for (const side of [-1, 1]) {
      white.push({ x: centreX + side * 7.5, z: thresholdZ - distance, width: 1.5, length: 15 });
      white.push({ x: centreX + side * 7.5, z: thresholdZ - distance - 22, width: 1.5, length: 8 });
    }
  }
  // Side stripes.
  for (const side of [-1, 1]) {
    white.push({ x: centreX + side * (halfWidth - 0.6), z: thresholdZ - RUNWAY.lengthM / 2, width: 0.6, length: RUNWAY.lengthM - 20 });
  }
  // Runway centreline taxiway lead-off lines and the hold-short bars.
  for (const line of AIRPORT.taxiways) {
    for (let i = 0; i < line.length - 1; i++) {
      const a = line[i];
      const b = line[i + 1];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const length = Math.hypot(dx, dz);
      if (length < 30) continue;
      yellow.push({
        x: (a.x + b.x) / 2,
        z: (a.z + b.z) / 2,
        width: 0.35,
        length,
        rotation: Math.atan2(dx, -dz),
      });
    }
  }

  const paintY = AIRFIELD_ELEVATION_M + PAVE_LIFT_M + PAINT_LIFT_M;
  if (white.length) {
    const geometry = quadGeometry(white, paintY);
    const material = new THREE.MeshLambertMaterial({ color: 0xf4f4f4, emissive: 0x222222 });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'runway-markings';
    group.add(mesh);
    disposables.push(geometry, material);
  }
  if (yellow.length) {
    const geometry = quadGeometry(yellow, paintY + 0.005);
    const material = new THREE.MeshLambertMaterial({ color: 0xf0c020 });
    const mesh = new THREE.Mesh(geometry, material);
    group.add(mesh);
    disposables.push(geometry, material);
  }

  // --- runway numbers --------------------------------------------------------
  const numberTexture = runwayNumberTexture(RUNWAY.id);
  const numberGeometry = new THREE.PlaneGeometry(6, 12);
  numberGeometry.rotateX(-Math.PI / 2);
  const numberMaterial = new THREE.MeshBasicMaterial({ map: numberTexture, transparent: true, depthWrite: false });
  for (const end of [
    { z: thresholdZ - 60, rotation: 0 },
    { z: thresholdZ - RUNWAY.lengthM + 60, rotation: Math.PI },
  ]) {
    const mesh = new THREE.Mesh(numberGeometry, numberMaterial);
    mesh.position.set(centreX, paintY + 0.01, end.z);
    mesh.rotation.y = end.rotation;
    group.add(mesh);
  }
  disposables.push(numberGeometry, numberMaterial, numberTexture);

  // --- buildings -------------------------------------------------------------
  const wallMaterial = new THREE.MeshLambertMaterial({ color: 0xd8d3c8 });
  const roofMaterial = new THREE.MeshLambertMaterial({ color: 0x6b7480 });
  const glassMaterial = new THREE.MeshLambertMaterial({ color: 0x2c3e50, emissive: 0x101820 });
  disposables.push(wallMaterial, roofMaterial, glassMaterial);

  const addBox = (width: number, height: number, depth: number, x: number, y: number, z: number, material: THREE.Material, name: string): THREE.Mesh => {
    const geometry = new THREE.BoxGeometry(width, height, depth);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y + height / 2, z);
    mesh.name = name;
    mesh.castShadow = shadowCasters;
    mesh.receiveShadow = true;
    group.add(mesh);
    disposables.push(geometry);
    return mesh;
  };

  const terminal = AIRPORT.terminal;
  addBox(terminal.width, terminal.height, terminal.depth, terminal.pos.x, AIRFIELD_ELEVATION_M, terminal.pos.z, wallMaterial, 'terminal');
  addBox(terminal.width + 2, 0.6, terminal.depth + 2, terminal.pos.x, AIRFIELD_ELEVATION_M + terminal.height, terminal.pos.z, roofMaterial, 'terminal-roof');
  // A band of windows along the front of the terminal.
  addBox(terminal.width - 4, 2.2, 0.3, terminal.pos.x, AIRFIELD_ELEVATION_M + 3.4, terminal.pos.z + terminal.depth / 2 + 0.2, glassMaterial, 'terminal-glass');

  for (const hangar of AIRPORT.hangars) {
    addBox(hangar.width, hangar.height, hangar.depth, hangar.pos.x, AIRFIELD_ELEVATION_M, hangar.pos.z, wallMaterial, 'hangar');
    // A shallow arched roof reads as a hangar from any angle.
    const roofGeometry = new THREE.CylinderGeometry(hangar.depth / 2, hangar.depth / 2, hangar.width, 16, 1, false, 0, Math.PI);
    roofGeometry.rotateZ(Math.PI / 2);
    const roof = new THREE.Mesh(roofGeometry, roofMaterial);
    roof.position.set(hangar.pos.x, AIRFIELD_ELEVATION_M + hangar.height, hangar.pos.z);
    roof.castShadow = shadowCasters;
    group.add(roof);
    disposables.push(roofGeometry);
  }

  // Control tower: a shaft, a flared cab and a roof.
  const tower = AIRPORT.tower;
  addBox(7, 18, 7, tower.x, AIRFIELD_ELEVATION_M, tower.z, wallMaterial, 'tower-shaft');
  const cabGeometry = new THREE.CylinderGeometry(6.5, 5, 5, 8);
  const cab = new THREE.Mesh(cabGeometry, glassMaterial);
  cab.position.set(tower.x, AIRFIELD_ELEVATION_M + 20.5, tower.z);
  cab.castShadow = shadowCasters;
  group.add(cab);
  disposables.push(cabGeometry);
  addBox(14, 0.8, 14, tower.x, AIRFIELD_ELEVATION_M + 23, tower.z, roofMaterial, 'tower-roof');

  // --- windsock --------------------------------------------------------------
  const mastGeometry = new THREE.CylinderGeometry(0.12, 0.16, 6, 6);
  const mastMaterial = new THREE.MeshLambertMaterial({ color: 0xcfd4d8 });
  const mast = new THREE.Mesh(mastGeometry, mastMaterial);
  mast.position.set(AIRPORT.windsock.x, AIRFIELD_ELEVATION_M + 3, AIRPORT.windsock.z);
  group.add(mast);
  disposables.push(mastGeometry, mastMaterial);

  const sockGeometry = new THREE.ConeGeometry(0.55, 2.6, 10, 1, true);
  sockGeometry.rotateZ(Math.PI / 2);
  const sockMaterial = new THREE.MeshLambertMaterial({ color: 0xf26522, side: THREE.DoubleSide });
  const sock = new THREE.Mesh(sockGeometry, sockMaterial);
  // The pivot is at the mast head so the cone hangs off the end.
  sock.position.set(AIRPORT.windsock.x + 1.3, AIRFIELD_ELEVATION_M + 5.8, AIRPORT.windsock.z);
  sock.name = 'windsock';
  group.add(sock);
  disposables.push(sockGeometry, sockMaterial);

  // --- runway edge lights ----------------------------------------------------
  // Instanced so the whole lighting array is one draw call; they are dark by
  // default and only glow when the scene switches to dusk.
  const lightGeometry = new THREE.SphereGeometry(0.28, 6, 5);
  const lightMaterial = new THREE.MeshBasicMaterial({ color: 0xfff0c0 });
  const positions: THREE.Vector3[] = [];
  for (let distance = 0; distance <= RUNWAY.lengthM; distance += 60) {
    positions.push(new THREE.Vector3(centreX - halfWidth - 1.5, AIRFIELD_ELEVATION_M + 0.3, thresholdZ - distance));
    positions.push(new THREE.Vector3(centreX + halfWidth + 1.5, AIRFIELD_ELEVATION_M + 0.3, thresholdZ - distance));
  }
  const lights = new THREE.InstancedMesh(lightGeometry, lightMaterial, positions.length);
  const matrix = new THREE.Matrix4();
  positions.forEach((position, index) => {
    matrix.makeTranslation(position.x, position.y, position.z);
    lights.setMatrixAt(index, matrix);
  });
  lights.instanceMatrix.needsUpdate = true;
  lights.visible = false;
  lights.name = 'runway-lights';
  group.add(lights);
  disposables.push(lightGeometry, lightMaterial);

  return {
    group,
    lights,
    dispose() {
      for (const disposable of disposables) disposable.dispose();
      group.clear();
    },
  };
}