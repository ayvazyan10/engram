import {
  AddEquation, BufferAttribute, BufferGeometry, Color, CustomBlending, DataTexture, DataUtils, DoubleSide, DynamicDrawUsage, HalfFloatType,
  InstancedBufferAttribute, InstancedBufferGeometry, LinearFilter, Mesh, OneFactor, OneMinusSrcColorFactor, OrthographicCamera, PlaneGeometry, Points,
  RGBAFormat, Scene, ShaderMaterial, UnsignedByteType, Vector2, WebGLRenderTarget, type Camera, type IUniform, type WebGLRenderer,
} from 'three';
import type { MapNode } from '../../../../lib/api.js';
import type { Links } from '../../lib/links.js';
import type { Ground } from '../../relief/ground.js';
import { blurred } from '../../relief/world.js';
import { CORE, KIND, TURNS, chance, clamp, kept, smooth, wind, wrap, type Order } from './order.js';

/** How a star is lit: in the accent, in red, or in its own colour but standing out. */
export interface Mark {
  tone: 'asked' | 'fault' | 'own';
  /** How bright, 1 being the star at rest. */
  gain: number;
  /** Seconds until the light reaches it. */
  at?: number;
}

/** A light that runs along a link: from, to, its rank, when it starts and how long it takes, in seconds. */
export interface Impulse {
  from: number;
  to: number;
  rank: 'direct' | 'second' | 'third' | 'fault';
  at: number;
  takes: number;
}

export interface Lit {
  marks: ReadonlyMap<number, Mark>;
  /** What is left of everybody else, 1 for all of it. */
  dim: number;
  hidden: ReadonlySet<number>;
  /** The links that stay, by their index; null when the quiet net stays as a whole. */
  on: ((link: number) => boolean) | null;
  net: readonly Impulse[];
}

/** The night and its lights are the same in both colour modes: a star is not drawn in ink. */
export const NIGHT = '#0A0C10';
const TEMPERATURE: Record<MapNode['type'], string> = { semantic: '#F4F7FF', episodic: '#A9BEDD', procedural: '#FFCB94' };
const ASKED = new Color('#6EA8FF');
const FAULT = new Color('#FF6B5E');
const FURTHER = new Color('#A9C8FF');
const SILK = new Color('#9FB6D8');
const RIG = new Color('#8FA0B8');
const TYPES: readonly MapNode['type'][] = ['semantic', 'episodic', 'procedural'];
const MARKS: readonly (Mark['tone'] | 'none')[] = ['none', 'asked', 'fault', 'own'];

/** A star on its way rises this much in the middle of it, and swings this much round the axis. */
export const LIFT = 1.5;
export const SWING = 0.275;
/** More impulses than this at once would be a hairball. */
const NET_MAX = 1400;
/** Of the quiet net no more links than this are drawn from afar. */
const QUIET_MAX = 4600;
/** The soft light of the disc: cells of the picture it is summed in, and half its width. */
const GLOW = 384;
const GLOW_HALF = 12.5;

const COMMON = `
uniform float uK,uNow,uDpr,uDist,uHover,uDim,uZoom;uniform vec2 uSize;
const float TAU=6.2831853;`;

