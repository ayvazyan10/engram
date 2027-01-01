import {
  Color, DynamicDrawUsage, Float32BufferAttribute, InstancedBufferAttribute, InstancedBufferGeometry, Mesh, MeshDepthMaterial, MeshStandardMaterial,
  RGBADepthPacking, Vector2, type Material, type WebGLProgramParametersWithUniforms,
} from 'three';

/**
 * Threads: one bent tube drawn as many times as there are links, its course
 * worked out on the graphics card, so that thousands of them are one draw
 * call and nothing is computed while the picture rests.
 *
 * Three kinds. A `cord` thread runs from ring to ring, wound with the others
 * of its road. `weave` are the links inside a region and the ends that lead
 * from a ring down to the pegs. `net` is what belongs to one asked memory.
 */
export type ThreadKind = 'cord' | 'weave' | 'net';

/** Every thread is given by four numbers each: where it starts and ends with the
 *  ground under it, its shape (rise, radius, and for a cord its angle and
 *  distance from the middle of the road, for the weave its strength), and its
 *  state (lit before, lit now, whose it is, how much it gathers speed). */
type Four = readonly [number, number, number, number];

export interface Threads {
  mesh: Mesh<InstancedBufferGeometry>;
  put: (i: number, from: Four, to: Four, shape: Four, state: Four, colour: Color) => void;
  /** The state's array, four numbers a thread, for `lit` to be changed in place. */
  state: InstancedBufferAttribute;
  /** How many are drawn, from the first. */
  draw: (count: number) => void;
  changed: () => void;
}

export interface ThreadUniforms {
  /** From the state before (0) to the state now (1). */
  uTurn: { value: number };
  /** How far the links view has risen out of the relief. */
  uRise: { value: number };
  /** One pixel in units of the ground. */
  uPixel: { value: number };
  /** How far the cords have opened into single threads, and how much they read as one round cord. */
  uSpread: { value: number };
  uFar: { value: number };
  /** How high an unlit road still stands. */
  uLow: { value: number };
  /** The road under the pointer; the memory whose further links are lit. */
  uRoad: { value: number };
  uNext: { value: number };
  /** Seconds since the net of a memory began to grow. */
  uNet: { value: number };
  /** The weakest link of the weave that is shown, and how strongly the ends down to the pegs are. */
  uWeakest: { value: number };
  uEnds: { value: number };
  uPlate: { value: Color };
  /** How an unlit road stands out from the plate: its tone against it, and its glow. */
  uUnlit: { value: Vector2 };
}

export function threadUniforms(): ThreadUniforms {
  const of = (value: number) => ({ value });
  return { uTurn: of(1), uRise: of(0), uPixel: of(0.03), uSpread: of(0), uFar: of(1), uLow: of(0.14), uRoad: of(-1), uNext: of(-1), uNet: of(0), uWeakest: of(0), uEnds: of(0), uPlate: { value: new Color() }, uUnlit: { value: new Vector2() } };
}

const COURSE = `
attribute vec4 aFrom,aTo,aShape,aState;attribute vec3 aColour;
uniform float uTurn,uRise,uPixel,uSpread,uRoad,uNext,uLow,uNet,uWeakest,uEnds,uFar;uniform vec3 uPlate;uniform vec2 uUnlit;
varying vec3 vThread;varying float vGlow;
vec3 tubeNormal,tubePoint;
vec3 course(float t,float rise){
  float s=mix(t,.5-.5*cos(PI*t),aState.w);
  vec3 p=mix(aFrom.xyz,aTo.xyz,s);
  float ground=mix(aFrom.w,aTo.w,s);
  p.y=ground+(p.y-ground)*rise+aShape.x*rise*sin(PI*t);
  return p;
}
void bend(){
  float t=position.z,rise=uRise,r=aShape.y,off=aShape.w;
  #ifdef NET
    /* 1 a direct link, 2 one step further, 3 a contradiction */
    float red=step(2.5,aState.y);
    float grown=mix(clamp((uNet-aState.x)/.42,0.,1.),1.,red);
    grown=1.-pow(1.-grown,3.);t*=grown;
    bool further=aState.y>1.5&&aState.y<2.5;
    float lit=further?step(abs(aState.z-uNext),.5):0.;
    r=max(r*(1.+lit*2.2),uPixel*(further?mix(.42,.8,lit):1.25))*step(.002,grown*uRise)*smoothstep(0.,.3,uRise);
    vThread=further?mix(mix(uPlate,aColour,.2),aColour,lit):aColour;vGlow=further?.1+.2*lit:.42;
  #else
    float lit=mix(aState.x,aState.y,uTurn);rise*=mix(uLow,1.,lit);
    #ifdef WEAVE
      float show=(aShape.z>1.5?uEnds:smoothstep(uWeakest-.03,uWeakest+.01,aShape.z))*smoothstep(.55,1.,uRise);
      /* thinner than a pixel it is drawn a pixel wide and paler */
      float least=uPixel*.5,cover=clamp(r/least,0.,1.);
      r=max(r,least)*step(.02,show)*smoothstep(0.,.5,lit);
      vThread=mix(uPlate,aColour,mix(.3,1.,cover)*show*lit);vGlow=0.;
    #else
      r*=smoothstep(0.,.3,uRise)*mix(off>0.?.5:0.,1.,lit);
      #ifdef DEPTH
        r*=step(.4,lit);
      #endif
      off*=(1.+uSpread*lit*.95*sin(PI*t))*mix(.5,1.,lit)*mix(.9,1.,sin(PI*t));
      r*=(1.-.42*uSpread*lit)*(1.+(aShape.w>0.?.3*uFar:0.));
      float over=step(abs(aState.z-uRoad),.5);
      vThread=mix(uPlate*uUnlit.x,mix(aColour,vec3(1.),over*.8),lit);vGlow=.14+over*.2+(1.-lit)*uUnlit.y;
    #endif
  #endif
  vec3 c=course(t,rise),d=course(min(1.,t+.012),rise)-course(max(0.,t-.012),rise);
  vec2 h=aTo.xz-aFrom.xz;
  vec3 along=normalize(d+vec3(1e-6)),aside=normalize(vec3(h.y,0.,-h.x)+vec3(1e-5)),up=cross(aside,along);
  tubeNormal=aside*position.x+up*position.y;
  #if !defined(NET)&&!defined(WEAVE)
    float w=aShape.z+t*length(h)*1.7;vec3 out_=aside*cos(w)+up*sin(w);c+=out_*off;
    if(aShape.w>0.)vThread*=mix(mix(.4,1.06,smoothstep(-.35,.75,dot(tubeNormal,out_))),1.,uFar*.72);
  #endif
  tubePoint=c+tubeNormal*r;
  #if !defined(NET)&&!defined(WEAVE)
    /* from afar the threads of a road read as one round cord */
    if(aShape.w>0.)tubeNormal=normalize(mix(tubeNormal,out_,uFar*.85));
  #endif
}
`;

