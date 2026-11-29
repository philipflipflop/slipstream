import * as THREE from 'three';

// For a given eye position a ray is a function of world direction alone.
// These six tangent planes keep the sampling directions fixed while the pilot
// pans, banks, changes FOV, or the renderer adjusts its drawing resolution.
// Two gutter texels continue each face for the cubic reconstruction filter.
const FACES = [
  [[1,0,0], [0,0,-1], [0,1,0]], [[-1,0,0], [0,0,1], [0,1,0]],
  [[0,1,0], [1,0,0], [0,0,-1]], [[0,-1,0], [1,0,0], [0,0,1]],
  [[0,0,1], [1,0,0], [0,1,0]], [[0,0,-1], [-1,0,0], [0,1,0]],
];
const TILES = 12;
// Near the horizon a small change in elevation traverses kilometres of cloud.
// Pack more side-face rows there. Keep the face edges at exactly ±1 and
// extend the same mapping into the gutters used by the reconstruction filter.
const HORIZON_SLOPE = 0.30;
const elevation = (v: number): number => v*(HORIZON_SLOPE+(1-HORIZON_SLOPE)*Math.abs(v));
export const WEATHER_ELEVATION = /* glsl */ `
  float weatherElevation(float v) { return v*(${HORIZON_SLOPE}+${1-HORIZON_SLOPE}*abs(v)); }
`;

export const WEATHER_UV = /* glsl */ `
  uniform float wxFaceSize;
  vec2 weatherUV(vec3 d) {
    vec3 a = abs(d);
    vec2 p, cell;
    bool side = true;
    if (a.x >= a.y && a.x >= a.z) {
      p = vec2(d.x >= 0.0 ? -d.z : d.z, d.y) / a.x;
      cell = d.x >= 0.0 ? vec2(0,0) : vec2(1,0);
    } else if (a.y >= a.z) {
      side = false;
      p = vec2(d.x, d.y >= 0.0 ? -d.z : d.z) / a.y;
      cell = d.y >= 0.0 ? vec2(2,0) : vec2(0,1);
    } else {
      p = vec2(d.z >= 0.0 ? d.x : -d.x, d.y) / a.z;
      cell = d.z >= 0.0 ? vec2(1,1) : vec2(2,1);
    }
    if (side) {
      p.y = 2.0*p.y/(${HORIZON_SLOPE}+sqrt(${HORIZON_SLOPE**2}+${4*(1-HORIZON_SLOPE)}*abs(p.y)));
    }
    float stride = wxFaceSize + 4.0;
    return (cell + ((p*0.5+0.5)*wxFaceSize+2.0)/stride) / vec2(3,2);
  }
  // Cubic B-spline reconstructed by four hardware bilinear fetches. Use the
  // same positive weights for extinction, premultiplied light and hit depths.
  struct WeatherFilter { vec2 lo; vec2 hi; vec2 weight; };
  WeatherFilter weatherFilter(vec2 uv) {
    vec2 size=vec2(3,2)*(wxFaceSize+4.0);
    vec2 p=uv*size-0.5, f=fract(p), g=1.0-f;
    vec2 a=g*g*g/6.0, b=(4.0+f*f*(3.0*f-6.0))/6.0;
    vec2 d=f*f*f/6.0, hi=1.0-a-b;
    vec2 centre=floor(p)+0.5;
    return WeatherFilter((centre-1.0+b/(a+b))/size,(centre+1.0+d/hi)/size,hi);
  }
  vec4 weatherSample(sampler2D field,WeatherFilter f) {
    vec4 lower=mix(texture2D(field,f.lo),texture2D(field,vec2(f.hi.x,f.lo.y)),f.weight.x);
    vec4 upper=mix(texture2D(field,vec2(f.lo.x,f.hi.y)),texture2D(field,f.hi),f.weight.x);
    return mix(lower,upper,f.weight.y);
  }
`;

export class WeatherAtlas {
  readonly geometry = new THREE.BufferGeometry();
  private frustum = new THREE.Frustum();
  private projection = new THREE.Matrix4();
  private indices = new THREE.BufferAttribute(new Uint16Array(6*6*TILES*TILES),1)
    .setUsage(THREE.DynamicDrawUsage);
  private faceSize = 0;
  private bounds = new Float64Array(12);
  private rows = new Int16Array(6*TILES*2).fill(-1);