const STARS = `${COMMON}
attribute vec3 aFrom;attribute vec4 aBody,aState;attribute float aTime;uniform vec3 uTemperature[3],uMark[4];varying vec3 vC;varying float vS,vP,vSoft;
void main(){
  /* from the peg's place to the star's, the short way round the axis */
  vec3 g=position;float e=uK>=1.?1.:smoothstep(0.,1.,uK*1.2-.02*g.x);float d=g.y-aFrom.y;d-=TAU*floor(d/TAU+.5);
  float s=sin(3.14159265*e),a=aFrom.y+d*e+s*${SWING.toFixed(3)},r=mix(aFrom.x,g.x,e);
  vec4 mv=modelViewMatrix*vec4(r*cos(a),mix(aFrom.z,g.z,e)+s*${LIFT.toFixed(1)},r*sin(a),1.);gl_Position=projectionMatrix*mv;
  float t=clamp((uNow-aTime)/.5,0.,1.),q=1.-pow(1.-t,3.),m0=aState.y,m1=aState.w,lit=mix(step(.5,m0),step(.5,m1),q),gain=mix(aState.x,aState.z,q);
  float flare=m1>.5&&uNow>aTime?exp(-(uNow-aTime)*3.2)*step(.001,aTime):0.;
  int type=int(aBody.z+.5);vec3 c=uTemperature[type];
  vec3 k0=m0>.5&&m0<2.5?uMark[int(m0+.5)]:c,k1=m1>.5&&m1<2.5?uMark[int(m1+.5)]:c;vC=mix(k0,k1,q);
  /* near stars large and sharp, far ones small and faint */
  float near=uDist/-mv.z,z=pow(uZoom,uZoom>1.?.5:.62);vSoft=type==1?1.:0.;
  float size=aBody.x*(type==2?.86:type==1?1.12:1.)*z*pow(near,1.1),big=lit*(m1>.5&&m1<2.5?1.:.15);
  size=mix(size,max(size*1.25,mix(1.9,3.1,step(5.,gain))),big)*(1.+flare*.5);
  float f=aBody.y*pow(near,2.4);f=mix(f,max(f,.9),lit*(m1<2.5?1.:.55))*gain*(1.+flare*2.4);
  if(uHover>=0.)f*=abs(aBody.w-uHover)<.5?2.2:.22;
  /* smaller than a pixel it stays a pixel and gives less light */
  if(size<.52){f*=size*size/.2704;size=.52;}
  vS=size*uDpr;vC*=f*smoothstep(.1,.62,e);vP=min(vS*(vSoft>.5?13.:11.)+3.,240.);gl_PointSize=vP;
}`;

const STAR = `
varying vec3 vC;varying float vS,vP,vSoft;
void main(){
  float d=length(gl_PointCoord-.5)*vP/vS,edge=1.-smoothstep(.34,.5,length(gl_PointCoord-.5));
  float p=vSoft>.5?.7*exp(-.5*d*d/1.3)+.045*exp(-d/1.8):1.-smoothstep(.5,1.75,d)+.03*exp(-d/1.8);
  gl_FragColor=vec4(vC*p*edge,1.);
}`;

/** aShape: brightness, width, mode (0 a link, 1 a straight line, 2 an arc of a ring), bow. aRun: start, length, lit, region. */
const THREADS = `${COMMON}
uniform float uLane;attribute vec3 aA,aB,aColourA,aColourB;attribute vec4 aShape,aRun;varying vec3 vC;varying float vV,vT,vG,vW;
float wind(float r){return ${TURNS.toFixed(3)}*log(1.+r*r/${(CORE * CORE).toFixed(3)});}
vec3 round_(vec3 q){return vec3(q.x*cos(q.y),q.z,q.x*sin(q.y));}
vec3 course(float t){
  if(aShape.z>1.5)return round_(mix(aA,aB,t));
  if(aShape.z>.5)return mix(round_(aA),round_(aB),t);
  float h=4.*t*(1.-t),a=aA.y-wind(aA.x),d=aB.y-wind(aB.x)-a;d-=TAU*floor(d/TAU+.5);
  float c=smoothstep(.1,1.5,abs(d)),k=smoothstep(.4,.9,1.-min(aA.x,aB.x)/max(aA.x,aB.x)),w=mix(1.,.34,k);
  float e=smoothstep(0.,1.,aA.x<aB.x?min(1.,t/w):max(0.,1.-(1.-t)/w));e=mix(t,e*e*(3.-2.*e),c);
  float r=mix(aA.x,aB.x,t)*(1.-.8*c*h*(1.-k));
  return round_(vec3(r,a+d*e+wind(r)+uLane*aShape.w*h,mix(aA.z,aB.z,t)+aShape.w*c*h*(1.-k*.6)*(.25+r*.28)));
}
void main(){
  float t=position.x;
  vec4 p=projectionMatrix*modelViewMatrix*vec4(course(t),1.),q=projectionMatrix*modelViewMatrix*vec4(course(t<.99?t+.008:t-.008),1.);
  vec2 dir=(q.xy/q.w-p.xy/p.w)*uSize*(t<.99?1.:-1.);dir=dir/max(length(dir),1e-4);
  float w=(aShape.y*.5*pow(uZoom,.3)+.5)*uDpr;p.xy+=vec2(-dir.y,dir.x)*position.y*w/uSize*2.*p.w;gl_Position=p;vV=position.y*w;vW=w;vT=t;
  float near=uDist/p.w;vC=mix(aColourA,aColourB,t)*aShape.x*pow(near,2.);
  if(uHover>=0.&&aRun.z>=0.)vC*=abs(aRun.w-uHover)<.5?3.:.15;
  vG=aRun.y>0.?(uNow-aRun.x)/aRun.y:2.;
  /* where many leave one star their light would add up to a blot */
  vC*=aRun.z<0.?mix(.25,1.,smoothstep(0.,.14,t)):mix(uDim,1.,aRun.z);
}`;

