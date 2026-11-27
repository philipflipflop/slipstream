/** Surface-bounded atmospheric transport, cloud fields and local rain streaks. */
import * as THREE from 'three';
import { makeRng } from '../core/math';
import {
  WeatherPreset, CloudFields, makeCloudFields, deckDensity, deckSurfaces, fogDensity, rainFootprint,
  moistureAt, terrainMoisture, CUMULUS_CELL, CUMULUS_LOBES, cumulusDistance, FOG_CELL,
  VIS_EXTINCTION, SHOWER_TILE, weatherOffset, FIELD_N, FIELD_TILE, COVER_EDGE,
  DETAIL_SCALE, DETAIL_OFF, DETAIL_COS, DETAIL_SIN, WARP, REGION, MEAN_TOP, MEAN_BASE, CLOUD_ABSORB,
} from './weather';

const f1 = (v: number): string => v.toFixed(4);
const fe = (v: number): string => v.toExponential(8);

const FIELD_GLSL = /* glsl */ `
  uniform vec4 wxGrid;
  uniform sampler2D wxTerrain;
  uniform float wxRainSigma;
  const float wxCell = ${f1(FOG_CELL)};
  uniform sampler2D wxField;  // R coverage, G lumps, B towers
  uniform vec2 wxDrift;
  uniform vec4 wxDeck;        // base, top, cover, extinction per m
  uniform vec4 wxShape;       // relief, towers, ragged, soft
  uniform vec2 wxMean;        // mean top, mean base
  uniform vec3 wxThick;       // thinnest the layer gets, 1 / its range, 1 / ragged
  uniform float wxLumpy;
  uniform float wxFlat;       // range at which the relief has relaxed, m
  uniform float wxSlope;      // steepest surface the clear-air step allows for
  uniform vec3 wxLit;         // cloud in sunlight
  uniform vec3 wxShade;       // cloud from beneath
  uniform vec3 wxSunDir;
  uniform vec3 wxFogColor;
  uniform float wxFogNear;
  uniform float wxFogFar;
  uniform float wxPixelAngle;
  uniform int wxBudget;

  const float INV_TILE = ${fe(1 / FIELD_TILE)};
  const float TEXEL = ${f1(FIELD_TILE / FIELD_N)};
  const float EDGE = ${f1(COVER_EDGE)};
  const float INV_ABSORB = ${fe(1 / CLOUD_ABSORB)};
  const mat2 DROT = mat2(${f1(DETAIL_COS * DETAIL_SCALE)}, ${f1(DETAIL_SIN * DETAIL_SCALE)}, ${f1(-DETAIL_SIN * DETAIL_SCALE)}, ${f1(DETAIL_COS * DETAIL_SCALE)});

  // weather.deckSurfaces, per pixel. fl = how far the geometry has relaxed
  // onto the mean surfaces; ht = the top with its full relief (lighting).
  // py: the height being tested. One lookup bounds the layer; the detail
  // lookup is only made when py is close enough for it to matter — in
  // clear air the bound is returned (yt high, yb low: clearance is safe).
  void surf(in vec2 xz, in float lod, in float fl, in float py, out float yt, out float yb, out float ht, out float gap) {
    vec2 q = xz + wxDrift;
    float reg = clamp(0.5
      + ${f1(REGION[0][0])} * sin(q.x * ${fe(REGION[0][1])} + q.y * ${fe(REGION[0][2])} + ${f1(REGION[0][3])})
      + ${f1(REGION[1][0])} * sin(q.x * ${fe(REGION[1][1])} + q.y * ${fe(REGION[1][2])} + ${f1(REGION[1][3])})
      + ${f1(REGION[2][0])} * sin(q.x * ${fe(REGION[2][1])} + q.y * ${fe(REGION[2][2])} + ${f1(REGION[2][3])}), 0.0, 1.0);
    vec2 uv = (q + vec2(
      ${f1(WARP[0][0])} * sin(q.y * ${fe(WARP[0][1])} + ${f1(WARP[0][2])}) + ${f1(WARP[1][0])} * sin((q.x + q.y) * ${fe(WARP[1][1])} + ${f1(WARP[1][2])}),
      ${f1(WARP[2][0])} * sin(q.x * ${fe(WARP[2][1])} + ${f1(WARP[2][2])}) + ${f1(WARP[3][0])} * sin((q.x - q.y) * ${fe(WARP[3][1])} + ${f1(WARP[3][2])})
    )) * INV_TILE;
    vec3 a = textureLod(wxField, uv, lod).rgb;
    float amp = wxShape.x * (0.4 + 0.6 * reg);
    float tw = wxShape.y * smoothstep(0.62, 0.97, a.b) * smoothstep(0.35, 0.65, reg) * (0.7 + 0.3 * a.g);
    float e = 1.0;
    float mid = 0.5 * (wxDeck.x + wxDeck.y);
    gap = 0.0;
    if (wxDeck.z < 0.99) {
      float th = 1.0 - wxDeck.z;
      float cov = smoothstep(th - EDGE, th + EDGE, a.r);
      if (cov < 0.002) {
        yt = mid - 1.0;
        yb = mid + 1.0;
        ht = mid;
        gap = max(th - EDGE - a.r, 0.0) * 1100.0;
        return;
      }
      e = cov * (2.0 - cov);
    }
    // bounds: every small lump at its highest, the base at its lowest
    ht = wxDeck.y - amp * (1.0 - mix(a.g, 1.0, wxLumpy)) + tw;
    float hb = wxDeck.x;
    yt = mid + (mix(ht, wxMean.x, fl) - mid) * e;
    yb = mid - (mid - mix(hb, wxMean.y, fl)) * e;
    if (py > yt || py < yb) return;
    vec3 b = textureLod(wxField, DROT * uv + vec2(${f1(DETAIL_OFF[0])}, ${f1(DETAIL_OFF[1])}), lod + ${f1(Math.log2(DETAIL_SCALE))}).rgb;
    ht = wxDeck.y - amp * (1.0 - mix(a.g, b.g, wxLumpy)) + tw;
    hb = wxDeck.x + wxShape.z * smoothstep(0.25, 0.8, b.r);
    yt = mid + (mix(ht, wxMean.x, fl) - mid) * e;
    yb = mid - (mid - mix(hb, wxMean.y, fl)) * e;
    ht = mid + (ht - mid) * e;
  }

  // what a sample contributes to the shade from beneath: dark under the
  // thick places and where scud hangs low
  float under(float yt, float yb) {
    return clamp((yt - yb - wxThick.x) * wxThick.y, 0.0, 1.0) - 0.45 * clamp((yb - wxDeck.x) * wxThick.z, 0.0, 1.0);
  }


`;

