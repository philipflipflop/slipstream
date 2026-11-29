import { clamp, smoothstep, makeRng } from '../core/math';
import { fogBank, showerAt, weatherDomain } from './weatherPattern';

/**
 * Weather presets and the cloud-layer maths. Pure — no three.js/DOM — so the
 * rules (what you can see from where) run in the Node test harness.
 *
 * A weather is: an optional CLOUD DECK between two altitudes with a
 * coverage fraction, a visibility beneath it, rain, a wind range and a
 * turbulence level. The deck is a real layer: below it the light is grey
 * and the visibility is the weather's; inside it you see a wingspan or two;
 * above it the sun is out over an undercast. That is what gives the ILS a
 * job — in RAIN the runway appears at ~1,000 ft, in FOG at the flare.
 */

export type WeatherId = 'clear' | 'fair' | 'broken' | 'overcast' | 'rain' | 'fog';

export interface CloudDeck {
  cumulus?: boolean;
  /** m above sea level */
  base: number;
  top: number;
  /** fraction of the sky covered, 0..1 */
  cover: number;
  /** relief of the top, m: how far its valleys sit below `top` */
  relief: number;
  /** embedded cumulus rising ABOVE `top`, m (0 = none) */
  towers: number;
  /** ragged base, m: the general base sits this far above `base`, scud hangs down to it */
  ragged: number;
  /** thickness of the diffuse edge, m — cloud does not start at a surface */
  soft: number;
  /** 0 = long smooth swells … 1 = all small lumps */
  lumpy: number;
}

export interface WeatherPreset {
  id: WeatherId;
  name: string;
  desc: string;
  deck: CloudDeck | null;
  /** visibility beneath the deck, m (Infinity = whatever the day gives) */
  vis: number;
  /** visibility inside cloud, m */
  cloudVis: number;
  rain: number;
  /** surface wind range, kt */
  wind: [number, number];
  turb: number;
  /** beneath the deck: sunlight × this … */
  light: number;
  /** … and the sky this far toward grey */
  grey: number;
}

export const WEATHERS: WeatherPreset[] = [
  {
    id: 'clear', name: 'Clear', desc: 'Not a cloud; light airs',
    deck: null, vis: Infinity, cloudVis: 300, rain: 0, wind: [0, 7], turb: 0.3, light: 1, grey: 0,
  },
  {
    id: 'fair', name: 'Fair', desc: 'Scattered cumulus, a breeze',
    deck: { base: 960, top: 1480, cover: 0.28, relief: 275, towers: 820, ragged: 35, soft: 65, lumpy: 0.56, cumulus: true },
    vis: Infinity, cloudVis: 300, rain: 0, wind: [3, 15], turb: 0.45, light: 1, grey: 0,
  },
  {
    id: 'broken', name: 'Broken', desc: 'A broken layer at 4,300 ft — fly over, under or through',
    deck: { base: 1300, top: 1750, cover: 0.55, relief: 170, towers: 230, ragged: 60, soft: 45, lumpy: 0.3 },
    vis: 32000, cloudVis: 260, rain: 0, wind: [5, 18], turb: 0.55, light: 0.8, grey: 0.3,
  },
  {
    id: 'overcast', name: 'Overcast', desc: 'Solid deck from 2,100 ft; sunshine on top at 5,000',
    deck: { base: 650, top: 1500, cover: 1, relief: 220, towers: 95, ragged: 70, soft: 75, lumpy: 0.16 },
    vis: 12000, cloudVis: 240, rain: 0, wind: [5, 16], turb: 0.5, light: 0.42, grey: 0.85,
  },
  {
    id: 'rain', name: 'Rain', desc: 'A low ceiling with moving showers, gusts and 4.5 km visibility in heavy rain',
    deck: { base: 380, top: 2300, cover: 1, relief: 660, towers: 520, ragged: 310, soft: 110, lumpy: 0.17 },
    vis: 4500, cloudVis: 220, rain: 1, wind: [10, 24], turb: 0.8, light: 0.3, grey: 1,
  },
  {
    id: 'fog', name: 'Fog', desc: 'Valley and coastal banks, about 700 m visibility in dense fog',
    deck: { base: -400, top: 190, cover: 1, relief: 75, towers: 0, ragged: 0, soft: 50, lumpy: 0.2 },
    vis: 700, cloudVis: 700, rain: 0, wind: [0, 5], turb: 0.15, light: 0.6, grey: 0.9,
  },
];