const THREAD = `
uniform float uK;varying vec3 vC;varying float vV,vT,vG,vW;
void main(){
  float a=clamp(vW-abs(vV),0.,1.),g=min(vG,2.),on=g>=2.?1.:1.-smoothstep(g-.02,g,vT);
  /* coming from the relief the net grows when the stars have found their places */
  float grow=smoothstep(.58,1.,uK);on*=grow>=1.?1.:1.-smoothstep(grow*1.1-.1,grow*1.1,vT);
  float head=g<1.6?exp(-(vT-min(g,1.))*(vT-min(g,1.))*330.)*(g<1.?1.:exp(-(g-1.)*7.)):0.;
  gl_FragColor=vec4(vC*a*(on+head*5.),1.);
}`;

const GLOWS = `${COMMON}
attribute float aLayer;uniform float uFace;varying vec2 vU;varying float vHeart;
void main(){
  vU=position.xy;vHeart=aLayer>5.?1.:0.;
  if(aLayer>5.){
    vec4 mv=modelViewMatrix*vec4(0.,0.,0.,1.);vec2 up=normalize((modelViewMatrix*vec4(0.,1.,0.,0.)).xy+vec2(0.,1e-4)),right=vec2(up.y,-up.x);
    mv.xy+=(right*position.x+up*position.y*mix(.6,1.,uFace))*6.;gl_Position=projectionMatrix*mv;
  }else gl_Position=projectionMatrix*modelViewMatrix*vec4(position.x*${GLOW_HALF.toFixed(1)},aLayer,position.y*${GLOW_HALF.toFixed(1)},1.);
}`;

const GLOW_LIGHT = `
uniform sampler2D uMap;uniform float uK,uStrength,uFace,uHeart;varying vec2 vU;varying float vHeart;
void main(){
  vec3 c;
  if(vHeart>.5){float d=length(vU);c=uHeart*vec3(1.,.93,.83)*(.34*exp(-d*d*120.)+.085*exp(-d*9.))*(1.-smoothstep(.6,1.,d));}
  else c=texture2D(uMap,vU*.5+.5).rgb*.27*mix(.35,1.,uFace);
  gl_FragColor=vec4(c*uStrength*smoothstep(.35,1.,uK),1.);
}`;

const EXPOSURE = `
uniform sampler2D uLight;varying vec2 vU;
void main(){
  vec3 c=1.-exp(-texture2D(uLight,vU).rgb*1.15);c=mix(c*12.92,1.055*pow(max(c,1e-5),vec3(1./2.4))-.055,step(.0031308,c));
  /* a grain finer than one step of the screen, or the dark would show bands */
  float z=fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))));
  gl_FragColor=vec4(max(c+(z-.5)/170.,0.),1.);
}`;

const ADDING = { transparent: true, depthTest: false, depthWrite: false, blending: CustomBlending, blendSrc: OneFactor, blendDst: OneFactor, blendEquation: AddEquation } as const;

type Three = readonly [number, number, number];
type Four = readonly [number, number, number, number];