// Distances from entry into the low layer, in metres. Near-field bins
// resolve runway markings. The long bins resolve distant banks and showers.
const LOW_BINS = [80, 240, 640, 1400, 3000, 6000, 12000, 64000];
const LOW_GEOMETRY = /* glsl */ `
  vec2 lowSegment(float y, float dy) {
    float a = (-420.0 - y) / dy;
    #ifdef WX_FOG
      float b = (225.0 - y) / dy;
    #else
      float b = (wxDeck.x + wxShape.z - y) / dy;
    #endif
    return clamp(vec2(min(a,b), max(a,b)), 0.0, wxFogFar);
  }
  const float lowBins[8] = float[8](${LOW_BINS.map(f1).join(',')});
`;

const LOW_TRACE = /* glsl */ `
  uniform sampler2D wxShower;
  uniform vec2 wxFallShear;
  float showerLight = 0.0;
  float lowDensity(vec3 p, float range, out float light) {
    vec2 q = p.xz + wxDrift;
    light = 0.0;
    #ifdef WX_FOG
      vec2 uv = (p.xz / wxCell - wxGrid.xy + 0.5) / wxGrid.z;
      float border = min(min(uv.x, uv.y), min(1.0 - uv.x, 1.0 - uv.y));
      float moisture = mix(0.35, textureLod(wxTerrain, uv, 0.0).r, smoothstep(0.0, 0.08, border));
      float waves = 0.52 + 0.24 * cos(dot(q, vec2(0.00062, 0.00031)))
        + 0.18 * cos(dot(q, vec2(-0.00017, 0.00115))) + 0.06 * sin(dot(q, vec2(0.0027, 0.0017)));
      float bank = smoothstep(0.27, 0.76, waves + moisture * 0.24);
      float top = 40.0 + 135.0 * bank + 50.0 * moisture;
      return wxDeck.w * bank * (1.0 - smoothstep(top - 55.0, top, p.y));
    #else
      vec2 uv = (q + wxFallShear * clamp(p.y, 0.0, wxDeck.x + wxShape.z)) / ${f1(SHOWER_TILE)};
      vec2 rain = textureLod(wxShower, uv, 0.0).rg;
      // Diffuse light picks out adjacent fallstreaks. More distant shafts
      // take on the horizon light through the air in front of them.
      float streak = smoothstep(0.18,0.86,rain.g);
      light = mix(0.10 + 0.71*streak, 0.85, smoothstep(3000.0,12500.0,range));
      light *= 1.0 - 0.23*smoothstep(220.0,wxDeck.x+wxShape.z,p.y);
      return wxRainSigma * rain.r * (1.0 - smoothstep(4500.0, 16000.0, range));
    #endif
  }
  void traceLow(vec3 d, out vec4 nearDepths, out vec4 farDepths) {
    vec2 span = lowSegment(cameraPosition.y, d.y);
    float tau = 0.0, last = span.x;
    for (int i=0; i<8; i++) {
      float end = min(span.x + lowBins[i], span.y);
      if (end > last && tau < 12.0) {
        int steps = int(clamp(ceil((end-last)/280.0), 1.0, 8.0));
        float ds = (end-last) / float(steps);
        for (int j=0; j<8; j++) {
          if (j>=steps) break;
          float t = last + (float(j)+0.5)*ds;
          float light;
          float extinction = lowDensity(cameraPosition+d*t,t,light)*ds;
          #ifdef WX_RAIN
            showerLight += exp(-tau)*(1.0-exp(-extinction))*light;
          #endif
          tau += extinction;
        }
      }
      float value = 1.0 - exp(-0.32*tau);
      if (i<4) nearDepths[i] = value;
      else farDepths[i-4] = value;
      last = end;
    }
    showerLight /= max(1.0-exp(-tau),0.001);
  }
`;

const SHAPES = /* glsl */ `
#ifdef WX_CUMULUS
float wxRandom(ivec2 cell, uint salt) {
  uint n = uint(cell.x) * 1597334677u ^ uint(cell.y) * 3812015801u ^ salt;
  n = (n ^ (n >> 16u)) * 2246822519u;
  return float(n >> 8u) / 16777216.0;
}

float wxBlob(vec3 p, vec3 size, vec3 centre, vec3 radius) {
  vec3 axes = size * radius;
  return (length((p - centre) / radius) - 1.0) * min(axes.x, min(axes.y, axes.z));
}

float wxCumulus(vec3 point, float range, out float edgeStep) {
  vec2 q = point.xz + wxDrift;
  const float cellSize = ${f1(CUMULUS_CELL)};
  ivec2 cell = ivec2(floor(q / cellSize));
  vec2 local = q - (vec2(cell) + 0.5) * cellSize;
  edgeStep = cellSize * 0.5 - max(abs(local.x),abs(local.y)) + 70.0;
  float a = wxRandom(cell,19u), b = wxRandom(cell,71u), c = wxRandom(cell,103u);
  vec2 d = local - (vec2(b,c) - 0.5) * 430.0;
  float angle = a * 6.283185, cs = cos(angle), sn = sin(angle);
  float width = 450.0 + b * 510.0, height = 290.0 + c * c * 640.0;
  float py = point.y - (960.0 + 100.0 * a);
  vec3 size = vec3(width, height, width);
  vec3 p = vec3(cs*d.x-sn*d.y, py, sn*d.x+cs*d.y) / size;
  // The broad base and crown survive at range. Crossfade the smaller
  // billows as their screen footprint shrinks.
  float coarse = min(wxBlob(p, size, vec3(0.,0.28,0.), vec3(0.94,0.42,0.72)),
                     wxBlob(p, size, vec3(-0.08,0.60,0.), vec3(0.55,0.42,0.5)));
  if (range >= 15000.0) return max(coarse, -py);
  float dist = 3000.0;
  ${CUMULUS_LOBES.map(lobe => 'dist = min(dist, wxBlob(p, size, vec3(' +
    lobe.slice(0, 3).map(f1).join(',') + '), vec3(' + lobe.slice(3).map(f1).join(',') + ')));').join('\n  ')}
  float detail = sin(d.x * 0.016 + d.y * 0.008) * sin(py * 0.019 - d.y * 0.012);
  float folds = cos(d.y * 0.027 + py * 0.014) * sin(d.x * 0.022 - py * 0.018);
  float fine = max(dist + detail * 29.0 + folds * 12.0, -py + 9.0 * detail);
  return mix(fine, max(coarse, -py), smoothstep(8000.0, 15000.0, range));
}

#endif
`;

