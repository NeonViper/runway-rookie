/**
 * Sky, sun and clouds.
 *
 * The sky is a shader dome rather than a texture: it is a few kilobytes, it
 * reacts to the sun direction, and it gives the horizon a gradient the terrain
 * fog can be matched to so the world does not end in a visible edge. Clouds are
 * instanced billboard puffs placed on a coarse grid at cloud base - enough of
 * them to read as weather from the cockpit, few enough to stay cheap.
 */

import * as THREE from 'three';

export interface SkyOptions {
  /** Sun direction, normalised. */
  sunDirection: THREE.Vector3;
  /** Colour the terrain fog should fade into at the horizon. */
  horizonColor: THREE.Color;
  zenithColor: THREE.Color;
}

const SKY_VERTEX = /* glsl */ `
  varying vec3 vWorldDirection;
  void main() {
    vWorldDirection = normalize((modelMatrix * vec4(position, 1.0)).xyz - cameraPosition);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const SKY_FRAGMENT = /* glsl */ `
  uniform vec3 uSunDirection;
  uniform vec3 uZenith;
  uniform vec3 uHorizon;
  uniform vec3 uGround;
  varying vec3 vWorldDirection;

  void main() {
    vec3 direction = normalize(vWorldDirection);
    float height = direction.y;

    // Two-stage gradient: bright at the horizon, deepening upward, and a duller
    // tone below so the world does not glow underneath the terrain.
    vec3 sky = mix(uHorizon, uZenith, pow(clamp(height, 0.0, 1.0), 0.55));
    sky = mix(uGround, sky, smoothstep(-0.12, 0.02, height));

    // Sun disc plus a broad forward-scattering halo. The halo is what makes the
    // sky look like an atmosphere instead of a painted backdrop.
    float sunAlignment = max(dot(direction, normalize(uSunDirection)), 0.0);
    float disc = smoothstep(0.99965, 0.99985, sunAlignment);
    float halo = pow(sunAlignment, 220.0) * 0.55 + pow(sunAlignment, 12.0) * 0.10;
    sky += vec3(1.0, 0.94, 0.82) * (disc * 6.0 + halo);

    gl_FragColor = vec4(sky, 1.0);
  }