/** Ribbons: one strip bent on the graphics card, drawn once for each link. */
class Ribbons {
  readonly geometry = new InstancedBufferGeometry();
  readonly mesh: Mesh<InstancedBufferGeometry, ShaderMaterial>;
  private readonly a: InstancedBufferAttribute;
  private readonly b: InstancedBufferAttribute;
  private readonly shape: InstancedBufferAttribute;
  private readonly colourA: InstancedBufferAttribute;
  private readonly colourB: InstancedBufferAttribute;
  readonly run: InstancedBufferAttribute;

  constructor(room: number, pieces: number, lane: number, uniforms: Record<string, IUniform>) {
    const points = new Float32Array((pieces + 1) * 6);
    const faces: number[] = [];
    for (let k = 0; k <= pieces; k++) {
      points.set([k / pieces, -1, 0, k / pieces, 1, 0], k * 6);
      if (k < pieces) faces.push(k * 2, k * 2 + 1, k * 2 + 2, k * 2 + 1, k * 2 + 3, k * 2 + 2);
    }
    this.geometry.setAttribute('position', new BufferAttribute(points, 3));
    this.geometry.setIndex(faces);
    const attribute = (name: string, size: number) => {
      const made = new InstancedBufferAttribute(new Float32Array(Math.max(1, room) * size), size).setUsage(DynamicDrawUsage);
      this.geometry.setAttribute(name, made);
      return made;
    };
    this.a = attribute('aA', 3);
    this.b = attribute('aB', 3);
    this.shape = attribute('aShape', 4);
    this.colourA = attribute('aColourA', 3);
    this.colourB = attribute('aColourB', 3);
    this.run = attribute('aRun', 4);
    this.geometry.instanceCount = 0;
    this.mesh = new Mesh(this.geometry, new ShaderMaterial({ ...ADDING, side: DoubleSide, uniforms: { ...uniforms, uLane: { value: lane } }, vertexShader: THREADS, fragmentShader: THREAD }));
    this.mesh.frustumCulled = false;
  }

  put(k: number, a: Three, b: Three, shape: Four, from: Color, to: Color, run: Four): void {
    this.a.setXYZ(k, ...a);
    this.b.setXYZ(k, ...b);
    this.shape.setXYZW(k, ...shape);
    this.colourA.setXYZ(k, from.r, from.g, from.b);
    this.colourB.setXYZ(k, to.r, to.g, to.b);
    this.run.setXYZW(k, ...run);
  }

  changed(): void {
    for (const each of [this.a, this.b, this.shape, this.colourA, this.colourB, this.run]) each.needsUpdate = true;
  }
}

/**
 * The galaxy as light: stars as points, links as fine ribbons, the soft glow
 * of what the eye can no longer part, and the axis it is hung in. Gathered in
 * true light first and only then exposed, as on a photographic plate, and laid
 * over what is left of the relief. It holds for any size: in a small store the
 * stars are larger, in a very large one finer, with only the strongest links.
 */
export class GalaxyPicture {
  private readonly sky = new Scene();
  private readonly uniforms: Record<'uK' | 'uNow' | 'uDpr' | 'uDist' | 'uHover' | 'uDim' | 'uZoom', { value: number }> & { uSize: { value: Vector2 } } = {
    uK: { value: 0 }, uNow: { value: 0 }, uDpr: { value: 1 }, uDist: { value: 50 }, uHover: { value: -1 }, uDim: { value: 1 }, uZoom: { value: 1 }, uSize: { value: new Vector2(1, 1) },
  };
  private readonly regions = new Map<string, number>();
  private readonly chances: ((k: number) => number)[];
  /** For each star what it was lit as, and what it is lit as now. */
  private readonly state: BufferAttribute;
  private readonly time: BufferAttribute;
  private readonly rest: Ribbons;
  private readonly net: Ribbons;
  /** Where each link stands in the quiet net, which has the strongest first. */
  private readonly slots: Int32Array;
  private readonly quiet: number;
  private readonly glow: ShaderMaterial;
  private readonly light = new WebGLRenderTarget(1, 1, { depthBuffer: false });
  private readonly plate = new Scene();
  private readonly front = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly began = performance.now();
  private until = 0;
  private dim = { from: 1, to: 1, at: 0 };
  private whole = false;
  private moving = false;

