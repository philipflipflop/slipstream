/** Surface-bounded atmospheric transport, cloud fields and local rain streaks. */
import * as THREE from 'three';
import { makeRng } from '../core/math';
import { WeatherAtlas, WEATHER_UV } from './weatherAtlas';
import type { Quality } from '../save';
import {
  WeatherPreset, CloudFields, makeCloudFields, deckDensity, deckSurfaces, fogDensity, rainFootprint,
  moistureAt, terrainMoisture, CUMULUS_CELL, cumulusHull, cumulusDistance, FOG_CELL, FOG_WAVES, FOG_CEILING,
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
  // Integral of smoothstep(0,soft,x). Its divided difference is the mean
  // density across an entire segment, even if both ends lie outside a fringe.
  float densityPrimitive(float x, float soft) {
    float u = clamp(x/soft,0.0,1.0);
    return soft*u*u*u*(1.0-0.5*u) + max(0.0,x-soft);
  }
  float meanDensity(float a,float b,float soft) {
    if (max(a,b)<=0.0) return 0.0;
    if (min(a,b)>=soft) return 1.0;
    if (abs(b-a)<0.5) return smoothstep(0.0,soft,0.5*(a+b));
    return clamp((densityPrimitive(b,soft)-densityPrimitive(a,soft))/(b-a),0.0,1.0);
  }
  const mat2 DROT = mat2(${f1(DETAIL_COS * DETAIL_SCALE)}, ${f1(DETAIL_SIN * DETAIL_SCALE)}, ${f1(-DETAIL_SIN * DETAIL_SCALE)}, ${f1(DETAIL_COS * DETAIL_SCALE)});

  // weather.deckSurfaces, per pixel. fl = how far the geometry has relaxed
  // onto the mean surfaces; ht = the top with its full relief (lighting).
  void surf(in vec2 xz, in float lod, in float fl, out float yt, out float yb, out float ht) {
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
    if (wxDeck.z < 0.99) {
      float th = 1.0 - wxDeck.z;
      float cov = smoothstep(th - EDGE, th + EDGE, a.r);
      if (cov < 0.002) {
        yt = mid - 1.0;
        yb = mid + 1.0;
        ht = mid;
        return;
      }
      e = cov * (2.0 - cov);
    }
    vec3 b = textureLod(wxField, DROT * uv + vec2(${f1(DETAIL_OFF[0])}, ${f1(DETAIL_OFF[1])}), lod + ${f1(Math.log2(DETAIL_SCALE))}).rgb;
    ht = wxDeck.y - amp * (1.0 - mix(a.g, b.g, wxLumpy)) + tw;
    float hb = wxDeck.x + wxShape.z * smoothstep(0.25, 0.8, b.r);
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
    float a = -y / dy;
    #ifdef WX_FOG
      float b = (${f1(FOG_CEILING)} - y) / dy;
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
  float lowLight = 0.0;
  float lowDensity(vec3 p, float range, float halfDy, out float light) {
    vec2 q = p.xz + wxDrift;
    light = 0.0;
    #ifdef WX_FOG
      vec2 uv = (p.xz / wxCell - wxGrid.xy + 0.5) / wxGrid.z;
      // This band ends inside every position of the sliding moisture grid.
      // Its integer-cell updates cannot change a distant bank in one frame.
      float moisture = mix(textureLod(wxTerrain,uv,0.0).r,0.35,smoothstep(12000.0,18000.0,range));
      float waves = 0.52 + 0.24 * cos(dot(q, vec2(0.00062, 0.00031)))
        + 0.18 * cos(dot(q, vec2(-0.00017, 0.00115))) + 0.06 * sin(dot(q, vec2(0.0027, 0.0017)));
      float bank = smoothstep(0.27, 0.76, waves + moisture * 0.24);
      float ripple = 0.0, slope = 0.0;
      ${FOG_WAVES.map(([amp,kx,kz,phase]) => `{
        vec2 k = vec2(${fe(kx)},${fe(kz)});
        float angle = dot(q,k)+${f1(phase)};
        ripple += ${f1(amp)}*sin(angle);
        slope += ${f1(amp)}*cos(angle)*dot(k,wxSunDir.xz);
      }`).join('\n')}
      float top = 40.0 + (128.0+ripple)*bank + 50.0*moisture;
      light = mix(0.36,clamp(0.62-1.8*slope,0.25,0.88),smoothstep(top-85.0,top-10.0,p.y));
      return wxDeck.w*bank*meanDensity(top-p.y-halfDy,top-p.y+halfDy,55.0);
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
        float binWidth = lowBins[i] - (i>0 ? lowBins[i-1] : 0.0);
        float spacing = binWidth / clamp(ceil(binWidth/320.0),1.0,48.0);
        for (int j=0; j<48; j++) {
          float begin = last + float(j)*spacing;
          if (begin>=end || tau>12.0) break;
          float ds = min(spacing,end-begin), t = begin+0.5*ds;
          float light;
          float extinction = lowDensity(cameraPosition+d*t,t,abs(d.y)*ds*0.5,light)*ds;
          lowLight += exp(-tau)*(1.0-exp(-extinction))*light;
          tau += extinction;
        }
      }
      float value = 1.0 - exp(-0.32*tau);
      if (i<4) nearDepths[i] = value;
      else farDepths[i-4] = value;
      last = end;
    }
    lowLight /= max(1.0-exp(-tau),0.001);
  }