export const weatherById = (id: string | null | undefined): WeatherPreset =>
  WEATHERS.find((w) => w.id === id) ?? WEATHERS[1];

/** 1 beneath the deck … 0 above it: whose light and visibility apply. */
export function beneath(deck: CloudDeck | null, y: number): number {
  if (!deck) return 0;
  return 1 - smoothstep(deck.base, deck.top, y);
}

/* ---------------------------------------------------------------- fields ---- */

export const FIELD_N = 512;
/** one tile of a field, m (the lookups warp and rotate it — see deckSurfaces) */
export const FIELD_TILE = 26000;

/**
 * The coverage field of a broken layer: tileable fractal noise,
 * histogram-equalised so a threshold of (1 − cover) leaves exactly `cover`
 * of the sky cloudy. The renderer uploads the same numbers as a texture and
 * the sim samples them — where the picture shows a gap, there IS a gap.
 */
export function makeCoverField(seed = 7): Float32Array {
  return noiseField(seed, false);
}

/**
 * Tileable fractal GRADIENT noise as ranks 0..1. `billow` folds each octave
 * (|v|): rounded domes parted by narrow creases — the lumps of a cloud top —
 * and the ranks are then shaped so most of the area is dome.
 *
 * Why not the value noise this started as: value noise is blocky along its
 * lattice, and at 256² in 8 bits every texel edge was a crease and every
 * byte a 1 m terrace — under lighting the tops read as "constructed from
 * faintly noticeable squares and lines" (playtest). Hence gradient noise on
 * two lattices half a cell apart (no feature is pinned to a grid point),
 * 512², floats.
 */
function noiseField(seed: number, billow: boolean): Float32Array {
  const N = FIELD_N;
  const f = new Float32Array(N * N);
  const oct = new Float32Array(N * N);
  let s = seed >>> 0;
  const rnd = (): number => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let amp = 1;
  for (let cells = 4; cells <= 64; cells *= 2) {
    oct.fill(0);
    for (let lattice = 0; lattice < 2; lattice++) {
      const gx = new Float32Array(cells * cells);
      const gy = new Float32Array(cells * cells);
      for (let i = 0; i < gx.length; i++) {
        const a = rnd() * Math.PI * 2;
        gx[i] = Math.cos(a);
        gy[i] = Math.sin(a);
      }
      const shift = lattice * 0.5;
      for (let y = 0; y < N; y++) {
        const fy = (y / N) * cells + shift;
        const y0 = Math.floor(fy);
        const ty = fy - y0;
        const sy = ty * ty * ty * (ty * (ty * 6 - 15) + 10);
        const r0 = (y0 % cells) * cells;
        const r1 = ((y0 + 1) % cells) * cells;
        const o = y * N;
        for (let x = 0; x < N; x++) {
          const fx = (x / N) * cells + shift;
          const x0 = Math.floor(fx);
          const tx = fx - x0;
          const sx = tx * tx * tx * (tx * (tx * 6 - 15) + 10);
          const c0 = x0 % cells;
          const c1 = (x0 + 1) % cells;
          const n00 = gx[r0 + c0] * tx + gy[r0 + c0] * ty;
          const n10 = gx[r0 + c1] * (tx - 1) + gy[r0 + c1] * ty;
          const n01 = gx[r1 + c0] * tx + gy[r1 + c0] * (ty - 1);
          const n11 = gx[r1 + c1] * (tx - 1) + gy[r1 + c1] * (ty - 1);
          const a = n00 + (n10 - n00) * sx;
          const b = n01 + (n11 - n01) * sx;
          oct[o + x] += a + (b - a) * sy;
        }
      }
    }
    // folded AFTER the two lattices are summed: the creases follow the zero
    // line of the sum, which no lattice point pins
    if (billow) for (let i = 0; i < f.length; i++) f[i] += amp * Math.abs(oct[i]);
    else for (let i = 0; i < f.length; i++) f[i] += amp * oct[i];
    amp *= 0.5;
  }
  // equalise: value → its rank (native sort of a copy, then a search each)
  const sorted = Float32Array.from(f).sort();
  const n = sorted.length;
  for (let i = 0; i < n; i++) {
    const v = f[i];
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] < v) lo = mid + 1;
      else hi = mid;
    }
    const u = lo / n;
    f[i] = billow ? 1 - (1 - u) * (1 - u) : u;
  }
  return f;
}