  constructor(private readonly order: Order, private readonly links: Links, private readonly nodes: readonly MapNode[], ground: Pick<Ground, 'xs' | 'zs'>, private readonly renderer: WebGLRenderer) {
    for (const { regionId } of nodes) if (!this.regions.has(regionId)) this.regions.set(regionId, this.regions.size);
    this.chances = nodes.map((node) => chance(node.id));
    const n = nodes.length;
    const fine = Math.max(order.share, 1e-4);
    const size = clamp(fine ** (fine < 1 ? -0.25 : -0.16), 0.6, 2.1);
    const bright = clamp(fine ** (fine < 1 ? -0.3 : -0.1), 0.55, 1.9);
    const flux = nodes.map((node) => bright * (0.42 + 1.5 * kept(node.retention) ** 1.5) * (node.type === 'episodic' ? 1.25 : 1) * (0.55 + 0.75 * node.importance ** 2));

    const stars = new BufferGeometry();
    const places = new Float32Array(n * 3);
    const from = new Float32Array(n * 3);
    const body = new Float32Array(n * 4);
    const state = new Float32Array(n * 4);
    nodes.forEach((node, i) => {
      places.set(this.at(i), i * 3);
      from.set([Math.hypot(ground.xs[i]!, ground.zs[i]!), Math.atan2(ground.zs[i]!, ground.xs[i]!), 0.3], i * 3);
      body.set([(0.47 + 1.15 * node.importance ** 4.5) * size, flux[i]!, TYPES.indexOf(node.type), this.regions.get(node.regionId)!], i * 4);
      state.set([1, 0, 1, 0], i * 4);
    });
    stars.setAttribute('position', new BufferAttribute(places, 3));
    stars.setAttribute('aFrom', new BufferAttribute(from, 3));
    stars.setAttribute('aBody', new BufferAttribute(body, 4));
    this.state = new BufferAttribute(state, 4).setUsage(DynamicDrawUsage);
    this.time = new BufferAttribute(new Float32Array(n), 1).setUsage(DynamicDrawUsage);
    stars.setAttribute('aState', this.state);
    stars.setAttribute('aTime', this.time);
    const colours = TYPES.map((type) => new Color(TEMPERATURE[type]));
    const white = new Color('#ffffff');
    const points = new Points(stars, new ShaderMaterial({ ...ADDING, uniforms: { ...this.uniforms, uTemperature: { value: colours }, uMark: { value: [white, ASKED, FAULT, white] } }, vertexShader: STARS, fragmentShader: STAR }));
    points.frustumCulled = false;

    // Every region keeps its own strongest links in sight, so that no arm outshines another only because its texts are alike.
    const { strengths, order: row } = rank(links, nodes);
    const line = clamp(fine ** -0.5, 0.6, 6);
    const pieces = order.few ? 72 : 44;
    this.rest = new Ribbons(row.length, pieces, 0, this.uniforms);
    this.slots = new Int32Array(row.length);
    const silk = colours.map((colour) => colour.clone().lerp(SILK, 0.6));
    row.forEach((l, k) => {
      const { a, b } = links.links[l]!;
      const v = strengths[l]!;
      const [p, q] = [nodes[a]!, nodes[b]!];
      this.slots[l] = k;
      this.rest.put(k, this.at(a), this.at(b), [0.035 * line * v ** (order.few ? 0.6 : 2.4), 0.7 + 0.35 * v, this.mode(a), this.bow(a, b)],
        silk[TYPES.indexOf(p.type)]!, silk[TYPES.indexOf(q.type)]!, [0, 0, 0, p.regionId === q.regionId ? this.regions.get(p.regionId)! : -1]);
    });
    const half = row.findIndex((l) => strengths[l]! < 0.5);
    this.quiet = order.few || half === -1 ? row.length : Math.min(half, QUIET_MAX);
    this.net = new Ribbons(NET_MAX, 72, 0.24, this.uniforms);

    const rig = this.hang();
    this.glow = new ShaderMaterial({
      ...ADDING, side: DoubleSide, vertexShader: GLOWS, fragmentShader: GLOW_LIGHT,
      uniforms: { ...this.uniforms, uMap: { value: gather(order, nodes, flux, colours) }, uStrength: { value: 1 }, uHeart: { value: clamp(fine ** 0.2, 0.35, 1) }, uFace: { value: 1 } },
    });
    const layers = new InstancedBufferGeometry();
    layers.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    layers.setIndex([0, 1, 2, 0, 2, 3]);
    layers.setAttribute('aLayer', new InstancedBufferAttribute(new Float32Array([-0.2, 0, 0.2, 9]), 1));
    layers.instanceCount = 4;
    const glow = new Mesh(layers, this.glow);
    glow.frustumCulled = false;
    [glow, rig.mesh, this.rest.mesh, this.net.mesh, points].forEach((object, k) => {
      object.renderOrder = k;
      this.sky.add(object);
    });

    const exposure = new ShaderMaterial({
      transparent: true, depthTest: false, depthWrite: false, blending: CustomBlending, blendSrc: OneFactor, blendDst: OneMinusSrcColorFactor,
      uniforms: { uLight: { value: this.light.texture } }, vertexShader: 'varying vec2 vU;void main(){vU=uv;gl_Position=vec4(position.xy,0.,1.);}', fragmentShader: EXPOSURE,
    });
    this.plate.add(new Mesh(new PlaneGeometry(2, 2), exposure));
    // Where light cannot be gathered finer than a screen shows it, the bright places are only a little flatter.
    this.light.texture.type = ['EXT_color_buffer_float', 'EXT_color_buffer_half_float'].some((name) => renderer.extensions.has(name)) ? HalfFloatType : UnsignedByteType;
  }

