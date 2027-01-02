import {
  CanvasTexture, Color, ExtrudeGeometry, Group, InstancedMesh, Mesh, MeshBasicMaterial, MeshStandardMaterial, Path, PlaneGeometry,
  Shape, SRGBColorSpace, Vector2, type BufferGeometry, type Material, type Object3D,
} from 'three';
import type { MapNode } from '../../../lib/api.js';
import { GRID, STEP, stepOutlines, stepsAt, type Ground } from './ground.js';
import type { Palette } from './palette.js';

/** Types by shape: square knowledge, round event, triangle procedure. */
export const TYPES: readonly MapNode['type'][] = ['semantic', 'episodic', 'procedural'];
/** How many pegs at once can glow in the accent or in red; more than that keep the colour without the glow. */
export const HOT_MAX = 400;
const SHADE_SIZE = 1536;
const TABLE = 520;

/** How much darker the ground is at the foot of a step and round a peg, drawn once. */
function shade(ground: Ground, dark: boolean): CanvasTexture {
  const size = GRID * 2;
  const { half } = ground;
  const steps = new Float32Array(size * size);
  for (let z = 0; z < size; z++) {
    for (let x = 0; x < size; x++) steps[z * size + x] = stepsAt(ground, ((x + 0.5) / size) * 2 * half - half, ((z + 0.5) / size) * 2 * half - half);
  }
  const near = blurred(blurred(steps, size, 3), size, 3);
  const wide = blurred(blurred(steps, size, 11), size, 11);
  const strength = dark ? 1 : 0.5;
  const pixels = new ImageData(size, size);
  for (let i = 0; i < size * size; i++) {
    const x = i % size;
    const z = Math.floor(i / size);
    const rim = Math.min(1, Math.min(x, z, size - 1 - x, size - 1 - z) / 14);
    const depth = (Math.max(0, near[i]! - steps[i]!) * 0.36 + Math.max(0, wide[i]! - steps[i]!) * 0.13) * strength * rim;
    const v = 255 * Math.max(0.3, 1 - depth);
    pixels.data.set([v, v, Math.min(255, v * 1.02), 255], i * 4);
  }
  const small = document.createElement('canvas');
  small.width = small.height = size;
  small.getContext('2d')!.putImageData(pixels, 0, 0);

  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SHADE_SIZE;
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(small, 0, 0, SHADE_SIZE, SHADE_SIZE);
  const scale = SHADE_SIZE / (2 * half);
  const reach = 0.2 * ground.peg * scale;
  const foot = document.createElement('canvas');
  foot.width = foot.height = 32;
  const spot = foot.getContext('2d')!;
  const fall = spot.createRadialGradient(16, 16, 4, 16, 16, 16);
  fall.addColorStop(0, `rgba(8, 10, 14, ${dark ? 0.26 : 0.16})`);
  fall.addColorStop(1, 'rgba(8, 10, 14, 0)');
  spot.fillStyle = fall;
  spot.fillRect(0, 0, 32, 32);
  for (let i = 0; i < ground.xs.length; i++) ctx.drawImage(foot, (ground.xs[i]! + half) * scale - reach, (ground.zs[i]! + half) * scale - reach, 2 * reach, 2 * reach);

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.anisotropy = 8;
  // The ground's faces carry scene units as their texture coordinates.
  texture.repeat.set(1 / (2 * half), 1 / (2 * half));
  texture.offset.set(0.5, 0.5);
  return texture;
}

/** A running mean along the rows of a square, then along its columns. */
export function blurred(from: Float32Array, size: number, radius: number): Float32Array {
  const pass = (read: Float32Array, step: number, line: number): Float32Array => {
    const out = new Float32Array(size * size);
    for (let l = 0; l < size; l++) {
      let sum = 0;
      for (let i = -radius; i < size; i++) {
        if (i + radius < size) sum += read[l * line + (i + radius) * step]!;
        if (i - radius - 1 >= 0) sum -= read[l * line + (i - radius - 1) * step]!;
        if (i >= 0) out[l * line + i * step] = sum / (2 * radius + 1);
      }
    }
    return out;
  };
  return pass(pass(from, 1, size), size, 1);
}

function prism(points: [number, number][]): ExtrudeGeometry {
  const geometry = new ExtrudeGeometry(new Shape(points.map(([x, y]) => new Vector2(x, y))), { depth: 1, bevelEnabled: false });
  return geometry.rotateX(-Math.PI / 2);
}

/** One peg of each type, one unit high, standing on the ground. */
function pegShapes(round: number): BufferGeometry[] {
  const circle = (sides: number, r: number, turn = 0) =>
    Array.from({ length: sides }, (_, i): [number, number] => [r * Math.sin((i * 2 * Math.PI) / sides + turn), r * Math.cos((i * 2 * Math.PI) / sides + turn)]);
  return [prism([[-0.07, -0.07], [0.07, -0.07], [0.07, 0.07], [-0.07, 0.07]]), prism(circle(round, 0.074)), prism(circle(3, 0.092))];
}

/** One height step of the ground, with what it is painted in. */
export interface Sheet {
  top: MeshStandardMaterial;
  side: MeshStandardMaterial;
  /** 0 for the lowest step, 1 for the highest. */
  rise: number;
}