`;

const SHAPES = /* glsl */ `
#ifdef WX_CUMULUS
float wxRandom(ivec2 cell, uint salt) {
  uint n = uint(cell.x) * 1597334677u ^ uint(cell.y) * 3812015801u ^ salt;
  n = (n ^ (n >> 16u)) * 2246822519u;
  return float(n >> 8u) / 16777216.0;
}

uniform highp sampler3D wxHull;
const vec3 hullLo = vec3(-1.4,-0.28,-1.4);
const vec3 hullSpan = vec3(2.8,1.64,2.8);
const float cellSize = ${f1(CUMULUS_CELL)};

struct CumulusCell {
  vec3 centre;
  vec3 size;
  mat2 rotation;
};
CumulusCell cumulusCell(ivec2 cell) {
  float a = wxRandom(cell,19u), b = wxRandom(cell,71u), c = wxRandom(cell,103u);
  vec2 centre = (vec2(cell)+0.5)*cellSize + (vec2(b,c)-0.5)*430.0 - wxDrift;
  float angle = a*6.283185, cs = cos(angle), sn = sin(angle);
  float width = 450.0+b*510.0;
  return CumulusCell(vec3(centre.x,960.0+100.0*a,centre.y),
    vec3(width,290.0+c*c*640.0,width),mat2(cs,sn,-sn,cs));
}
vec3 rotateCell(CumulusCell cell, vec3 v) {
  vec2 rotated = cell.rotation*v.xz;
  return vec3(rotated.x,v.y,rotated.y);
}
float cumulusSample(CumulusCell cell, vec3 local, float footprint, out vec3 normal) {
  vec3 uv = (local-hullLo)/hullSpan;
  vec4 hull = textureLod(wxHull,uv,0.0);
  float base = local.y*cell.size.y;
  vec2 horizontal = transpose(cell.rotation)*(local.xz*cell.size.xz);
  float detail = sin(horizontal.x*0.016+horizontal.y*0.008)*sin(base*0.019-horizontal.y*0.012);
  float folds = cos(horizontal.y*0.027+base*0.014)*sin(horizontal.x*0.022-base*0.018);
  float fine = 1.0-smoothstep(15.0,95.0,footprint);
  float sd = (hull.r-0.5)*1.4*min(cell.size.x,cell.size.y) + fine*(29.0*detail+12.0*folds);
  float bottom = -base + 9.0*detail*fine;
  normal = sd>bottom ? normalize((hull.gba*2.0-1.0)/cell.size) : vec3(0,-1,0);
  return max(sd,bottom);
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
  float a = (910.0-cameraPosition.y)/d.y, b = (2090.0-cameraPosition.y)/d.y;
  float start = max(0.0,min(a,b)), end = min(min(limit,64000.0),max(a,b));
  if (start>=end) return;
  vec3 startPoint = cameraPosition+d*start;
  vec2 q = startPoint.xz+wxDrift;
  ivec2 stride = ivec2(sign(d.xz));
  ivec2 index = ivec2(floor(q/cellSize));
  vec2 boundary = (vec2(index)+step(vec2(0),d.xz))*cellSize;
  vec2 inv = 1.0/max(abs(d.xz),vec2(1e-9));
  vec2 crossing = start+abs(boundary-q)*inv;
  if (stride.x==0) crossing.x=1e20;
  if (stride.y==0) crossing.y=1e20;
  float t = start, T = 1.0, moment = 0.0;
  vec3 scatter = vec3(0);
  // Walk actual cell boundaries. Empty foreground can never use up a
  // detail-step budget and leave distant clouds half drawn.
  for (int i=0; i<42; i++) {
    float next = min(end,min(crossing.x,crossing.y));
    CumulusCell cell = cumulusCell(index);
    vec3 localOrigin = rotateCell(cell,cameraPosition-cell.centre)/cell.size;
    vec3 v = rotateCell(cell,d)/cell.size;
    vec3 reciprocal = mix(vec3(-1),vec3(1),greaterThanEqual(v,vec3(0)))/max(abs(v),vec3(1e-12));
    vec3 ta = (hullLo-localOrigin)*reciprocal, tb = (hullLo+hullSpan-localOrigin)*reciprocal;
    vec3 nearT = min(ta,tb), farT = max(ta,tb);
    float lo = max(t,max(nearT.x,max(nearT.y,nearT.z)));
    float hi = min(next,min(farT.x,min(farT.y,farT.z)));
    if (hi>lo) {
      vec3 sun = rotateCell(cell,wxSunDir);
      float anchor = dot(cell.centre-cameraPosition,d);
      float footprint = max(0.0,anchor)*wxPixelAngle;
      float ds = max((hi-lo)/48.0,38.0+footprint*0.60);
      // Quadrature planes travel with the cloud. Integrate partial cells at
      // both ends so entering a cloud or changing view never pops a sample.
      float s = lo, plane = anchor+(floor((lo-anchor)/ds)+1.0)*ds;
      for (int j=0; j<50; j++) {
        float stop = min(hi,plane), mid = (s+stop)*0.5;
        vec3 n;
        float sd = cumulusSample(cell,localOrigin+v*mid,footprint,n);
        float blur = min(90.0,footprint*0.35);
        float rho = 1.0-smoothstep(-45.0-blur,32.0+blur,sd);
        float absorb = 1.0-exp(-rho*(stop-s)*wxDeck.w);
        if (absorb>0.0) {
          float upper = smoothstep(980.0,1540.0,cameraPosition.y+d.y*mid);
          float direct = clamp(0.38+0.69*dot(n,sun),0.0,1.0);
          float rim = pow(max(dot(d,wxSunDir),0.0),7.0)*(1.0-rho);
          vec3 light = mix(wxShade*0.90,wxLit,clamp(0.14+0.55*direct+0.22*upper+0.22*rim,0.0,1.0));
          float hazeEnd = min(wxFogFar,64000.0);
          light = mix(light,wxFogColor,smoothstep(min(wxFogNear,0.65*hazeEnd),hazeEnd,mid));
          entry = min(entry,s);
          moment += T*absorb*mid;
          scatter += T*absorb*light;
          T *= 1.0-absorb;
        }
        if (stop>=hi || T<0.002) break;
        s = stop; plane += ds;
      }
    }
    if (next>=end || T<0.002) break;
    bvec2 advance = lessThanEqual(crossing,crossing.yx);
    if (advance.x) { index.x+=stride.x; crossing.x+=cellSize*inv.x; }
    if (advance.y) { index.y+=stride.y; crossing.y+=cellSize*inv.y; }
    t = next;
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
    #ifndef WX_PATCHY
      float aCore = (wxDeck.x+wxShape.z+wxShape.w-ori.y)/d.y;
      float bCore = (wxDeck.y-wxShape.x-wxShape.w-ori.y)/d.y;
      float front = max(t0,min(aCore,bCore)), back = min(tEnd,max(aCore,bCore));
      // Use the ray budget on the ragged surface we can see. Eight optical
      // depths inside the guaranteed core, transmission is below one part in 2900.
      if (back-front > 8.0/wxDeck.w) tEnd = min(tEnd,front+8.0/wxDeck.w);
    #else
      tEnd = min(tEnd,wxFogFar);
      if (tEnd<=t0) return;
    #endif

    // one pixel as a tangent, and how much longer than wide its footprint
    // on a level surface is (1.8 straight down … 20 at the horizon)
    float pix = wxPixelAngle;
    float foot1 = pix * (1.2 + 0.6 / (abs(d.y) + 0.03));
    float aoLo = wxDeck.y - wxShape.x;
    float aoK = 1.0 / wxShape.x;   // across the relief of the general top: towers are simply brightest

    float t = t0;
    float T = 1.0;        // transmittance so far
    float sT = 0.0;       // Σ weight × distance / light / height / thickness
    float sIll = 0.0;
    float sAo = 0.0;
    float sThick = 0.0;
    // Treat top and base as two locally linear height fields. Clip each ray
    // interval against BOTH, then integrate its diffuse edges analytically.
    // A grazing ray can cross a whole layer between two clear endpoints.
    float yt,yb,ht;
    float horizontal = max(length(d.xz),0.02);
    float growth = max(0.027, exp(log((tEnd+1300.0)/(t0+1300.0))/float(wxBudget))-1.0);
    float lod = clamp(log2(max(t*foot1,1.0)/TEXEL),0.0,8.0);
    surf((ori+d*t).xz,lod,smoothstep(0.5,1.0,t/wxFlat),yt,yb,ht);
    for (int i=0; i<64; i++) {
      if (i>=wxBudget || t>=tEnd || T<0.002) break;
      float next = min(tEnd,t+growth*(1300.0+t)/horizontal);
      vec3 p = ori+d*t, q = ori+d*next;
      float nextTop,nextBase,nextHeight;
      float foot = max(next*foot1,(next-t)*horizontal*0.75);
      lod = clamp(log2(max(foot,1.0)/TEXEL),0.0,8.0);
      surf(q.xz,lod,smoothstep(0.5,1.0,next/wxFlat),nextTop,nextBase,nextHeight);
      vec2 m0 = vec2(yt-p.y,p.y-yb), m1 = vec2(nextTop-q.y,q.y-nextBase);
      if (all(greaterThan(max(m0,m1),vec2(0)))) {
        vec2 change = m1-m0;
        vec2 crossAt = -m0 / mix(vec2(1),change,greaterThan(abs(change),vec2(1e-6)));
        vec2 enter = mix(vec2(0),crossAt,lessThan(m0,vec2(0)));
        vec2 leave = mix(vec2(1),crossAt,lessThan(m1,vec2(0)));
        float lo = max(0.0,max(enter.x,enter.y)), hi = min(1.0,min(leave.x,leave.y));
        if (hi>lo) {
          float split = lo;
          if (abs(change.x-change.y)>1e-5) split = clamp((m0.y-m0.x)/(change.x-change.y),lo,hi);
          vec2 low = m0+lo*change, high = m0+hi*change, middle = m0+split*change;
          float m = min(middle.x,middle.y);
          float tau = wxDeck.w*(next-t)*(
            (split-lo)*meanDensity(min(low.x,low.y),m,wxShape.w) +
            (hi-split)*meanDensity(m,min(high.x,high.y),wxShape.w));
          float w = T*(1.0-exp(-tau));
          float location = mix(lo,hi,tau<0.08 ? 0.5-tau/12.0 : 1.0/tau-1.0/(exp(min(tau,20.0))-1.0));
          float depth = mix(t,next,location), top = mix(yt,nextTop,location), base = mix(yb,nextBase,location);
          float y = ori.y + depth*d.y;
          float light = exp(-max(0.0,top-y)*INV_ABSORB);
          // Broken flanks can be lit from the side above their shaded bases.
          light = mix(light,max(light,smoothstep(0.25,0.85,(y-base)/max(1.0,top-base))),
            0.45*(1.0-smoothstep(160.0,600.0,top-base)));
          sT += w*depth;
          sIll += w*light;
          sAo += w*clamp((mix(ht,nextHeight,location)-aoLo)*aoK,0.0,1.0);
          sThick += w*under(top,base);
          if (tau>0.00001) entry = min(entry,mix(t,next,lo));
          T -= w;
        }
      }
      t = next; yt = nextTop; yb = nextBase; ht = nextHeight;
    }
    // A solid deck has a continuous, full-density core even if a grazing
    // ray spent its sampling budget tracing the relief on top.
    #ifndef WX_PATCHY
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
    // Diffuse skylight below a deck averages over the surrounding cloud.
    // Fine scud still shapes the extinction, but its individual crests
    // should not carry bright outlines when seen from underneath.
    vec3 q = ori + d*tc;
    float foot = tc*foot1;
    float surfaceLod = clamp(log2(max(foot,1.0)/TEXEL),0.0,8.0), h0;
    surf(q.xz,max(surfaceLod,3.6),smoothstep(0.5,1.0,tc/wxFlat),yt,yb,h0);
    vec3 col = wxShade * (1.08 - 0.10*sThick/w - 0.24*under(yt,yb));
    if (ill > 0.02) {
      // the lit top: bright domes over dimmer valleys, modelled by the sun.
      // The slope is taken across more than a texel (and more than the
      // footprint): finer, and every texel edge is a crease
      float e = max(${f1((FIELD_TILE / FIELD_N) * 1.5)}, foot * 1.5);
      float hx, hz;
      surf(q.xz, surfaceLod, 0.0, yt, yb, h0);
      surf(q.xz + vec2(e, 0.0), surfaceLod, 0.0, yt, yb, hx);
      surf(q.xz + vec2(0.0, e), surfaceLod, 0.0, yt, yb, hz);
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
  in vec3 weatherDirection;
  out vec3 direction;
  out vec2 plane;
  void main() {
    plane = position.xy;
    direction = weatherDirection;
    gl_Position = vec4(plane, 0.0, 1.0);
  }
`;
const DEPTH_CODEC = /* glsl */ `
  vec2 encodeDistance(float t,float weight) {
    float n = clamp(log2(1.0 + t) / 19.0, 0.0, 1.0) * weight * 255.0;
    return vec2(floor(n)/255.0, fract(n));
  }
  float decodeDistance(vec2 rg,float weight) {
    float n = dot(rg, vec2(1.0, 1.0/255.0)) / max(weight,0.001);
    return exp2(19.0 * min(n,1.0)) - 1.0;
  }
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
    layout(location=2) out vec4 fogLight;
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
    #ifdef WX_FOG
      fogLight = vec4(lowLight,0,0,1);
    #endif
    #ifndef WX_FOG
      radiance = cloud;
      // Filter hit depths with the same coverage as the radiance. An empty
      // neighbour supplies zero weight when a foreground surface meets an edge.
      float weight = floor(cloud.a*255.0+0.5)/255.0;
      float path = max(meanDepth-entry,0.0);
      #ifdef WX_RAIN
        depths = vec4(encodeDistance(entry,weight),weight*log2(1.0+path)/19.0,lowLight);
      #else
        depths = vec4(encodeDistance(entry,weight),encodeDistance(path,weight));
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
      CumulusCell cell = cumulusCell(ivec2(floor((p+wxDrift)/cellSize)));
      vec3 local = rotateCell(cell,vec3(p.x,1160.0,p.y)-cell.centre)/cell.size;
      vec3 normal;
      float sd = cumulusSample(cell,local,0.0,normal);
      float shade = 1.0 - smoothstep(-65.0,130.0,sd);
    #else
      float yt,yb,ht;
      surf(p,1.5,0.0,yt,yb,ht);
      float shade = smoothstep(0.0,330.0,yt-yb);
    #endif
    result = vec4(shade);
  }
`;
const COMPOSITE = /* glsl */ `
  uniform sampler2D wxCloud, wxDepths, wxLowNear, wxLowFar, wxShadow;
  uniform sampler2D wxFogLighting;
  uniform vec2 wxDrift, wxShadowCentre;
  uniform vec4 wxDeck, wxShape;
  uniform vec3 wxShade, wxLit, wxSunDir, wxFogColor;
  uniform float wxFogFar;
  ${DEPTH_CODEC}
  ${LOW_GEOMETRY}
  ${WEATHER_UV}
  float opticalDepth(vec4 first, vec4 last, vec2 span, float distance) {
    float path = min(span.y, distance) - span.x;
    if (path <= 0.0) return 0.0;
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
    float distance = length(ray);
    vec3 d = ray / max(distance,0.0001);
    vec2 uv = weatherUV(d);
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
      vec4 nearDepths = texture2D(wxLowNear,uv), farDepths = texture2D(wxLowFar,uv);
      vec2 span = lowSegment(cameraPosition.y,dy);
      float lowTau = opticalDepth(nearDepths,farDepths,span,distance)*lampScale;
      #ifdef WX_FOG
        float sunward = pow(max(dot(d,wxSunDir),0.0),6.0);
        vec3 mist = mix(wxShade,wxLit,clamp(texture2D(wxFogLighting,uv).r+0.2*sunward,0.0,1.0));
        return wxMix(mist,source,exp(-lowTau));
      #else
        vec4 depths = texture2D(wxDepths,uv);
        vec3 shower = mix(wxShade*vec3(0.48,0.54,0.64), mix(wxFogColor,wxLit,0.35), depths.a);
        float rainInFront = lowTau;
      #endif
    #endif
    #ifndef WX_FOG
      vec4 cloud = texture2D(wxCloud,uv);
      if (cloud.a>0.001) {
        float opacity = cloud.a;
        #ifdef WX_RAIN
          float front = decodeDistance(depths.rg,cloud.a);
          if (front < min(span.y,distance)) {
            rainInFront = min(lowTau,opticalDepth(nearDepths,farDepths,span,front)*lampScale);
            source = wxMix(shower,source,exp(rainInFront-lowTau));
          }
        #endif
        if (surface || lamp>0.0) {
          #ifndef WX_RAIN
            vec4 depths = texture2D(wxDepths,uv);
            float front = decodeDistance(depths.rg,cloud.a);
          #endif
          #ifdef WX_RAIN
            float meanPath = exp2(19.0*min(depths.b/cloud.a,1.0))-1.0;
          #else
            float meanPath = decodeDistance(depths.ba,cloud.a);
          #endif
          float lengthScale = max(1.0/wxDeck.w,meanPath);
          opacity = min(opacity,1.0-exp(-max(distance-front,0.0)/lengthScale));
        }
        float trans = 1.0-opacity;
        if (lamp>0.0) trans = pow(trans,lampScale);
        source = wxMix(cloud.rgb/cloud.a, source, trans);
      }
      #ifdef WX_RAIN
        source = wxMix(shower,source,exp(-rainInFront));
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

// The six lobes and their lighting normals are identical in each cloud's unit
// frame. Trilinear interpolation needs one small RGBA8 read per density sample.
function cumulusTexture(): THREE.Data3DTexture {
  const n = 48, values = new Float32Array(n**3), data = new Uint8Array(n**3*4);
  const at = (x: number,y: number,z: number) => (z*n+y)*n+x;
  for (let z=0; z<n; z++) for (let y=0; y<n; y++) for (let x=0; x<n; x++)
    values[at(x,y,z)] = cumulusHull(-1.4+2.8*(x+0.5)/n,-0.28+1.64*(y+0.5)/n,-1.4+2.8*(z+0.5)/n);
  for (let z=0; z<n; z++) for (let y=0; y<n; y++) for (let x=0; x<n; x++) {
    const i = at(x,y,z);
    const gx = (values[at(Math.min(n-1,x+1),y,z)]-values[at(Math.max(0,x-1),y,z)])/2.8;
    const gy = (values[at(x,Math.min(n-1,y+1),z)]-values[at(x,Math.max(0,y-1),z)])/1.64;
    const gz = (values[at(x,y,Math.min(n-1,z+1))]-values[at(x,y,Math.max(0,z-1))])/2.8;
    const len = Math.max(1e-8,Math.hypot(gx,gy,gz));
    data[4*i] = Math.round(255*THREE.MathUtils.clamp(0.5+values[i]/1.4,0,1));
    data[4*i+1] = Math.round(127.5*(1+gx/len));
    data[4*i+2] = Math.round(127.5*(1+gy/len));
    data[4*i+3] = Math.round(127.5*(1+gz/len));
  }
  const texture = new THREE.Data3DTexture(data,n,n,n);
  texture.format = THREE.RGBAFormat;
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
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
  private atlas?: WeatherAtlas;
  private viewport = new THREE.Vector4();
  private viewRays = new THREE.Matrix3();
  private shadowScene?: THREE.Scene;
  private shadowTarget?: THREE.WebGLRenderTarget;
  private shadowCentre = new THREE.Vector2(Infinity, Infinity);
  private fallShear = new THREE.Vector2();
  private faceSize = 352;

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
      wxHull: { value: deck.cumulus ? cumulusTexture() : null },
      wxDrift: { value: this.drift },
      wxDeck: { value: new THREE.Vector4(deck.base, deck.top, deck.cover, VIS_EXTINCTION / wx.cloudVis) },
      wxShape: { value: new THREE.Vector4(deck.relief, deck.towers, deck.ragged, deck.soft) },
      wxMean: { value: new THREE.Vector2(deck.top - MEAN_TOP * deck.relief, deck.base + MEAN_BASE * deck.ragged) },
      wxThick: { value: new THREE.Vector3(deck.cover < 0.99 ? 0 : deck.top - deck.relief - deck.base - deck.ragged,
        1 / (deck.cover < 0.99 ? deck.top - deck.base + deck.towers : deck.relief + deck.towers * 0.6 + deck.ragged),
        1 / Math.max(deck.ragged, 1)) },
      wxLumpy: { value: deck.lumpy }, wxFlat: { value: 40000 },
      wxLit: { value: lit }, wxShade: { value: shade }, wxSunDir: { value: sunDir },
      wxFogColor: { value: fogColor }, wxFogNear: { value: 2000 }, wxFogFar: { value: 7000 },
      wxBudget: { value: 64 },
      wxRainSigma: { value: VIS_EXTINCTION / wx.vis }, wxPixelAngle: { value: 0.002 },
      wxGrid: { value: new THREE.Vector4(0, 0, this.gridSize, 0) }, wxTerrain: { value: this.gridTexture },
      wxShower: { value: wx.rain ? showerTexture() : null }, wxFallShear: { value: this.fallShear },
      wxFaceSize: { value: this.faceSize }, wxShadowCentre: { value: this.shadowCentre },
      wxViewRays: { value: this.viewRays },
    };
    const targetOptions = { depthBuffer:false, minFilter:THREE.LinearFilter, magFilter:THREE.LinearFilter };
    this.fieldTarget = new THREE.WebGLRenderTarget(1, 1, { ...targetOptions, count: wx.rain ? 4 : wx.id==='fog' ? 3 : 2 });
    const textures = this.fieldTarget.textures;
    this.uniforms.wxCloud = { value:textures[0] };
    this.uniforms.wxDepths = { value:textures[1] };
    this.uniforms.wxLowNear = { value:textures[wx.rain ? 2 : 0] };
    this.uniforms.wxLowFar = { value:textures[wx.rain ? 3 : 1] };
    if (wx.id === 'fog') {
      textures[2].format = THREE.RedFormat;
      this.uniforms.wxFogLighting = { value:textures[2] };
    }
    const material = (code: string) => new THREE.ShaderMaterial({
      uniforms:this.uniforms, glslVersion:THREE.GLSL3, vertexShader:PASS_VERTEX,
      fragmentShader:this.flags + FIELD_GLSL + SHAPES + code,
      depthTest:false, depthWrite:false, blending:THREE.NoBlending, toneMapped:false,
    });
    this.atlas = new WeatherAtlas();
    const weatherPass = new THREE.Mesh(this.atlas.geometry,material(LOW_GEOMETRY + LOW_TRACE + CLOUD_TRACE + DEPTH_CODEC + PASS_FRAGMENT));
    weatherPass.frustumCulled = false;
    this.passScene.add(weatherPass);
    if (deck.cover < 0.99) {
      this.shadowTarget = new THREE.WebGLRenderTarget(192,192,targetOptions);
      this.uniforms.wxShadow = { value:this.shadowTarget.texture };
      const triangle = new THREE.BufferGeometry();
      triangle.setAttribute('position', new THREE.Float32BufferAttribute([-1,-1,0, 3,-1,0, -1,3,0],3));
      const shadowMesh = new THREE.Mesh(triangle,material(SHADOW_FRAGMENT));
      shadowMesh.frustumCulled = false;
      this.shadowScene = new THREE.Scene();
      this.shadowScene.add(shadowMesh);
    }
  }

  setQuality(quality: Quality): void {
    if (!this.wx.deck) return;
    this.uniforms.wxBudget.value = quality === 'low' ? 48 : 64;
    this.faceSize = {low:256,medium:352,high:448}[quality];
    this.uniforms.wxFaceSize.value = this.faceSize;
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
    if (!this.fieldTarget || !this.atlas) return;
    const stride = this.faceSize+2;
    this.fieldTarget.setSize(3*stride,2*stride);
    camera.updateMatrixWorld();
    // A large triangle's interpolated position can wander by metres on the
    // coarse-depth path. Use its depth only. Reconstruct its world direction
    // per pixel, including off-centre projections, just as the water shader does.
    const vp = renderer.getCurrentViewport(this.viewport);
    const p = camera.projectionMatrix.elements, m = camera.matrixWorld.elements;
    const rays = this.viewRays.elements;
    for (let i=0; i<3; i++) {
      const right = m[i] / p[0], up = m[i+4] / p[5];
      rays[i] = 2*right/vp.z;
      rays[i+3] = 2*up/vp.w;
      rays[i+6] = right*(p[8]-1) + up*(p[9]-1) - m[i+8] - vp.x*rays[i] - vp.y*rays[i+3];
    }
    this.atlas.select(camera,this.faceSize);
    this.uniforms.wxPixelAngle.value = 2/this.faceSize;
    const previous = renderer.getRenderTarget();
    if (this.shadowTarget && this.shadowScene) {
      const cx = 2000*Math.round((camera.position.x+this.drift.x)/2000);
      const cz = 2000*Math.round((camera.position.z+this.drift.y)/2000);
      if (cx !== this.shadowCentre.x || cz !== this.shadowCentre.y) {
        this.shadowCentre.set(cx,cz);
        renderer.setRenderTarget(this.shadowTarget);
        renderer.render(this.shadowScene,camera);
      }
    }
    renderer.setRenderTarget(this.fieldTarget);
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.render(this.passScene,camera);
    renderer.autoClear = autoClear;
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
        shader.vertexShader = 'varying float wxViewDepth;\n' + shader.vertexShader.replace('#include <fog_vertex>',
          '#include <fog_vertex>\n wxViewDepth = -mvPosition.z;');
        shader.fragmentShader = 'varying float wxViewDepth;\nuniform mat3 wxViewRays;\n' + shader.fragmentShader.replace('#include <fog_fragment>',
          '#include <fog_fragment>\n vec3 wxRay = (wxViewRays * vec3(gl_FragCoord.xy,1.0)) * wxViewDepth;\n gl_FragColor.rgb = weatherAlongRay(gl_FragColor.rgb, wxRay, ' +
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