  private at(i: number): Three {
    const { radius, angle, height } = this.order;
    return [radius[i]!, angle[i]!, height[i]!];
  }

  /** Inside an island a link is a straight line; elsewhere it follows the arms. */
  private mode(a: number): number {
    return this.order.kind[a] === KIND.island ? 1 : 0;
  }

  private bow(a: number, b: number): number {
    return (this.chances[a]!(8) + this.chances[b]!(8) - 1) * 2;
  }

  /** The axis, and the ring where today begins. */
  private hang(): Ribbons {
    const { axis, today } = this.order;
    const rig = new Ribbons(32, 24, 0, { ...this.uniforms, uDim: { value: 1 } });
    let k = 0;
    const ring = (r: number, y: number, light: number, width: number) => {
      for (let i = 0; i < 8; i++) rig.put(k++, [r, (i * Math.PI) / 4, y], [r, ((i + 1) * Math.PI) / 4, y], [light, width, 2, 0], RIG, RIG, [0, 0, 1, -2]);
    };
    for (const side of [1, -1]) {
      rig.put(k++, [0, 0, 0], [0, 0, side * axis], [0.75, 1.3, 1, 0], new Color('#DCE6F6'), new Color('#66758C'), [0, 0, 1, -2]);
      ring(0.13, side * axis, 0.5, 1);
    }
    if (today !== null) ring(today, 0, 0.17, 0.8);
    rig.geometry.instanceCount = k;
    return rig;
  }

  /* ─── What is lit ──────────────────────────────────────────────────────── */

  show({ marks, dim, hidden, on, net }: Lit, now: number, still: boolean): void {
    const t = (now - this.began) / 1000;
    const state = this.state.array as Float32Array;
    const time = this.time.array as Float32Array;
    this.until = now + 700;
    for (let i = 0; i < time.length; i++) {
      // From wherever the last change had brought it.
      const q = 1 - (1 - clamp((t - time[i]!) / 0.5)) ** 3;
      const k = i * 4;
      const mark = marks.get(i);
      state[k] = state[k]! + (state[k + 2]! - state[k]!) * q;
      if (q > 0.5) state[k + 1] = state[k + 3]!;
      state[k + 2] = hidden.has(i) ? 0 : (mark?.gain ?? dim);
      state[k + 3] = MARKS.indexOf(mark && !hidden.has(i) ? mark.tone : 'none');
      time[i] = still ? -9 : t + (mark?.at ?? 0);
      if (mark?.at) this.until = Math.max(this.until, now + mark.at * 1000 + 1400);
    }
    this.state.needsUpdate = this.time.needsUpdate = true;

    this.dim = { from: still ? this.dimmed(dim, on, net) : this.dimNow(now), to: this.dimmed(dim, on, net), at: now };
    const run = this.rest.run.array as Float32Array;
    this.slots.forEach((slot, l) => (run[slot * 4 + 2] = on?.(l) ? 1.3 : 0));
    this.rest.run.needsUpdate = true;
    this.whole = on !== null;
    this.spark(net, now, t, still);
  }