/** Bilinear sample of a field at world (x, z), 0..1 — matches the GPU's
 *  LINEAR + REPEAT lookup of the same numbers. */
export function sampleField(data: Float32Array, x: number, z: number): number {
  const N = FIELD_N;
  const u = (x / FIELD_TILE) * N - 0.5;
  const v = (z / FIELD_TILE) * N - 0.5;
  const x0 = Math.floor(u);
  const y0 = Math.floor(v);
  const tx = u - x0;
  const ty = v - y0;
  const w = (i: number): number => ((i % N) + N) % N;
  const a = data[w(y0) * N + w(x0)];
  const b = data[w(y0) * N + w(x0 + 1)];
  const c = data[w(y0 + 1) * N + w(x0)];
  const d = data[w(y0 + 1) * N + w(x0 + 1)];
  return a + (b - a) * tx + (c - a) * ty + (a - b - c + d) * tx * ty;
}

/** half-width of the soft cloud edge in field units */
export const COVER_EDGE = 0.07;

/** 0..1 cloud at a point of the layer for a coverage fraction: 1 inside a
 *  cloud, 0 in a gap. A solid deck (cover ≥ 0.99) is 1 everywhere. */
export function coverAt(data: Float32Array, x: number, z: number, cover: number): number {
  if (cover >= 0.99) return 1;
  const th = 1 - cover;
  return smoothstep(th - COVER_EDGE, th + COVER_EDGE, sampleField(data, x, z));
}

/* ---------------------------------------------------------- the shape ---- */

/**
 * A cloud layer is not two planes. Its TOP undulates (`relief`), with
 * cumulus embedded in it here and there rising above the rest (`towers`);
 * its BASE is ragged (`ragged`); a broken layer is lens-shaped bodies, thick
 * in the middle and closing to nothing at their edges; and none of it has a
 * surface — the cloud thickens over `soft` metres. What the WMO atlas says
 * of a rain layer seen from above: "diffuse and fairly smooth … sometimes
 * flat, undulated or fleecy", with cumulus that "may rise above its upper
 * surface", and ragged scud (pannus) beneath.
 *
 * Three fields drive it, and the renderer uploads the SAME numbers as one
 * texture (R, G, B) and evaluates the SAME formula per pixel (clouds.ts —
 * keep the two in step): what you see is what the aircraft flies through.
 *
 * The source fields span 26 km. Two differently oriented regional noise
 * scales displace them and control tower development. The small lumps and
 * scud also have their own rotation and wavelength.
 */
export interface CloudFields {
  /** Coverage and scud in layer clouds, lower envelope in Fair. */
  cover: Float32Array;
  /** Billow field in layer clouds, upper envelope in Fair. */
  lump: Float32Array;
  /** where the embedded cumulus stands */
  tower: Float32Array;
}

export function makeCloudFields(): CloudFields {
  return { cover: makeCoverField(), lump: noiseField(19, true), tower: noiseField(31, false) };
}

/** second lookup: small lumps and scud (cells 55–900 m), turned 34° */
export const DETAIL_SCALE = 7.3;
export const DETAIL_OFF: [number, number] = [0.21, 0.67];
export const DETAIL_COS = Math.cos(0.6);
export const DETAIL_SIN = Math.sin(0.6);
/** mean drop of the top below `top`, in reliefs; mean lift of the base, in `ragged`s */
export const MEAN_TOP = 0.233;
export const MEAN_BASE = 0.475;
/** sunlight reaches about this far down into the top, m */
export const CLOUD_ABSORB = 260;

export interface DeckSurfaces {
  /** top and base of the cloud at this point (top < base: no cloud here) */
  yt: number;
  yb: number;
}

const domain = {x:0,z:0,region:0};
const _surf: DeckSurfaces = { yt: 0, yb: 0 };

