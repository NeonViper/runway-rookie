/**
 * Terrain mesh.
 *
 * The height field lives in the simulation (src/sim/terrain.ts) and this module
 * only turns it into triangles, so what the physics says is under the wheels and
 * what the player sees are always the same ground.
 *
 * Two nested grids are used: a coarse one over the whole valley and a fine one
 * over the airport. The fine grid covers an exact whole number of coarse cells
 * and the coarse triangles underneath it are dropped, so the two share their
 * boundary vertices exactly and there is no seam and no z-fighting.
 */

import * as THREE from 'three';
import { terrainColor, terrainHeight } from '../sim/terrain';

export interface TerrainOptions {
  /** Total side length of the coarse grid, metres. */
  extentM: number;
  /** Cell size of the coarse grid, metres. */
  coarseCellM: number;
  /** Side length of the fine grid around the airport, metres. Must divide the coarse cell. */
  fineSpanM: number;
  /** How many times each coarse cell is subdivided inside the fine grid. */
  fineSubdivisions: number;
  /** Centre of the fine grid, XZ. */
  centre: { x: number; z: number };
}

export interface TerrainBuild {
  mesh: THREE.Mesh;
  geometry: THREE.BufferGeometry;
  material: THREE.MeshLambertMaterial;
  triangles: number;
}

interface GridSpec {
  originX: number;
  originZ: number;
  cells: number;
  cellM: number;
  /** Skip quads whose corners all fall inside this square, or null. */
  hole: { minX: number; maxX: number; minZ: number; maxZ: number } | null;
}

function buildGrid(spec: GridSpec): { positions: Float32Array; indices: Uint32Array } {
  const side = spec.cells + 1;
  const positions = new Float32Array(side * side * 3);
  const heights = new Float32Array(side * side);
  for (let row = 0; row < side; row++) {
    for (let col = 0; col < side; col++) {
      const x = spec.originX + col * spec.cellM;
      const z = spec.originZ + row * spec.cellM;
      const index = row * side + col;
      const height = terrainHeight(x, z);
      heights[index] = height;
      positions[index * 3] = x;
      positions[index * 3 + 1] = height;
      positions[index * 3 + 2] = z;
    }
  }

  const indices: number[] = [];
  for (let row = 0; row < spec.cells; row++) {
    for (let col = 0; col < spec.cells; col++) {
      if (spec.hole) {
        const x0 = spec.originX + col * spec.cellM;
        const x1 = x0 + spec.cellM;
        const z0 = spec.originZ + row * spec.cellM;
        const z1 = z0 + spec.cellM;
        const inside =
          x0 >= spec.hole.minX &&
          x1 <= spec.hole.maxX &&
          z0 >= spec.hole.minZ &&
          z1 <= spec.hole.maxZ;
        if (inside) continue;
      }
      const a = row * side + col;
      const b = a + 1;
      const c = a + side;
      const d = c + 1;
      // Two triangles per cell, wound counter-clockwise seen from above.
      indices.push(a, c, b, b, c, d);
    }
  }

  return { positions, indices: new Uint32Array(indices) };
}

/** Vertex colours from the simulation's own colour function, so the ground the
 *  physics knows about and the ground on screen are shaded identically. */
function applyColors(geometry: THREE.BufferGeometry, positions: Float32Array): void {
  const count = positions.length / 3;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const x = positions[i * 3];
    const z = positions[i * 3 + 2];
    const color = terrainColor(x, z, positions[i * 3 + 1]);
    colors[i * 3] = color.r;
    colors[i * 3 + 1] = color.g;
    colors[i * 3 + 2] = color.b;
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
}

/** Smooth normals from the analytic height field rather than from the mesh, so
 *  the shading does not change when the grid resolution changes. */
function applyNormals(geometry: THREE.BufferGeometry, positions: Float32Array): void {
  const count = positions.length / 3;
  const normals = new Float32Array(count * 3);
  const eps = 6;
  for (let i = 0; i < count; i++) {
    const x = positions[i * 3];
    const z = positions[i * 3 + 2];
    const hL = terrainHeight(x - eps, z);
    const hR = terrainHeight(x + eps, z);
    const hD = terrainHeight(x, z - eps);
    const hU = terrainHeight(x, z + eps);
    const nx = hL - hR;
    const nz = hD - hU;
    const ny = 2 * eps;
    const length = Math.hypot(nx, ny, nz) || 1;
    normals[i * 3] = nx / length;
    normals[i * 3 + 1] = ny / length;
    normals[i * 3 + 2] = nz / length;
  }
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
}

export function buildTerrain(options: TerrainOptions): TerrainBuild {
  const half = options.extentM / 2;
  const coarseCells = Math.round(options.extentM / options.coarseCellM);
  const actualCoarseCell = options.extentM / coarseCells;

  // Snap the fine grid to the coarse lattice so the two meet vertex for vertex.
  const fineCellsAcross = Math.max(1, Math.round(options.fineSpanM / actualCoarseCell));
  const fineSpan = fineCellsAcross * actualCoarseCell;
  const fineCentreX = Math.round(options.centre.x / actualCoarseCell) * actualCoarseCell;
  const fineCentreZ = Math.round(options.centre.z / actualCoarseCell) * actualCoarseCell;
  const fineMinX = fineCentreX - fineSpan / 2;
  const fineMaxX = fineCentreX + fineSpan / 2;
  const fineMinZ = fineCentreZ - fineSpan / 2;
  const fineMaxZ = fineCentreZ + fineSpan / 2;

  const groups: { positions: Float32Array; indices: Uint32Array }[] = [];

  const coarse = buildGrid({
    originX: -half,
    originZ: -half,
    cells: coarseCells,
    cellM: actualCoarseCell,
    hole: { minX: fineMinX, maxX: fineMaxX, minZ: fineMinZ, maxZ: fineMaxZ },
  });
  groups.push(coarse);

  const fineCells = fineCellsAcross * options.fineSubdivisions;
  const fine = buildGrid({
    originX: fineMinX,
    originZ: fineMinZ,
    cells: fineCells,
    cellM: fineSpan / fineCells,
    hole: null,
  });
  groups.push(fine);

  let vertexCount = 0;
  let indexCount = 0;
  for (const group of groups) {
    vertexCount += group.positions.length / 3;
    indexCount += group.indices.length;
  }

  const positions = new Float32Array(vertexCount * 3);
  const indices = new Uint32Array(indexCount);
  let vertexOffset = 0;
  let indexOffset = 0;
  for (const group of groups) {
    const groupVertices = group.positions.length / 3;
    positions.set(group.positions, vertexOffset * 3);
    for (let i = 0; i < group.indices.length; i++) {
      indices[indexOffset + i] = group.indices[i] + vertexOffset;
    }
    vertexOffset += groupVertices;
    indexOffset += group.indices.length;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  applyColors(geometry, positions);
  applyNormals(geometry, positions);
  geometry.computeBoundingSphere();

  const material = new THREE.MeshLambertMaterial({ vertexColors: true });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'terrain';
  mesh.receiveShadow = true;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();

  return { mesh, geometry, material, triangles: indexCount / 3 };
}
