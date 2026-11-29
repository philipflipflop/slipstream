import { makeRng, smoothstep } from '../core/math';

// Four independent, smoothly interpolated random fields. Differently rotated
// scales share these bytes in the CPU weather queries and the WebGL sampler.
export const AIR_SIZE = 128;
export const FOG_PHASE = [12,61] as const;
export const SHOWER_PHASE = [0,8] as const;
const rng = makeRng(719);
export const airBytes = Uint8Array.from({length: AIR_SIZE*AIR_SIZE*4}, () => Math.floor(256*rng()));

function noise(x: number, z: number, channel: number): number {
  const ix = Math.floor(x), iz = Math.floor(z), mask = AIR_SIZE-1;
  const dx = x-ix, dz = z-iz, u = dx*dx*(3-2*dx), v = dz*dz*(3-2*dz);
  const a = 4*((iz&mask)*AIR_SIZE+(ix&mask))+channel;
  const b = 4*((iz&mask)*AIR_SIZE+((ix+1)&mask))+channel;
  const c = 4*(((iz+1)&mask)*AIR_SIZE+(ix&mask))+channel;
  const d = 4*(((iz+1)&mask)*AIR_SIZE+((ix+1)&mask))+channel;
  return ((1-v)*(airBytes[a]+u*(airBytes[b]-airBytes[a]))+v*(airBytes[c]+u*(airBytes[d]-airBytes[c])))/255;
}

export interface WeatherDomain { x:number; z:number; region:number }
export function weatherDomain(x: number,z: number,out: WeatherDomain): WeatherDomain {
  const a=(0.8*x+0.6*z)/15100, b=(-0.6*x+0.8*z)/15100;
  const c=(0.39*x-0.92*z)/6800, d=(0.92*x+0.39*z)/6800;
  out.x=x+8600*(noise(a,b,0)-0.5)+1500*(noise(c,d,2)-0.5);
  out.z=z+8600*(noise(a,b,1)-0.5)+1500*(noise(c,d,0)-0.5);
  out.region=0.65*noise(a,b,2)+0.35*noise(c,d,1);
  return out;
}

const domain: WeatherDomain = {x:0,z:0,region:0};
export function fogBank(x:number,z:number,moisture:number,out:{bank:number;top:number}): void {
  const p=weatherDomain(x,z,domain);
  const a=noise((0.86*p.x+0.51*p.z)/4400+FOG_PHASE[0],(-0.51*p.x+0.86*p.z)/3700+FOG_PHASE[1],0);
  const b=noise((0.42*p.x-0.91*p.z)/1730,(0.91*p.x+0.42*p.z)/1900,2);
  out.bank=smoothstep(0.31,0.66,0.67*a+0.33*b+(moisture-0.35)*0.28);
  out.top=40+(110+36*b)*out.bank+50*moisture;
}

export function showerAt(x:number,z:number): number {
  const p=weatherDomain(x,z,domain);
  const u=0.88*p.x+0.48*p.z, v=-0.48*p.x+0.88*p.z;
  const broad=noise(u/4900+SHOWER_PHASE[0],v/2800+SHOWER_PHASE[1],3);
  const cell=noise((u+0.38*v)/2100,(v-0.38*u)/1460,0);
  return smoothstep(0.46,0.64,0.62*broad+0.38*cell);
}

export const AIR_GLSL = /* glsl */ `
  uniform sampler2D wxAir;
  vec4 airNoise(vec2 p) {
    // Hardware bilinear weights can have only eight fractional bits. On
    // a 15 km lattice one weight step moved an entire cloud by metres.
    ivec2 cell=ivec2(floor(p)), mask=ivec2(${AIR_SIZE-1});
    vec2 f=fract(p); f=f*f*(3.0-2.0*f);
    vec4 a=texelFetch(wxAir,cell & mask,0);
    vec4 b=texelFetch(wxAir,(cell+ivec2(1,0)) & mask,0);
    vec4 c=texelFetch(wxAir,(cell+ivec2(0,1)) & mask,0);
    vec4 d=texelFetch(wxAir,(cell+ivec2(1,1)) & mask,0);
    return mix(mix(a,b,f.x),mix(c,d,f.x),f.y);
  }
  vec3 weatherDomain(vec2 p) {
    vec4 a=airNoise(mat2(0.8,-0.6,0.6,0.8)*p/15100.0);
    vec4 b=airNoise(mat2(0.39,0.92,-0.92,0.39)*p/6800.0);
    return vec3(p+8600.0*(a.rg-0.5)+1500.0*(b.br-0.5),0.65*a.b+0.35*b.g);
  }
`;