const CLOUD_TRACE = /* glsl */ `
  // RGB is premultiplied radiance. Distances bound the approximation for
  // foreground geometry that ends partway through a sampled cloud.
  vec4 cloud = vec4(0.0);
  float entry = 300000.0;
  float meanDepth = 300000.0;
#ifdef WX_CUMULUS
void traceFair(vec3 d, float limit) {
  float edge, moment = 0.0;
  float a = (910.0 - cameraPosition.y) / d.y, b = (2090.0 - cameraPosition.y) / d.y;
  float t = max(0.0, min(a,b)), end = min(limit, max(a,b));
  vec3 scatter = vec3(0.0);
  float T = 1.0;
  for (int i=0; i<64; i++) {
    if (i >= wxBudget || t >= end || T < 0.003) break;
    vec3 p = cameraPosition + t * d;
    float sd = wxCumulus(p, t, edge);
    float ds = min(end - t, min(edge, clamp(abs(sd) * 0.82, 25.0 + t * 0.0014, 1200.0)));
    if (sd - ds > 62.0) { t += ds; continue; }
    // Midpoint quadrature across a soft, roughly 80 m cloud fringe.
    vec3 mid = p + d * (0.5 * ds);
    float inner = wxCumulus(mid, t, edge);
    float rho = 1.0 - smoothstep(-45.0, 32.0, inner);
    if (rho > 0.001) {
      float towardSun = wxCumulus(mid + wxSunDir * 90.0, t, edge);
      float direct = clamp(0.35 + (towardSun - inner) / 95.0, 0.0, 1.0);
      float upper = smoothstep(980.0, 1540.0, mid.y);
      float rim = pow(max(dot(d, wxSunDir), 0.0), 7.0) * (1.0 - rho);
      vec3 light = mix(wxShade * 0.90, wxLit, clamp(0.14 + 0.55*direct + 0.22*upper + 0.22*rim, 0.0, 1.0));
      light = mix(light, wxFogColor, smoothstep(wxFogNear, wxFogFar, t));
      float absorb = 1.0 - exp(-rho * ds * wxDeck.w);
      entry = min(entry, t);
      moment += T * absorb * (t + ds * 0.5);
      scatter += (T * absorb) * light;
      T *= 1.0 - absorb;
    }
    t += ds;
  }
  cloud = vec4(scatter, 1.0-T);
  if (cloud.a > 0.0001) meanDepth = moment/cloud.a;
}
#endif

void traceDeck(vec3 d, float limit) {
    vec3 ori = cameraPosition;
    // the stretch of this ray between the lowest base and the highest top
    float yLo = wxDeck.x;
    float yHi = wxDeck.y + wxShape.y;
    float ta = (yLo - ori.y) / d.y;
    float tb = (yHi - ori.y) / d.y;
    float t0 = max(min(ta, tb), 0.0);
    float tEnd = min(max(ta, tb), limit);   // beyond full haze cloud and sky are one colour
    if (tEnd <= t0) return;

    // one pixel as a tangent, and how much longer than wide its footprint
    // on a level surface is (1.8 straight down … 20 at the horizon)
    float pix = wxPixelAngle;
    float foot1 = pix * (1.2 + 0.6 / (abs(d.y) + 0.03));
    float yMid = 0.5 * (wxDeck.x + wxDeck.y);
    float aoLo = wxDeck.y - wxShape.x;
    float aoK = 1.0 / wxShape.x;   // across the relief of the general top: towers are simply brightest

    float t = t0;
    float T = 1.0;        // transmittance so far
    float sT = 0.0;       // Σ weight × distance / light / height / thickness
    float sIll = 0.0;
    float sAo = 0.0;
    float sThick = 0.0;
    float tOut = t0 > 0.0 ? t0 : -1.0;   // the last sample that was in clear air, and its depth
    float mOut = -1.0;
    float litE = -1.0;    // light at the surface the ray came in through (< 0: the eye is in cloud)
    float yt, yb, ht, gap;
    for (int i = 0; i < 64; i++) {
      if (i >= wxBudget || t >= tEnd || T < 0.003) break;
      vec3 p = ori + d * t;
      float foot = t * foot1;
      float lod = clamp(log2(max(foot, 1.0) / TEXEL), 0.0, 8.0);
      float fl = smoothstep(0.5, 1.0, t / wxFlat);
      surf(p.xz, lod, fl, p.y, yt, yb, ht, gap);
      float m = min(yt - p.y, p.y - yb);
      float dsMin = max(8.0, foot * 0.5);
      float ds;
      if (m <= 0.0) {
        // clear air: as far as the clearance allows for a surface this steep
        tOut = t;
        mOut = m - gap - 0.01;
        ds = clamp((gap - m) / (abs(d.y) + wxSlope * (1.0 - fl) + 0.03), dsMin, max(1200.0, t * 0.35));
        // a ray still skimming with the budget running out strides on
        ds *= 1.0 + max(float(i) - float(wxBudget) * 0.6, 0.0) * 0.14;
      } else {
        if (tOut >= 0.0) {
          // stepped in from clear air: find where (the edge then lies on
          // the surface itself, not on a ring of step lengths). False
          // position: the depth is close to linear along the ray, so three
          // goes land within a metre or two — plain bisection of a far
          // step left terraces, drawn as contour lines.
          float lo = tOut;
          float hi = t;
          float mLo = mOut;
          float mHi = m;
          for (int k = 0; k < 3; k++) {
            float tm = lo + (hi - lo) * clamp(-mLo / (mHi - mLo), 0.08, 0.92);
            vec3 pm = ori + d * tm;
            surf(pm.xz, lod, fl, pm.y, yt, yb, ht, gap);
            float mm = min(yt - pm.y, pm.y - yb);
            if (mm > 0.0) { hi = tm; mHi = mm; } else { lo = tm; mLo = mm - 0.01; }
          }
          t = lo + (hi - lo) * clamp(-mLo / (mHi - mLo), 0.0, 1.0);
          p = ori + d * t;
          surf(p.xz, lod, fl, p.y, yt, yb, ht, gap);
          m = max(min(yt - p.y, p.y - yb), 0.0);
          tOut = -1.0;
          // in through the top: sunlit. In through the base: shade. The
          // flank of a cloud body: by how far up it
          litE = smoothstep(0.2, 0.55, (p.y - yb) / max(yt - yb, 1.0));
        }
        // resolve the diffuse edge: no more than half of it per step
        ds = min(max(wxShape.w * 0.3, max(14.0, dsMin)), wxShape.w * 0.5 / max(abs(d.y), 0.06));
        ds = min(max(ds, 0.65 * max(0.0, m - wxShape.w)), tEnd - t);
        m += 0.5 * ds * min(abs(d.y), 0.5);   // the density half a step on
        float rho = smoothstep(0.0, wxShape.w, m);
        float a = 1.0 - exp(-wxDeck.w * rho * ds);
        if (a > 0.0001) entry = min(entry, t);
        float w = T * a;
        sT += w * (t + ds * 0.4);
        sIll += w * (litE >= 0.0 ? litE : exp(-(yt - p.y) * INV_ABSORB));
        sAo += w * clamp((ht - aoLo) * aoK, 0.0, 1.0);
        sThick += w * under(yt, yb);
        T *= 1.0 - a;
      }
      t += ds;
    }

    // A solid deck has a continuous, full-density core even if a grazing
    // ray spent its sampling budget tracing the relief on top.
    #ifndef WX_PATCHY
      float aCore = (wxDeck.x + wxShape.z + wxShape.w - ori.y) / d.y;
      float bCore = (wxDeck.y - wxShape.x - wxShape.w - ori.y) / d.y;
      float front = max(t0, min(aCore,bCore));
      float back = min(tEnd, max(aCore,bCore));
      if (back > front) {
        float coreT = exp(-wxDeck.w * (back-front));
        float fill = max(T-coreT, 0.0);
        sT += fill*(front + min(1.0/wxDeck.w, (back-front)*0.5));
        sIll += fill * (ori.y >= wxDeck.y-wxShape.x ? 1.0 : 0.0);
        sAo += fill*0.55;
        sThick += fill*0.5;
        entry = min(entry, front);
        T -= fill;
      }
    #endif
    float w = 1.0 - T;
    if (w < 0.0001) return;

    float tc = sT / w;
    float ill = sIll / w;
    vec3 col = wxShade * (1.1 - 0.34 * sThick / w);
    if (ill > 0.02) {
      // the lit top: bright domes over dimmer valleys, modelled by the sun.
      // The slope is taken across more than a texel (and more than the
      // footprint): finer, and every texel edge is a crease
      vec3 q = ori + d * tc;
      float foot = tc * foot1;
      float lod = clamp(log2(max(foot, 1.0) / TEXEL), 0.0, 8.0);
      float e = max(${f1((FIELD_TILE / FIELD_N) * 1.5)}, foot * 1.5);
      float h0, hx, hz;
      surf(q.xz, lod, 0.0, yMid, yt, yb, h0, gap);
      surf(q.xz + vec2(e, 0.0), lod, 0.0, yMid, yt, yb, hx, gap);
      surf(q.xz + vec2(0.0, e), lod, 0.0, yMid, yt, yb, hz, gap);
      vec3 n = normalize(vec3(h0 - hx, e, h0 - hz));
      float rim = pow(max(dot(d, wxSunDir), 0.0), 8.0) * (1.0 - w) * 0.32;
      float lam = clamp(dot(n, wxSunDir) * 0.85 + 0.3, 0.0, 1.0);
      vec3 top = wxLit * (0.82 + 0.18 * sAo / w) * (0.60 + 0.40 * lam + rim);
      col = mix(col, top, ill);
    }
    col = mix(col, wxFogColor, smoothstep(wxFogNear, wxFogFar, tc));

    cloud = vec4(col*w, w);
    meanDepth = tc;
  }
`;