function bent<M extends Material>(material: M, kind: ThreadKind, uniforms: ThreadUniforms, depth: boolean): M {
  material.defines = { ...material.defines, ...(kind === 'cord' ? {} : { [kind.toUpperCase()]: 1 }), ...(depth ? { DEPTH: 1 } : {}) };
  material.onBeforeCompile = (shader: WebGLProgramParametersWithUniforms) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader.replace('#include <common>', `#include <common>\n${COURSE}`);
    if (depth) {
      shader.vertexShader = shader.vertexShader.replace('#include <begin_vertex>', 'bend();vec3 transformed=tubePoint;');
      return;
    }
    shader.vertexShader = shader.vertexShader
      .replace('#include <beginnormal_vertex>', 'bend();vec3 objectNormal=tubeNormal;')
      .replace('#include <begin_vertex>', 'vec3 transformed=tubePoint;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vThread;varying float vGlow;')
      .replace('#include <color_fragment>', 'diffuseColor.rgb*=vThread;')
      .replace('#include <emissivemap_fragment>', 'totalEmissiveRadiance+=vThread*vGlow;');
  };
  material.customProgramCacheKey = () => `thread ${kind} ${depth}`;
  return material;
}

/** Room for `count` threads, each of `length` pieces and `sides` sides. */
export function makeThreads(kind: ThreadKind, count: number, length: number, sides: number, uniforms: ThreadUniforms): Threads {
  const geometry = new InstancedBufferGeometry();
  const points: number[] = [];
  const faces: number[] = [];
  for (let m = 0; m <= length; m++) {
    for (let k = 0; k < sides; k++) {
      const angle = (k / sides) * 2 * Math.PI;
      points.push(Math.cos(angle), Math.sin(angle), m / length);
      if (m === length) continue;
      const a = m * sides + k;
      const b = m * sides + ((k + 1) % sides);
      faces.push(a, a + sides, b, b, a + sides, b + sides);
    }
  }
  geometry.setAttribute('position', new Float32BufferAttribute(points, 3));
  geometry.setIndex(faces);
  const attribute = (name: string, size: number) => {
    const made = new InstancedBufferAttribute(new Float32Array(Math.max(1, count) * size), size).setUsage(DynamicDrawUsage);
    geometry.setAttribute(name, made);
    return made;
  };
  const from = attribute('aFrom', 4);
  const to = attribute('aTo', 4);
  const shape = attribute('aShape', 4);
  const state = attribute('aState', 4);
  const colours = attribute('aColour', 3);
  geometry.instanceCount = count;
  const mesh = new Mesh(geometry, bent(new MeshStandardMaterial({ roughness: 0.74 }), kind, uniforms, false));
  mesh.frustumCulled = false;
  mesh.receiveShadow = true;
  // The weave lies so low that its shadow would only blur it.
  if (kind !== 'weave') {
    mesh.castShadow = true;
    mesh.customDepthMaterial = bent(new MeshDepthMaterial({ depthPacking: RGBADepthPacking }), kind, uniforms, true);
  }
  return {
    mesh,
    state,
    put: (i, a, b, s, st, colour) => {
      from.setXYZW(i, ...a);
      to.setXYZW(i, ...b);
      shape.setXYZW(i, ...s);
      state.setXYZW(i, ...st);
      colours.setXYZ(i, colour.r, colour.g, colour.b);
    },
    draw: (n) => {
      geometry.instanceCount = n;
      mesh.visible = n > 0;
    },
    changed: () => {
      for (const each of [from, to, shape, state, colours]) each.needsUpdate = true;
    },
  };
}