  constructor() { this.geometry.setIndex(this.indices); }

  private rebuild(size: number): void {
    const positions: number[] = [], rays: number[] = [];
    for (const [face,[normal,right,up]] of FACES.entries()) {
      for (let j=0; j<=TILES; j++) for (let i=0; i<=TILES; i++) {
        const u = (2*i/TILES-1)*(1+4/size), v = (2*j/TILES-1)*(1+4/size);
        positions.push(2*(face%3 + i/TILES)/3-1, Math.floor(face/3)+j/TILES-1, 0);
        for (let k=0; k<3; k++) rays.push(normal[k]+u*right[k]+v*up[k]);
        rays.push(up[1]);
      }
    }
    // Reuse the GPU buffers when the quality setting changes.
    if (!this.faceSize) {
      this.geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
      this.geometry.setAttribute('weatherDirection',new THREE.Float32BufferAttribute(rays,4));
    } else {
      const direction = this.geometry.getAttribute('weatherDirection') as THREE.BufferAttribute;
      direction.copyArray(rays);
      direction.needsUpdate = true;
    }
    this.faceSize = size;
  }

  select(camera: THREE.PerspectiveCamera, size: number): void {
    if (size !== this.faceSize) this.rebuild(size);
    this.projection.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse);
    const planes = this.frustum.setFromProjectionMatrix(this.projection).planes;
    const half = (1+4/size)/TILES;
    const indices = this.indices.array;
    let changed = false;
    for (let face=0; face<FACES.length; face++) {
      const [normal,right,up] = FACES[face];
      // Project the four side planes into this face once. A tile is visible
      // if its furthest corner lies inside each half-space (conservative).
      for (let k=0; k<4; k++) {
        const n = planes[k].normal;
        const du = n.x*right[0]+n.y*right[1]+n.z*right[2];
        const dv = n.x*up[0]+n.y*up[1]+n.z*up[2];
        this.bounds[3*k] = n.x*normal[0]+n.y*normal[1]+n.z*normal[2]
          + (half+6/size)*Math.abs(du) + (1-TILES)*half*du;
        this.bounds[3*k+1] = 2*half*du;
        this.bounds[3*k+2] = dv;
      }
      for (let j=0; j<TILES; j++) {
        const v = (2*j+1-TILES)*half;
        const v0 = v-half-6/size, v1 = v+half+6/size;
        const low = up[1] ? elevation(v0) : v0, high = up[1] ? elevation(v1) : v1;
        let left = 0, rightEdge = TILES-1;
        for (let k=0; k<12; k+=3) {
          const dv = this.bounds[k+2];
          const edge = this.bounds[k] + (dv>0 ? high : low)*dv, step = this.bounds[k+1];
          if (Math.abs(step)<1e-10) { if (edge<0) rightEdge=-1; }
          else if (step>0) left = Math.max(left,Math.ceil(-edge/step));
          else rightEdge = Math.min(rightEdge,Math.floor(-edge/step));
        }
        const row = 2*(face*TILES+j);
        if (left>rightEdge) { left=0; rightEdge=-1; }
        if (this.rows[row]!==left || this.rows[row+1]!==rightEdge) {
          this.rows[row]=left; this.rows[row+1]=rightEdge; changed=true;
        }
      }
    }
    if (!changed) return;
    let count = 0;
    for (let row=0; row<6*TILES; row++) {
      const base = Math.floor(row/TILES)*(TILES+1)**2+(row%TILES)*(TILES+1);
      for (let i=this.rows[2*row]; i<=this.rows[2*row+1]; i++) {
        const a = base+i, b = a+TILES+1;
        indices[count++]=a; indices[count++]=a+1; indices[count++]=b;
        indices[count++]=a+1; indices[count++]=b+1; indices[count++]=b;
      }
    }
    this.indices.clearUpdateRanges();
    if (count) this.indices.addUpdateRange(0,count);
    this.indices.needsUpdate = true;
    this.geometry.setDrawRange(0,count);
  }
}