/** The three fields as one half-float RGBA texture with its own (box) mips. */
function fieldTexture(f: CloudFields): THREE.DataTexture {
  const half = THREE.DataUtils.toHalfFloat;
  let n = FIELD_N;
  let level = new Float32Array(n * n * 3);
  for (let i = 0; i < n * n; i++) {
    level[i * 3] = f.cover[i];
    level[i * 3 + 1] = f.lump[i];
    level[i * 3 + 2] = f.tower[i];
  }
  const mips: { data: Uint16Array; width: number; height: number }[] = [];
  const one = half(1);
  for (;;) {
    const px = new Uint16Array(n * n * 4);
    for (let i = 0; i < n * n; i++) {
      px[i * 4] = half(level[i * 3]);
      px[i * 4 + 1] = half(level[i * 3 + 1]);
      px[i * 4 + 2] = half(level[i * 3 + 2]);
      px[i * 4 + 3] = one;
    }
    mips.push({ data: px, width: n, height: n });
    if (n === 1) break;
    const m = n >> 1;
    const next = new Float32Array(m * m * 3);
    for (let y = 0; y < m; y++) {
      for (let x = 0; x < m; x++) {
        for (let c = 0; c < 3; c++) {
          const i = (y * 2 * n + x * 2) * 3 + c;
          next[(y * m + x) * 3 + c] = 0.25 * (level[i] + level[i + 3] + level[i + n * 3] + level[i + n * 3 + 3]);
        }
      }
    }
    level = next;
    n = m;
  }
  // (mips by hand: generateMipmap on a half-float texture needs an
  // extension phones may not have; filtering one does not)
  const tex = new THREE.DataTexture(mips[0].data, FIELD_N, FIELD_N, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.mipmaps = mips as unknown as THREE.DataTexture['mipmaps'];
  tex.generateMipmaps = false;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.needsUpdate = true;
  return tex;
}

// One bounded weather evaluation per view ray, reused across scene materials.
// RGBA8 is filterable and renderable on WebGL2 without optional extensions.
const PASS_VERTEX = /* glsl */ `
  uniform mat3 wxRotation;
  uniform vec4 wxProjection;
  out vec3 direction;
  out vec2 plane;
  void main() {
    plane = position.xy;
    direction = wxRotation * vec3((plane + wxProjection.zw) * wxProjection.xy, -1.0);
    gl_Position = vec4(plane, 0.0, 1.0);
  }
`;
const DEPTH_CODEC = /* glsl */ `
  vec2 encodeDistance(float t) {
    float n = clamp(log2(1.0 + t) / 19.0, 0.0, 1.0) * 255.0;
    return vec2(floor(n)/255.0, fract(n));
  }
  float decodeDistance(vec2 rg) { return exp2(19.0 * dot(rg, vec2(1.0, 1.0/255.0))) - 1.0; }
`;
const PASS_FRAGMENT = /* glsl */ `
  in vec3 direction;
  #ifndef WX_FOG
    layout(location=0) out vec4 radiance;
    layout(location=1) out vec4 depths;
  #endif
  #ifdef WX_RAIN
    layout(location=2) out vec4 lowNear;
    layout(location=3) out vec4 lowFar;
  #elif defined(WX_FOG)
    layout(location=0) out vec4 lowNear;
    layout(location=1) out vec4 lowFar;
  #endif
  void main() {
    vec3 d = normalize(direction);
    if (abs(d.y)<1e-5) d.y = d.y<0.0 ? -1e-5 : 1e-5;
    #ifdef WX_CUMULUS
      traceFair(d, wxFogFar);
    #elif !defined(WX_FOG)
      traceDeck(d, 300000.0);
    #endif
    #if defined(WX_RAIN) || defined(WX_FOG)
      traceLow(d, lowNear, lowFar);
    #endif
    #ifndef WX_FOG
      radiance = cloud;
      #ifdef WX_RAIN
        depths = vec4(encodeDistance(entry), log2(1.0 + max(meanDepth-entry,0.0))/19.0, showerLight);
      #else
        depths = vec4(encodeDistance(entry), encodeDistance(meanDepth));
      #endif
    #endif
  }
`;
const SHADOW_FRAGMENT = /* glsl */ `
  uniform vec2 wxShadowCentre;
  in vec2 plane;
  out vec4 result;
  void main() {
    vec2 p = wxShadowCentre + plane * 8000.0 - wxDrift;
    #ifdef WX_CUMULUS
      float stepToEdge;
      float sd = wxCumulus(vec3(p.x, 1160.0, p.y), 0.0, stepToEdge);
      float shade = 1.0 - smoothstep(-65.0,130.0,sd);
    #else
      float yt,yb,ht,gap;
      surf(p,1.5,0.0,wxDeck.x,yt,yb,ht,gap);
      float shade = smoothstep(0.0,330.0,yt-yb);
    #endif
    result = vec4(shade);
  }
`;
const COMPOSITE = /* glsl */ `
  uniform sampler2D wxCloud, wxDepths, wxLowNear, wxLowFar, wxShadow;
  uniform vec2 wxResolution, wxDrift, wxShadowCentre;
  uniform vec4 wxDeck, wxShape;
  uniform vec3 wxShade, wxLit, wxSunDir, wxFogColor;
  uniform float wxFogFar;
  ${DEPTH_CODEC}
  ${LOW_GEOMETRY}
  float opticalDepth(vec2 uv, vec2 span, float distance) {
    float path = min(span.y, distance) - span.x;
    if (path <= 0.0) return 0.0;
    vec4 first = texture2D(wxLowNear, uv);
    vec4 last = texture2D(wxLowFar, uv);
    float value = 0.0, previous = 0.0;
    for (int i=0; i<8; i++) {
      float end = min(lowBins[i],span.y-span.x);
      float encoded = i<4 ? first[i] : last[i-4];
      float next = -log(max(1.0-encoded,0.003))/0.32;
      if (path<=end || i==7) return mix(value,next,clamp((path-previous)/max(end-previous,0.001),0.0,1.0));
      previous=end;
      value=next;
    }
    return value;
  }
  vec3 wxMix(vec3 medium, vec3 source, float transmission) {
    #ifdef WX_ADDITIVE
      return source * transmission;
    #else
      return mix(medium,source,transmission);
    #endif
  }
  vec3 weatherAlongRay(vec3 source, vec3 ray, float lamp, bool surface) {
    vec2 uv = gl_FragCoord.xy / wxResolution;
    float distance = length(ray);
    vec3 d = ray / max(distance,0.0001);
    float dy = abs(d.y)<1e-5 ? (d.y<0.0 ? -1e-5 : 1e-5) : d.y;
    float lampScale = mix(1.0,0.72,lamp);
    #ifdef WX_PATCHY
      vec3 hit = cameraPosition + ray;
      #ifdef WX_CUMULUS
        float referenceY = 1160.0;
      #else
        float referenceY = wxDeck.x;
      #endif
      if (surface && lamp==0.0 && hit.y<wxDeck.x && wxSunDir.y>0.025) {
        vec2 p = (hit.xz + wxDrift + wxSunDir.xz*(referenceY-hit.y)/wxSunDir.y - wxShadowCentre)/16000.0;
        float weight = 1.0-smoothstep(0.40,0.5,max(abs(p.x),abs(p.y)));
        source *= 1.0 - 0.25*weight*texture2D(wxShadow,0.5+p).r;
      }
    #endif
    #if defined(WX_FOG) || defined(WX_RAIN)
      float lowT = exp(-opticalDepth(uv,lowSegment(cameraPosition.y,dy),distance)*lampScale);
      #ifdef WX_FOG
        float sunward = pow(max(dot(d,wxSunDir),0.0),6.0);
        vec3 mist = mix(wxShade,wxLit,0.36+0.2*sunward+0.12*smoothstep(40.0,210.0,cameraPosition.y));
        return wxMix(mist,source,lowT);
      #else
        vec4 depths = texture2D(wxDepths,uv);
        vec3 shower = mix(wxShade*vec3(0.48,0.54,0.64), mix(wxFogColor,wxLit,0.35), depths.a);
        bool below = cameraPosition.y < wxDeck.x + wxShape.z;
        if (!below) source = wxMix(shower,source,lowT);
      #endif
    #endif
    #ifndef WX_FOG
      vec4 cloud = texture2D(wxCloud,uv);
      if (cloud.a>0.001) {
        float opacity = cloud.a;
        if (surface || lamp>0.0) {
          #ifndef WX_RAIN
            vec4 depths = texture2D(wxDepths,uv);
          #endif
          float front = decodeDistance(depths.rg);
          #ifdef WX_RAIN
            float meanPath = exp2(19.0*depths.b)-1.0;
          #else
            float meanPath = decodeDistance(depths.ba)-front;
          #endif
          float lengthScale = max(1.0/wxDeck.w,meanPath);
          opacity = min(opacity,1.0-exp(-max(distance-front,0.0)/lengthScale));
        }
        float trans = 1.0-opacity;
        if (lamp>0.0) trans = pow(trans,lampScale);
        source = wxMix(cloud.rgb/cloud.a, source, trans);
      }
      #ifdef WX_RAIN
        if (below) source = wxMix(shower,source,lowT);
      #endif
    #endif
    return source;
  }
`;

function showerTexture(): THREE.DataTexture {
  const n = 512, data = new Uint8Array(n*n*2);
  for (let z=0; z<n; z++) for (let x=0; x<n; x++) {
    const u = (x+0.5)/n, v = (z+0.5)/n, i = (z*n+x)*2;
    data[i] = Math.round(255*rainFootprint(u*SHOWER_TILE,v*SHOWER_TILE));
    const a = u*2*Math.PI, b = v*2*Math.PI;
    const warp = Math.sin(3*a+4*b) + 0.6*Math.cos(2*a-8*b);
    const streak = 0.5 + 0.30*Math.sin(28*a+7*b+2.4*warp) + 0.20*Math.cos(87*a+17*b+5*warp);
    data[i+1] = Math.round(255*streak);
  }
  const tex = new THREE.DataTexture(data,n,n,THREE.RGFormat);
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.needsUpdate = true;
  return tex;
}

export class CloudDeckView {
  readonly fields: CloudFields | null;
  private uniforms: Record<string, THREE.IUniform> = {};
  private drift = new THREE.Vector2();
  private origin = new THREE.Vector2();
  private gridX = Infinity;
  private gridZ = Infinity;
  private readonly gridSize = 65;
  private gridData = new Uint8Array(this.gridSize ** 2);
  private gridTexture: THREE.DataTexture | null = null;
  private readonly installed = new WeakSet<THREE.Material>();
  private readonly passScene = new THREE.Scene();
  private readonly flags: string;
  private fieldTarget?: THREE.WebGLRenderTarget;
  private weatherPass?: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private shadowPass?: THREE.ShaderMaterial;
  private shadowTarget?: THREE.WebGLRenderTarget;
  private shadowCentre = new THREE.Vector2(Infinity, Infinity);
  private fallShear = new THREE.Vector2();
  private passWidth = 448;

  private readonly groundByte = (ix: number, iz: number): number => {
    const x = ix - this.gridX, z = iz - this.gridZ;
    if (x >= 0 && x < this.gridSize && z >= 0 && z < this.gridSize) return this.gridData[z * this.gridSize + x];
    return this.sampleGround(ix, iz);
  };

  constructor(private wx: WeatherPreset, fogColor: THREE.Color, lit: THREE.Color, shade: THREE.Color,
    sunDir: THREE.Vector3, private height: (x: number, z: number) => number) {
    const deck = wx.deck;
    this.flags = [wx.id === 'fog' && '#define WX_FOG', wx.rain && '#define WX_RAIN',
      deck && deck.cover < 0.99 && '#define WX_PATCHY', deck?.cumulus && '#define WX_CUMULUS'].filter(Boolean).join('\n') + '\n';
    this.fields = deck && !deck.cumulus && wx.id !== 'fog' ? makeCloudFields() : null;
    if (!deck) return;
    if (wx.id === 'fog') {
      this.gridTexture = new THREE.DataTexture(this.gridData, this.gridSize, this.gridSize, THREE.RedFormat);
      this.gridTexture.minFilter = this.gridTexture.magFilter = THREE.LinearFilter;
      this.gridTexture.unpackAlignment = 1;
    }
    this.uniforms = {
      wxField: { value: this.fields ? fieldTexture(this.fields) : null },
      wxDrift: { value: this.drift },
      wxDeck: { value: new THREE.Vector4(deck.base, deck.top, deck.cover, VIS_EXTINCTION / wx.cloudVis) },
      wxShape: { value: new THREE.Vector4(deck.relief, deck.towers, deck.ragged, deck.soft) },
      wxMean: { value: new THREE.Vector2(deck.top - MEAN_TOP * deck.relief, deck.base + MEAN_BASE * deck.ragged) },
      wxThick: { value: new THREE.Vector3(deck.cover < 0.99 ? 0 : deck.top - deck.relief - deck.base - deck.ragged,
        1 / (deck.cover < 0.99 ? deck.top - deck.base + deck.towers : deck.relief + deck.towers * 0.6 + deck.ragged),
        1 / Math.max(deck.ragged, 1)) },
      wxLumpy: { value: deck.lumpy }, wxSlope: { value: 0.6 }, wxFlat: { value: 40000 },
      wxLit: { value: lit }, wxShade: { value: shade }, wxSunDir: { value: sunDir },
      wxFogColor: { value: fogColor }, wxFogNear: { value: 2000 }, wxFogFar: { value: 7000 },
      wxBudget: { value: 64 },
      wxRainSigma: { value: VIS_EXTINCTION / wx.vis }, wxPixelAngle: { value: 0.002 },
      wxGrid: { value: new THREE.Vector4(0, 0, this.gridSize, 0) }, wxTerrain: { value: this.gridTexture },
      wxRotation: { value: new THREE.Matrix3() }, wxProjection: { value: new THREE.Vector4() },
      wxShower: { value: wx.rain ? showerTexture() : null }, wxFallShear: { value: this.fallShear },
      wxResolution: { value: new THREE.Vector2() }, wxShadowCentre: { value: this.shadowCentre },
    };
    const targetOptions = { depthBuffer:false, minFilter:THREE.LinearFilter, magFilter:THREE.LinearFilter };
    this.fieldTarget = new THREE.WebGLRenderTarget(1, 1, { ...targetOptions, count: wx.rain ? 4 : 2 });
    const textures = this.fieldTarget.textures;
    this.uniforms.wxCloud = { value:textures[0] };
    this.uniforms.wxDepths = { value:textures[1] };
    this.uniforms.wxLowNear = { value:textures[wx.rain ? 2 : 0] };
    this.uniforms.wxLowFar = { value:textures[wx.rain ? 3 : 1] };
    const material = (code: string) => new THREE.ShaderMaterial({
      uniforms:this.uniforms, glslVersion:THREE.GLSL3, vertexShader:PASS_VERTEX,
      fragmentShader:this.flags + FIELD_GLSL + SHAPES + code,
      depthTest:false, depthWrite:false, blending:THREE.NoBlending, toneMapped:false,
    });
    const triangle = new THREE.BufferGeometry();
    triangle.setAttribute('position', new THREE.Float32BufferAttribute([-1,-1,0, 3,-1,0, -1,3,0],3));
    this.weatherPass = new THREE.Mesh(triangle,material(LOW_GEOMETRY + LOW_TRACE + CLOUD_TRACE + DEPTH_CODEC + PASS_FRAGMENT));
    this.weatherPass.frustumCulled = false;
    this.passScene.add(this.weatherPass);
    if (deck.cover < 0.99) {
      this.shadowTarget = new THREE.WebGLRenderTarget(192,192,targetOptions);
      this.uniforms.wxShadow = { value:this.shadowTarget.texture };
      this.shadowPass = material(SHADOW_FRAGMENT);
    }
  }

  setQuality(low: boolean): void {
    if (!this.wx.deck) return;
    this.uniforms.wxBudget.value = low ? 44 : 64;
    this.passWidth = low ? 288 : 448;
  }

  private sampleGround(ix: number, iz: number): number {
    return Math.round(255 * terrainMoisture(ix * FOG_CELL, iz * FOG_CELL, this.height));
  }

  // Re-centre in blocks. The overlapping lattice samples stay byte-identical.
  private updateTerrain(x: number, z: number): void {
    if (!this.gridTexture) return;
    const n = this.gridSize;
    const ox = Math.floor(x / FOG_CELL / 8) * 8 - 32, oz = Math.floor(z / FOG_CELL / 8) * 8 - 32;
    if (ox === this.gridX && oz === this.gridZ) return;
    const next = new Uint8Array(n * n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) next[j * n + i] = this.groundByte(ox + i, oz + j);
    this.gridData.set(next);
    this.gridX = ox;
    this.gridZ = oz;
    this.uniforms.wxGrid.value.set(ox, oz, n, 0);
    this.gridTexture.needsUpdate = true;
  }

  reset(seed: number): void {
    this.origin.set(...weatherOffset(seed));
    this.drift.copy(this.origin);
  }

  setTime(time: number, windX: number, windZ: number): void {
    const transport = this.wx.id === 'fog' ? 0.35 : 1.24;
    this.drift.set(this.origin.x - windX * time * transport, this.origin.y - windZ * time * transport);
    this.fallShear.set(windX / 8, windZ / 8);
  }

  densityAt(x: number, y: number, z: number): number {
    if (this.wx.id === 'fog') return fogDensity(x + this.drift.x, y, z + this.drift.y, moistureAt(x, z, this.groundByte));
    if (this.wx.deck?.cumulus) return 1 - THREE.MathUtils.smoothstep(cumulusDistance(x + this.drift.x, y, z + this.drift.y), -45, 32);
    return this.fields ? deckDensity(this.wx.deck, this.fields, x + this.drift.x, y, z + this.drift.y) : 0;
  }

  rainAt(x: number, y: number, z: number): number {
    const deck = this.wx.deck;
    if (!deck || !this.wx.rain) return 0;
    const h = THREE.MathUtils.clamp(y, 0, deck.base + deck.ragged);
    return rainFootprint(x + this.drift.x + this.fallShear.x * h, z + this.drift.y + this.fallShear.y * h) *
      (1 - THREE.MathUtils.smoothstep(y, deck.top - 400, deck.top - 100));
  }

  windCoordinates(x: number, z: number, out: THREE.Vector2): void {
    out.set(x + this.drift.x, z + this.drift.y);
  }

  report(x: number, elev: number, z: number, course: number): string {
    const deck = this.wx.deck;
    if (!deck) return 'CLEAR';
    const surfaces = this.fields && deckSurfaces(deck, this.fields, x + this.drift.x, z + this.drift.y);
    let ceiling = surfaces && surfaces.yt > surfaces.yb
      ? Math.max(0, Math.round((surfaces.yb - elev) * 3.28084 / 100) * 100) : null;
    if (deck.cumulus) {
      for (let y = Math.max(elev, 920); y < 2090; y += 20) {
        if (this.densityAt(x, y, z) > 0.1) { ceiling = Math.round((y - elev) * 3.28084 / 100) * 100; break; }
      }
    }
    // Horizontal meteorological range along the runway. A report can see
    // a bank beyond the threshold even when the observer stands in a gap.
    let tau = 0, distance = 0;
    const dx = Math.sin(course), dz = -Math.cos(course);
    for (; distance < 10000; distance += 100) {
      const sx = x + dx * (distance + 50), sz = z + dz * (distance + 50);
      const cloud = this.densityAt(sx, elev + 2, sz) / this.wx.cloudVis;
      const wet = this.rainAt(sx, elev + 2, sz);
      const haze = this.wx.id === 'fog' ? 0 : (this.wx.rain ? wet : 1) / this.wx.vis;
      const loss = 100 * (cloud + haze);
      if (tau + loss >= 1) { distance += (1 - tau) * 100 / loss; break; }
      tau += loss;
    }
    const vis = distance >= 10000 ? '10+ KM' : Math.round(distance / 50) * 50 + ' M';
    if (this.wx.id === 'fog') return (distance < 1000 ? 'FOG' : 'PATCHY FOG') + ' · VIS ' + vis;
    const cover = this.wx.id === 'fair' ? 'SCATTERED' : deck.cover < 0.99 ? 'BROKEN' : 'OVERCAST';
    const sky = ceiling === null ? 'CLEAR OVERHEAD' : cover + ' ' + ceiling.toLocaleString('en-US') + ' FT AGL';
    return (this.rainAt(x, elev, z) > 0.24 ? 'RAIN · ' : '') + sky + ' · VIS ' + vis;
  }

  update(camera: THREE.PerspectiveCamera, fogNear: number, fogFar: number): void {
    const deck = this.wx.deck;
    if (!deck) return;
    this.updateTerrain(camera.position.x, camera.position.z);
    this.uniforms.wxFogNear.value = fogNear;
    this.uniforms.wxFogFar.value = fogFar;
    this.uniforms.wxFlat.value = 40000 + Math.max(0, camera.position.y - deck.top - deck.towers) * 25;
  }

  prepare(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera): void {
    if (!this.fieldTarget || !this.weatherPass) return;
    const size = renderer.getDrawingBufferSize(this.uniforms.wxResolution.value);
    const scale = Math.min(0.65, this.passWidth / Math.max(size.x, size.y, 1));
    const width = Math.max(1, Math.round(size.x*scale)), height = Math.max(1, Math.round(size.y*scale));
    this.fieldTarget.setSize(width,height);
    camera.updateMatrixWorld();
    const p = camera.projectionMatrix.elements;
    this.uniforms.wxProjection.value.set(1/p[0],1/p[5],p[8],p[9]);
    this.uniforms.wxRotation.value.setFromMatrix4(camera.matrixWorld);
    this.uniforms.wxPixelAngle.value = 2/(p[5]*height);
    const previous = renderer.getRenderTarget();
    if (this.shadowTarget && this.shadowPass) {
      const cx = 2000*Math.round((camera.position.x+this.drift.x)/2000);
      const cz = 2000*Math.round((camera.position.z+this.drift.y)/2000);
      if (cx !== this.shadowCentre.x || cz !== this.shadowCentre.y) {
        this.shadowCentre.set(cx,cz);
        const weather = this.weatherPass.material;
        this.weatherPass.material = this.shadowPass;
        renderer.setRenderTarget(this.shadowTarget);
        renderer.render(this.passScene,camera);
        this.weatherPass.material = weather;
      }
    }
    renderer.setRenderTarget(this.fieldTarget);
    renderer.render(this.passScene,camera);
    renderer.setRenderTarget(previous);
  }

  /** Bind once when a streamed object enters the scene, including future
   * children of that object. Keep the terrain's vertex morph and shore cut. */
  watch(root: THREE.Object3D): void {
    if (!this.wx.deck) return;
    const seen = new WeakSet<THREE.Object3D>();
    const visit = (obj: THREE.Object3D): void => {
      if (seen.has(obj)) return;
      seen.add(obj);
      const mat = (obj as THREE.Mesh).material;
      if (mat) for (const m of Array.isArray(mat) ? mat : [mat]) this.install(m);
      obj.addEventListener('childadded', event => visit(event.child));
      for (const child of obj.children) visit(child);
    };
    visit(root);
  }

  private install(mat: THREE.Material): void {
    if (this.installed.has(mat)) return;
    this.installed.add(mat);
    const raw = mat instanceof THREE.ShaderMaterial;
    if (raw && !mat.fragmentShader.includes('// WEATHER_RAY')) return;
    const oldCompile = mat.onBeforeCompile;
    const key = mat.customProgramCacheKey();
    const lamp = mat.userData.weatherLamp === true;
    const flags = this.flags + (mat.blending === THREE.AdditiveBlending ? '#define WX_ADDITIVE\n' : '');
    mat.onBeforeCompile = (shader, renderer) => {
      oldCompile.call(mat, shader, renderer);
      Object.assign(shader.uniforms, this.uniforms);
      shader.fragmentShader = flags + COMPOSITE + '\n' + shader.fragmentShader;
      if (raw) {
        shader.fragmentShader = shader.fragmentShader.replace('// WEATHER_RAY', 'col = weatherAlongRay(col, weatherRay, 0.0, weatherSurface);');
      } else {
        shader.vertexShader = 'varying vec3 wxRay;\n' + shader.vertexShader.replace('#include <fog_vertex>',
          '#include <fog_vertex>\n wxRay = transpose(mat3(viewMatrix)) * mvPosition.xyz;');
        shader.fragmentShader = 'varying vec3 wxRay;\n' + shader.fragmentShader.replace('#include <fog_fragment>',
          '#include <fog_fragment>\n gl_FragColor.rgb = weatherAlongRay(gl_FragColor.rgb, wxRay, ' +
          (lamp ? '1.0, false' : '0.0, true') + ');');
      }
    };
    mat.customProgramCacheKey = () => key + flags + (lamp ? 'lamp' : '');
    mat.needsUpdate = true;
  }
}

/* ------------------------------------------------------------------ rain ---- */

const RAIN_VERT = /* glsl */ `
  #include <common>
  #include <logdepthbuf_pars_vertex>
  attribute vec3 aSeed;
  attribute float aEnd;
  uniform vec3 uBox;
  uniform vec3 uOff;      // (drop travel − camera position) mod box, from the CPU in doubles
  uniform vec3 uStreak;   // streak vector, m
  uniform vec3 uCam;
  varying float vA;
  void main() {
    vec3 p = mod(aSeed * uBox + uOff, uBox) - uBox * 0.5;
    p += uStreak * aEnd;
    // drops near the faces of the box fade, so the box has no visible walls
    vec3 q = abs(p) / (uBox * 0.5);
    vA = (1.0 - smoothstep(0.7, 1.0, max(q.x, max(q.y, q.z)))) * (1.0 - aEnd * 0.6);
    vec4 mvPosition = viewMatrix * vec4(p + uCam, 1.0);
    gl_Position = projectionMatrix * mvPosition;
    #include <logdepthbuf_vertex>
  }
`;

const RAIN_FRAG = /* glsl */ `
  #include <common>
  #include <logdepthbuf_pars_fragment>
  uniform vec3 uColor;
  uniform float uAlpha;
  varying float vA;
  void main() {
    #include <logdepthbuf_fragment>
    gl_FragColor = vec4(uColor, vA * uAlpha);
  }
`;

export class Rain {
  private mat: THREE.ShaderMaterial;
  private lines: THREE.LineSegments;
  private travel = new THREE.Vector3();
  private box = new THREE.Vector3(64, 44, 64);

  constructor(scene: THREE.Scene, count: number, color: THREE.Color) {
    const random = makeRng(813);
    const seed = new Float32Array(count * 6);
    const end = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      const x = random(), y = random(), z = random();
      seed.set([x, y, z, x, y, z], i * 6);
      end[i * 2 + 1] = 1;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 6), 3));
    geo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 3));
    geo.setAttribute('aEnd', new THREE.BufferAttribute(end, 1));
    this.mat = new THREE.ShaderMaterial({
      vertexShader: RAIN_VERT,
      fragmentShader: RAIN_FRAG,
      transparent: true,
      depthWrite: false,
      uniforms: {
        uBox: { value: this.box },
        uOff: { value: new THREE.Vector3() },
        uStreak: { value: new THREE.Vector3(0, 0.4, 0) },
        uCam: { value: new THREE.Vector3() },
        uColor: { value: color },
        uAlpha: { value: 0 },
      },
    });
    this.lines = new THREE.LineSegments(geo, this.mat);
    this.lines.frustumCulled = false;
    this.lines.renderOrder = 8;
    this.lines.visible = false;
    scene.add(this.lines);
  }

  reset(): void { this.travel.set(0, 0, 0); }

  /**
   * `amount` 0..1 (0 hides it); `camVel` the camera's velocity, m/s; the
   * wind carries the drops.
   */
  update(cam: THREE.Vector3, camVel: THREE.Vector3, amount: number, dt: number, windX: number, windZ: number): void {
    this.lines.visible = amount > 0.01;
    if (!this.lines.visible) return;
    const u = this.mat.uniforms;
    const b = this.box;
    // drops fall at ~9 m/s and ride the wind
    this.travel.x = (this.travel.x + windX * dt) % b.x;
    this.travel.y = (this.travel.y - 9 * dt) % b.y;
    this.travel.z = (this.travel.z + windZ * dt) % b.z;
    const wrap = (v: number, m: number): number => ((v % m) + m) % m;
    u.uOff.value.set(wrap(this.travel.x - cam.x, b.x), wrap(this.travel.y - cam.y, b.y), wrap(this.travel.z - cam.z, b.z));
    u.uCam.value.copy(cam);
    // the streak lies along the drop's motion relative to the eye, one
    // 30th of a second long (capped: at jet speeds it is a blur, not a spear)
    const rx = windX - camVel.x;
    const ry = -9 - camVel.y;
    const rz = windZ - camVel.z;
    const sp = Math.hypot(rx, ry, rz);
    const len = Math.min(sp / 30, 7) / Math.max(sp, 0.001);
    u.uStreak.value.set(-rx * len, -ry * len, -rz * len);
    u.uAlpha.value = 0.34 * amount;
  }
}