  /** What is left of the quiet net. */
  private dimmed(dim: number, on: Lit['on'], net: Lit['net']): number {
    return dim === 1 ? 1 : on ? 0 : net.length > 0 ? 0.06 : 0.16;
  }

  private dimNow(now: number): number {
    return this.dim.from + (this.dim.to - this.dim.from) * smooth((now - this.dim.at) / 450, 0, 1);
  }

  private spark(net: readonly Impulse[], now: number, t: number, still: boolean): void {
    const { radius, angle } = this.order;
    const looks: Record<Impulse['rank'], readonly [Color, number, number]> = { direct: [ASKED, 1.05, 2.3], second: [FURTHER, 0.15, 0.8], third: [SILK, 0.03, 0.5], fault: [FAULT, 1.2, 2.2] };
    // Links that leave one star together run in lanes beside each other, in the order of where they go, so that they can be counted.
    const phase = (i: number) => angle[i]! - wind(radius[i]!);
    const leaving = new Map<number, Impulse[]>();
    for (const impulse of net) {
      if (impulse.rank !== 'direct' && impulse.rank !== 'fault') continue;
      const list = leaving.get(impulse.from);
      if (list) list.push(impulse);
      else leaving.set(impulse.from, [impulse]);
    }
    const lanes = new Map<Impulse, number>();
    for (const list of leaving.values()) {
      const turn = ({ from, to }: Impulse) => wrap(phase(to) - phase(from));
      list.sort((p, q) => turn(p) - turn(q)).forEach((impulse, k) => lanes.set(impulse, list.length > 2 ? (k / (list.length - 1)) * 2 - 1 : 0));
    }
    const drawn = net.slice(0, NET_MAX);
    drawn.forEach((impulse, k) => {
      const { from, to, rank: kind, at, takes } = impulse;
      const [colour, light, width] = looks[kind];
      this.net.put(k, this.at(from), this.at(to), [light, width, this.mode(from), lanes.get(impulse) ?? this.bow(Math.min(from, to), Math.max(from, to)) * 0.5], colour, colour, [t + at, still ? -1 : takes, -1, -1]);
      this.until = Math.max(this.until, now + (at + takes) * 1000 + 900);
    });
    this.net.geometry.instanceCount = drawn.length;
    this.net.changed();
  }

  /** The region under the pointer stands out from the others. */
  point(region: string | null): void {
    this.uniforms.uHover.value = region === null ? -1 : (this.regions.get(region) ?? -1);
  }

  /** Whether something is still on its way. The last picture is drawn after everything has arrived. */
  tick(now: number): boolean {
    const before = this.moving;
    this.moving = now < this.until;
    return this.moving || before;
  }

  resize(width: number, height: number, ratio: number): void {
    this.light.setSize(width * ratio, height * ratio);
    this.uniforms.uSize.value.set(width * ratio, height * ratio);
    this.uniforms.uDpr.value = ratio;
  }

  /**
   * Lays the galaxy over the picture that is there. `k` is how far the stars
   * have come from the relief, `distance` how far the eye is from what it looks
   * at, `zoom` how near that is against the whole, `face` 1 from straight above.
   */
  draw(camera: Camera, k: number, now: number, { distance, zoom, face }: { distance: number; zoom: number; face: number }): void {
    const { uniforms: u, renderer } = this;
    const dim = this.dimNow(now);
    u.uK.value = k;
    u.uNow.value = (now - this.began) / 1000;
    u.uDim.value = dim;
    u.uDist.value = distance;
    u.uZoom.value = zoom;
    this.glow.uniforms.uFace!.value = face;
    this.glow.uniforms.uStrength!.value = (0.3 + 0.7 * dim) * (u.uHover.value >= 0 ? 0.5 : 1);
    this.rest.geometry.instanceCount = zoom > 1.9 || this.whole ? this.slots.length : this.quiet;
    const kept_ = { colour: renderer.getClearColor(new Color()), alpha: renderer.getClearAlpha(), auto: renderer.autoClear };
    renderer.setRenderTarget(this.light);
    renderer.setClearColor('#000000', 1);
    renderer.autoClear = true;
    renderer.render(this.sky, camera);
    renderer.setRenderTarget(null);
    renderer.setClearColor(kept_.colour, kept_.alpha);
    renderer.autoClear = false;
    renderer.render(this.plate, this.front);
    renderer.autoClear = kept_.auto;
  }