/** Top and base of the layer at world (x, z). */
export function deckSurfaces(deck: CloudDeck, f: CloudFields, x: number, z: number, out: DeckSurfaces = _surf): DeckSurfaces {
  const T = FIELD_TILE;
  const {x:wx,z:wz,region:reg} = weatherDomain(x,z,domain);
  if (deck.cumulus) {
    const strength = 0.65+0.55*reg;
    out.yt = FAIR_MID + 1000*sampleField(f.lump,wx,wz)*strength;
    out.yb = FAIR_MID + 1000*sampleField(f.cover,wx,wz);
    return out;
  }
  const big = sampleField(f.lump, wx, wz);
  const tow = sampleField(f.tower, wx, wz);
  const dx = (wx * DETAIL_COS - wz * DETAIL_SIN) * DETAIL_SCALE + DETAIL_OFF[0] * T;
  const dz = (wx * DETAIL_SIN + wz * DETAIL_COS) * DETAIL_SCALE + DETAIL_OFF[1] * T;
  const det = sampleField(f.lump, dx, dz);
  const scud = sampleField(f.cover, dx, dz);
  const h = big + (det - big) * deck.lumpy;
  const tw = smoothstep(0.62, 0.97, tow) * smoothstep(0.35, 0.65, reg) * (0.7 + 0.3 * big);
  const relief = deck.cover >= 0.99 ? 0.72 + 0.28*reg : 0.4 + 0.6*reg;
  let yt = deck.top - deck.relief * relief * (1 - h) + deck.towers * tw;
  let yb = deck.base + deck.ragged * smoothstep(0.25, 0.8, scud);
  if (deck.cover < 0.99) {
    const th = 1 - deck.cover;
    const cov = smoothstep(th - COVER_EDGE, th + COVER_EDGE, sampleField(f.cover, wx, wz));
    const mid = 0.5 * (deck.base + deck.top);
    if (cov < 0.002) {
      yt = mid - 1;
      yb = mid + 1;
    } else {
      const e = cov * (2 - cov);
      yt = mid + (yt - mid) * e;
      yb = mid - (mid - yb) * e;
    }
  }
  out.yt = yt;
  out.yb = yb;
  return out;
}

/** Cloud at a point, 0..1: 0 in clear air, 1 once `soft` metres inside. */
export function deckDensity(deck: CloudDeck | null, f: CloudFields, x: number, y: number, z: number): number {
  if (!deck || y > deck.top + deck.towers || y < deck.base) return 0;
  const s = deckSurfaces(deck, f, x, z);
  return smoothstep(0, deck.soft, Math.min(s.yt - y, y - s.yb));
}

// A horizontal cross-section of each thermal is the union of its puffs. Stamp
// their rounded upper and lower envelopes once. Centres are continuous random
// positions, including across the tile seam. Multiple thermals can grow in a
// group, while whole areas between the groups can remain clear.
export const FAIR_MID = 1160;
export function makeCumulusFields(): CloudFields {
  const n = FIELD_N, step = FIELD_TILE/n, mask = n-1, rng = makeRng(1884);
  const top = new Float32Array(n*n).fill(-0.15);
  const base = new Float32Array(n*n).fill(0.15);
  for (let group=0; group<93; group++) {
    const gx=rng()*FIELD_TILE, gz=rng()*FIELD_TILE;
    const scale=600+2100*rng(), count=1+Math.floor(4*rng()*rng());
    for (let j=0;j<count;j++) {
      const direction=2*Math.PI*rng(), offset=j ? scale*Math.sqrt(rng()) : 0;
      const cx=gx+offset*Math.cos(direction), cz=gz+offset*Math.sin(direction);
      const radius=380+620*rng(), rise=330+600*rng()**1.65;
      const floor=966+100*rng(), lobes=4+Math.floor(5*rng());
      for (let k=0;k<lobes;k++) {
        const angle=rng()*2*Math.PI, radial=k ? Math.sqrt(rng()) : 0;
        const px=cx+radius*radial*Math.cos(angle), pz=cz+0.85*radius*radial*Math.sin(angle);
        const rx=radius*(0.39+0.39*rng()), rz=rx*(0.75+0.45*rng());
        const height=rise*(1-0.52*radial)*(0.78+0.30*rng());
        const centreY=floor+0.40*height;
        for (let z=Math.floor((pz-rz)/step);z<=Math.ceil((pz+rz)/step);z++) {
          for (let x=Math.floor((px-rx)/step);x<=Math.ceil((px+rx)/step);x++) {
            const r2=(((x+0.5)*step-px)/rx)**2+(((z+0.5)*step-pz)/rz)**2;
            if (r2>=1) continue;
            const cap=Math.sqrt(1-r2), i=(z&mask)*n+(x&mask);
            top[i]=Math.max(top[i],(centreY+0.64*height*cap-FAIR_MID)/1000);
            base[i]=Math.min(base[i],(Math.max(floor,centreY-0.48*height*cap)-FAIR_MID)/1000);
          }
        }
      }
    }
  }
  return {cover:base,lump:top,tower:new Float32Array(n*n)};
}