`;

export class SkyDome {
  readonly mesh: THREE.Mesh;
  private readonly material: THREE.ShaderMaterial;

  constructor(scene: THREE.Scene, options: SkyOptions) {
    this.material = new THREE.ShaderMaterial({
      vertexShader: SKY_VERTEX,
      fragmentShader: SKY_FRAGMENT,
      uniforms: {
        uSunDirection: { value: options.sunDirection.clone().normalize() },
        uZenith: { value: options.zenithColor.clone() },
        uHorizon: { value: options.horizonColor.clone() },
        uGround: { value: options.horizonColor.clone().multiplyScalar(0.55) },
      },
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      fog: false,
    });
    this.mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 20), this.material);
    this.mesh.scale.setScalar(9000);
    this.mesh.renderOrder = -1000;
    this.mesh.frustumCulled = false;
    this.mesh.name = 'sky';
    scene.add(this.mesh);
  }

  /** Keep the dome centred on the camera so it never gets clipped or edge-on. */
  update(camera: THREE.Camera, sunDirection: THREE.Vector3): void {
    this.mesh.position.copy(camera.position);
    (this.material.uniforms.uSunDirection.value as THREE.Vector3).copy(sunDirection).normalize();
  }

  setHorizon(color: THREE.Color, zenith: THREE.Color): void {
    (this.material.uniforms.uHorizon.value as THREE.Color).copy(color);
    (this.material.uniforms.uZenith.value as THREE.Color).copy(zenith);
    (this.material.uniforms.uGround.value as THREE.Color).copy(color).multiplyScalar(0.55);
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.mesh.removeFromParent();
  }
}

/**
 * Scattered cloud puffs. Each cloud is a cluster of soft quads; the whole field
 * is one InstancedMesh so the entire weather system costs a single draw call.
 */
export class CloudField {
  readonly mesh: THREE.InstancedMesh;
  private readonly material: THREE.MeshBasicMaterial;

  constructor(scene: THREE.Scene, count: number, seed = 1337) {
    const geometry = new THREE.PlaneGeometry(1, 1);
    this.material = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.62,
      depthWrite: false,
      side: THREE.DoubleSide,
      // Puffs are lit by the sun in the shader-free sense: a flat white against
      // a blue sky reads correctly, and it costs nothing.
      fog: false,
    });
    // A soft round alpha map drawn at runtime, so no image file is needed.
    this.material.map = makePuffTexture();
    this.material.alphaMap = this.material.map;

    this.mesh = new THREE.InstancedMesh(geometry, this.material, count);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = -500;
    this.mesh.name = 'clouds';

    const random = mulberry32(seed);
    const matrix = new THREE.Matrix4();
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);

    // Clouds live in clusters: pick a cluster centre, then scatter puffs around
    // it. A uniform scatter looks like fog; clusters look like weather.
    let placed = 0;
    let attempt = 0;
    while (placed < count && attempt < count * 12) {
      attempt++;
      const clusterX = (random() - 0.5) * 26000;
      const clusterZ = (random() - 0.5) * 26000;
      const clusterY = 900 + random() * 900;
      const puffs = 3 + Math.floor(random() * 6);
      for (let i = 0; i < puffs && placed < count; i++) {
        position.set(
          clusterX + (random() - 0.5) * 620,
          clusterY + (random() - 0.5) * 90,
          clusterZ + (random() - 0.5) * 620,
        );
        const size = 180 + random() * 420;
        scale.set(size, size * (0.45 + random() * 0.3), 1);
        // Face outward from the field so the puffs are never edge-on to the
        // aeroplane wherever it is.
        quaternion.setFromAxisAngle(up, random() * Math.PI * 2);
        matrix.compose(position, quaternion, scale);
        this.mesh.setMatrixAt(placed, matrix);
        placed++;
      }
    }
    // Fill any remainder far away rather than leaving instance slots at the origin.
    while (placed < count) {
      position.set((random() - 0.5) * 30000, 1200, (random() - 0.5) * 30000);
      scale.set(300, 140, 1);
      quaternion.identity();
      matrix.compose(position, quaternion, scale);
      this.mesh.setMatrixAt(placed, matrix);
      placed++;
    }
    this.mesh.instanceMatrix.needsUpdate = true;
    scene.add(this.mesh);
  }

  update(camera: THREE.Camera): void {
    // Billboard every puff toward the camera. Doing this on the CPU for a few
    // hundred instances is far cheaper than it sounds and keeps the material
    // free of shader complexity.
    if (!this.mesh.visible) return;
    const matrix = new THREE.Matrix4();
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    const lookAt = new THREE.Matrix4();
    const cameraQuat = camera.quaternion;
    for (let i = 0; i < this.mesh.count; i++) {
      this.mesh.getMatrixAt(i, matrix);
      matrix.decompose(position, quaternion, scale);
      // Only the rotation is replaced; position and size are untouched.
      lookAt.identity();
      quaternion.copy(cameraQuat);
      matrix.compose(position, quaternion, scale);
      this.mesh.setMatrixAt(i, matrix);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  setVisible(visible: boolean): void {
    this.mesh.visible = visible;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.material.map?.dispose();
    this.material.dispose();
    this.mesh.removeFromParent();
  }
}

/** A soft radial blob drawn into a canvas, used as the puff alpha. */
function makePuffTexture(): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  if (context) {
    const gradient = context.createRadialGradient(size / 2, size / 2, 4, size / 2, size / 2, size / 2);
    gradient.addColorStop(0, 'rgba(255,255,255,1)');
    gradient.addColorStop(0.55, 'rgba(255,255,255,0.75)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    context.fillStyle = gradient;
    context.fillRect(0, 0, size, size);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/** Deterministic small RNG so the weather is identical on every load. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}