  dispose(): void {
    (this.glow.uniforms.uMap!.value as DataTexture).dispose();
    this.light.dispose();
    for (const scene of [this.sky, this.plate]) {
      scene.traverse((object) => {
        if (!(object instanceof Mesh || object instanceof Points)) return;
        object.geometry.dispose();
        (object.material as ShaderMaterial).dispose();
      });
    }
  }
}

/** Every link's strength among those of its own region, and all of them strongest first. Links between two regions are a group of their own, a little quieter. */
function rank(links: Links, nodes: readonly MapNode[]): { strengths: Float32Array; order: number[] } {
  const groups = new Map<string, number[]>();
  // `links` has the contradictions first, then the strongest.
  const byStrength = links.links.map((_, l) => l).sort((p, q) => links.links[q]!.strength - links.links[p]!.strength);
  for (const l of byStrength) {
    const { a, b } = links.links[l]!;
    const region = nodes[a]!.regionId === nodes[b]!.regionId ? nodes[a]!.regionId : '';
    const group = groups.get(region);
    if (group) group.push(l);
    else groups.set(region, [l]);
  }
  const strengths = new Float32Array(links.links.length);
  for (const [region, group] of groups) group.forEach((l, k) => (strengths[l] = (1 - k / group.length) * (region === '' ? 0.62 : 1)));
  return { strengths, order: byStrength.sort((p, q) => strengths[q]! - strengths[p]!) };
}

/** The light of the stars that the eye cannot part any more, summed from the stars themselves: nothing is added. */
function gather({ xs, zs, kind, share }: Order, nodes: readonly MapNode[], flux: readonly number[], colours: readonly Color[]): DataTexture {
  const light = colours.map(() => new Float32Array(GLOW * GLOW));
  const cell = (2 * GLOW_HALF) / GLOW;
  nodes.forEach((node, i) => {
    if (kind[i]! > KIND.arm) return;
    const x = (xs[i]! + GLOW_HALF) / cell - 0.5;
    const y = (zs[i]! + GLOW_HALF) / cell - 0.5;
    const column = Math.floor(x);
    const row = Math.floor(y);
    const { r, g, b } = colours[TYPES.indexOf(node.type)]!;
    const f = (0.35 + flux[i]! * 0.5) * Math.min(3, 1 / Math.max(share, 1e-4));
    for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) {
      const part = f * (dx ? x - column : 1 - x + column) * (dy ? y - row : 1 - y + row);
      const at = (row + dy) * GLOW + column + dx;
      [r, g, b].forEach((v, c) => (light[c]![at]! += v * part));
    }
  });
  const pixels = new Uint16Array(GLOW * GLOW * 4).fill(DataUtils.toHalfFloat(1));
  light.forEach((channel, c) => {
    const [near, wide, far] = [2, 6, 17].map((radius) => blurred(blurred(blurred(channel, GLOW, radius), GLOW, radius), GLOW, radius)) as [Float32Array, Float32Array, Float32Array];
    for (let i = 0; i < channel.length; i++) pixels[i * 4 + c] = DataUtils.toHalfFloat(Math.max(0, near[i]! * 0.16 + wide[i]! * 0.5 + far[i]! * 0.55));
  });
  const texture = new DataTexture(pixels, GLOW, GLOW, RGBAFormat, HalfFloatType);
  texture.minFilter = texture.magFilter = LinearFilter;
  texture.needsUpdate = true;
  return texture;
}