/** Everything of the scene that depends on the store: the table, the ground and a peg for every memory. */
export interface World {
  root: Group;
  /** The ground alone: a search lowers it by its scale. */
  land: Group;
  table: Mesh<PlaneGeometry, MeshStandardMaterial>;
  sheets: Sheet[];
  /** How far the shade at the foot of the steps has given way, 1 on a flat plate where only fine lines stay. */
  flat: { value: number };
  pegs: InstancedMesh[];
  /** The same shapes, lit by themselves: what is asked for and what contradicts. */
  hot: InstancedMesh[];
  /** Small marks on the pegs' heads, drawn only from near. */
  studs: InstancedMesh;
  /** For each memory its mesh and its place in it. */
  slots: [type: number, slot: number][];
  dispose: () => void;
}

export function buildWorld(ground: Ground, nodes: readonly MapNode[], palette: Palette): World {
  const root = new Group();
  const land = new Group();
  const shaded = shade(ground, palette.dark);

  const flat = { value: 0 };
  const sheets: Sheet[] = stepOutlines(ground).map((polygons, k, all) => {
    const shapes = polygons.map(([outline, ...holes]) => {
      const points = (ring: [number, number][]) => ring.map(([x, z]) => new Vector2(x, -z));
      const shape = new Shape(points(outline!));
      shape.holes = holes.map((hole) => new Path(points(hole)));
      return shape;
    });
    const geometry = new ExtrudeGeometry(shapes, { depth: STEP - 0.03, bevelEnabled: true, bevelThickness: 0.03, bevelSize: 0.03, bevelOffset: -0.03, bevelSegments: 1, curveSegments: 1 });
    geometry.rotateX(-Math.PI / 2).translate(0, k * STEP, 0);
    const rise = all.length > 1 ? k / (all.length - 1) : 0;
    const top = new MeshStandardMaterial({ map: shaded, roughness: 0.92 });
    top.onBeforeCompile = (shader) => {
      shader.uniforms.uFlat = flat;
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uFlat;')
        .replace('#include <map_fragment>', 'vec3 shade=texture2D(map,vMapUv).rgb;diffuseColor.rgb*=mix(shade,mix(vec3(1.),shade,.5),uFlat);');
    };
    const side = new MeshStandardMaterial({ roughness: 0.8 });
    const mesh = new Mesh(geometry, [top, side]);
    mesh.castShadow = mesh.receiveShadow = true;
    land.add(mesh);
    return { top, side, rise };
  });
  root.add(land);

  const plane = new PlaneGeometry(TABLE, TABLE);
  const uv = plane.attributes.uv!;
  const position = plane.attributes.position!;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, position.getX(i), position.getY(i));
  const table = new Mesh(plane, new MeshStandardMaterial({ color: palette.table, map: shaded, roughness: 1 }));
  table.rotation.x = -Math.PI / 2;
  table.receiveShadow = true;
  root.add(table);

  const members: number[][] = [[], [], []];
  const slots = nodes.map((node, i): [number, number] => {
    const t = TYPES.indexOf(node.type);
    return [t, members[t]!.push(i) - 1];
  });
  const shapes = pegShapes(nodes.length > 6000 ? 10 : 20);
  const white = new Color('#ffffff');
  const instanced = (geometry: BufferGeometry, materials: Material | Material[], count: number, shadow: boolean) => {
    const mesh = new InstancedMesh(geometry, materials, count);
    mesh.frustumCulled = false;
    mesh.castShadow = shadow;
    if (count > 0) mesh.setColorAt(0, white);
    root.add(mesh);
    return mesh;
  };
  const pegs = shapes.map((geometry, t) => {
    const mesh = instanced(geometry, [new MeshStandardMaterial({ roughness: 0.62 }), new MeshStandardMaterial({ color: palette.dark ? '#b9c0ca' : '#d5dae2', roughness: 0.7 })], members[t]!.length, true);
    mesh.receiveShadow = true;
    return mesh;
  });
  const hot = shapes.map((geometry) => {
    const mesh = instanced(geometry, [new MeshBasicMaterial(), new MeshBasicMaterial({ color: '#b4b4b4' })], HOT_MAX, true);
    mesh.count = 0;
    return mesh;
  });
  const marked = nodes.filter((node) => node.protected || node.isReflection).length;
  const studs = instanced(prism(Array.from({ length: 10 }, (_, i) => [0.03 * Math.cos(i * 0.628), 0.03 * Math.sin(i * 0.628)])), new MeshBasicMaterial({ color: palette.stud }), marked, false);
  studs.visible = false;

  return {
    root, land, table, sheets, flat, pegs, hot, studs, slots,
    dispose: () => {
      shaded.dispose();
      release(root);
    },
  };
}

/** One peg's place in an instanced mesh: so wide, so high, standing there. */
export function put(array: ArrayLike<number>, at: number, width: number, height: number, x: number, y: number, z: number): void {
  const m = array as Float32Array;
  const k = at * 16;
  m[k] = width;
  m[k + 5] = width === 0 ? 0 : height;
  m[k + 10] = width;
  m[k + 12] = x;
  m[k + 13] = y;
  m[k + 14] = z;
  m[k + 15] = 1;
}

/** Frees what the graphics card holds for an object and all in it. */
export function release(root: Object3D): void {
  root.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    object.geometry.dispose();
    for (const material of [object.material, object.customDepthMaterial].flat()) (material as Material | undefined)?.dispose();
    if (object instanceof InstancedMesh) object.dispose();
  });
}