/** Optical depth at the preset visibility leaves 5% of the original contrast. */
export const VIS_EXTINCTION = -Math.log(0.05);
export const FOG_CELL = 800;
export const FOG_CEILING = 240;

/** Sampled on a fixed lattice. Sheltered depressions retain moisture and the
 * coast supplies it. Ridges protrude through the top of the inversion. */
export function terrainMoisture(x: number, z: number, height: (x: number, z: number) => number): number {
  const surface = (sx: number,sz: number) => Math.max(0,height(sx,sz));
  const h = surface(x,z);
  const neighbours = (surface(x-1600,z) + surface(x+1600,z) +
    surface(x,z-1600) + surface(x,z+1600)) * 0.25;
  return clamp(0.65 * (1 - smoothstep(5, 110, h)) + 0.6 * smoothstep(0, 110, neighbours - h), 0, 1);
}

/** Interpolate the same byte-quantised lattice that the renderer uploads. */
export function moistureAt(x: number, z: number, sample: (ix: number, iz: number) => number): number {
  const gx = x / FOG_CELL, gz = z / FOG_CELL;
  const ix = Math.floor(gx), iz = Math.floor(gz);
  const fx = gx - ix, fz = gz - iz;
  const a = sample(ix, iz) * (1 - fx) + sample(ix + 1, iz) * fx;
  const b = sample(ix, iz + 1) * (1 - fx) + sample(ix + 1, iz + 1) * fx;
  return (a + (b - a) * fz) / 255;
}

/** x,z are coordinates in the drifting air mass, moisture stays with the land.
 * The same profiles are used by the surface and sky shaders in clouds.ts. */
export function fogDensity(x: number, y: number, z: number, moisture: number): number {
  fogBank(x,z,moisture,bankProfile);
  return bankProfile.bank*(1-smoothstep(bankProfile.top-55,bankProfile.top,y));
}
const bankProfile={bank:0,top:0};
export const rainFootprint = showerAt;

export interface WindSample { x: number; y: number; z: number }

/** Fractional reduction behind a ridge in the incoming surface wind. */
export function windShelter(x: number, z: number, vx: number, vz: number, height: (x: number, z: number) => number): number {
  const speed = Math.hypot(vx, vz);
  if (speed < 0.01) return 0;
  const dx = vx / speed, dz = vz / speed;
  const ridge = Math.max(height(x - dx * 650, z - dz * 650), height(x - dx * 1400, z - dz * 1400));
  return 0.35 * smoothstep(12, 150, ridge - Math.max(0, height(x, z)));
}

/** A surface observation anchors the profile. Air above the friction layer
 * accelerates and veers. Vertical gusts peak in and around shower cells. */
export function sampleWind(wx: WeatherPreset, vx: number, vz: number, agl: number,
  x: number, z: number, time: number, out: WindSample, shelter = 0,
  wet = wx.rain * rainFootprint(x, z) * (1 - smoothstep(1900, 2500, agl))): void {
  const shear = smoothstep(0, 850, agl);
  const gust = Math.sin(x * 0.003 + z * 0.0017 + time * 0.43) *
    Math.cos(z * 0.0021 - time * 0.19);
  const lift = smoothstep(2, 100, agl);
  const scale = 1 - shelter * (1 - shear) + 0.32 * shear + lift * gust * (0.045 + 0.12 * wet);
  out.x = vx * scale - vz * shear * 0.12;
  out.z = vz * scale + vx * shear * 0.12;
  out.y = lift * (0.18 * wx.turb + 2.1 * wet) * gust;
}

export function weatherOffset(seed: number): [number, number] {
  const rng = makeRng(seed);
  return [(rng() - 0.5) * FIELD_TILE, (rng() - 0.5) * FIELD_TILE];
}
