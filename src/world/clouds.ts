/** Surface-bounded atmospheric transport, cloud fields and local rain streaks. */
import * as THREE from 'three';
import { makeRng } from '../core/math';
import { AIR_SIZE, airBytes, AIR_GLSL, FOG_PHASE, SHOWER_PHASE } from './weatherPattern';
import { WeatherAtlas, WEATHER_ELEVATION, WEATHER_UV } from './weatherAtlas';
import type { Quality } from '../save';
import {
  WeatherPreset, CloudDeck, CloudFields, makeCloudFields, deckDensity, deckSurfaces, fogDensity, rainFootprint,
  moistureAt, terrainMoisture, makeCumulusFields, FAIR_MID, FOG_CELL, FOG_CEILING,
  VIS_EXTINCTION, weatherOffset, FIELD_N, FIELD_TILE, COVER_EDGE,
  DETAIL_SCALE, DETAIL_OFF, DETAIL_COS, DETAIL_SIN, MEAN_TOP, MEAN_BASE, CLOUD_ABSORB,
} from './weather';

const f1 = (v: number): string => v.toFixed(4);
const fe = (v: number): string => v.toExponential(8);
const DOMAIN_SIZE = 512;
const DOMAIN_CELL = 128;

const FIELD_GLSL = /* glsl */ `
  ${AIR_GLSL}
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
  uniform sampler2D wxLocalDomain;
  uniform vec2 wxDomainCentre;
  uniform bool wxDomainReady;

  vec3 cloudDomain(vec2 p) {
    // Many rays visit the same slowly varying air mass. The nearby cache
    // interpolates it on a world-fixed 128 m grid. Fade back to the exact
    // field well inside its rim, independent of when the cache recentres.
    vec2 delta = abs(p-(cameraPosition.xz+wxDrift));
    float range = max(delta.x,delta.y);
    if (!wxDomainReady || range>=28000.0) return weatherDomain(p);
    vec2 grid=(p-wxDomainCentre)/${f1(DOMAIN_CELL)}+${f1(DOMAIN_SIZE/2-0.5)};
    ivec2 cell=ivec2(floor(grid));
    vec2 f=fract(grid);
    // Keep the interpolation in highp. A half-float offset can be several
    // kilometres, where rounding the interpolated result would move a rim
    // in metre-sized steps on hardware that filters in half precision.
    vec3 lo=mix(texelFetch(wxLocalDomain,cell,0).xyz,texelFetch(wxLocalDomain,cell+ivec2(1,0),0).xyz,f.x);
    vec3 hi=mix(texelFetch(wxLocalDomain,cell+ivec2(0,1),0).xyz,texelFetch(wxLocalDomain,cell+ivec2(1,1),0).xyz,f.x);
    vec3 local=mix(lo,hi,f.y);
    local.xy+=p;
    if (range<=24000.0) return local;
    return mix(local,weatherDomain(p),smoothstep(24000.0,28000.0,range));
  }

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
    vec3 field = cloudDomain(q);
    vec2 uv = field.xy * INV_TILE;
    float reg = field.z;
    vec3 a = textureLod(wxField, uv, lod).rgb;
    #ifdef WX_CUMULUS
      yt = ${f1(FAIR_MID)} + 1000.0*a.g*(0.65+0.55*reg);
      yb = ${f1(FAIR_MID)} + 1000.0*a.r;
      ht = a.b; // sunlight on the local puff, filtered at the same footprint
      return;
    #endif
    float amp = wxShape.x * (wxDeck.z >= 0.99 ? 0.72+0.28*reg : 0.4+0.6*reg);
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
  #ifdef WX_RAIN
  bool showersHidden() {
    return cameraPosition.y>=wxDeck.x+wxShape.z+wxShape.w+8.0/wxDeck.w;
  }
  #endif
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
  uniform vec2 wxFallShear;
  float lowLight = 0.0;
  float lowDensity(vec3 p, float range, float halfDy, float footprint, out float light) {
    vec2 q = p.xz + wxDrift;
    light = 0.0;
    #ifdef WX_FOG
      vec2 uv = (p.xz / wxCell - wxGrid.xy + 0.5) / wxGrid.z;
      // This band ends inside every position of the sliding moisture grid.
      // Its integer-cell updates cannot change a distant bank in one frame.
      float moisture = mix(textureLod(wxTerrain,uv,0.0).r,0.35,smoothstep(12000.0,18000.0,range));
      vec2 pAir = weatherDomain(q).xy;
      float a = airNoise(mat2(0.86,-0.51,0.51,0.86)*pAir/vec2(4400,3700)+vec2(${FOG_PHASE})).r;
      float b = airNoise(mat2(0.42,0.91,-0.91,0.42)*pAir/vec2(1730,1900)).b;
      b = mix(b,0.5,smoothstep(650.0,2300.0,footprint));
      float bank = smoothstep(0.31,0.66,0.67*a+0.33*b+(moisture-0.35)*0.28);
      float top = 40.0+(110.0+36.0*b)*bank+50.0*moisture;
      light = mix(0.34,0.46+0.29*b,smoothstep(top-85.0,top-10.0,p.y));
      return wxDeck.w*bank*meanDensity(top-p.y-halfDy,top-p.y+halfDy,55.0);
    #else
      vec2 pAir=cloudDomain(q+wxFallShear*clamp(p.y,0.0,wxDeck.x+wxShape.z)).xy;
      vec2 axes=mat2(0.88,-0.48,0.48,0.88)*pAir;
      float broad=airNoise(axes/vec2(4900,2800)+vec2(${SHOWER_PHASE})).a;
      vec4 cell=airNoise(mat2(1,-0.38,0.38,1)*axes/vec2(2100,1460));
      float wet=smoothstep(0.46,0.64,0.62*broad+0.38*cell.r);
      float streak=airNoise(vec2(axes.x/1200.0+cell.g,axes.y/240.0+cell.b)).g;
      streak=mix(streak,0.5,smoothstep(110.0,480.0,footprint));
      light = mix(0.10 + 0.71*streak, 0.85, smoothstep(3000.0,12500.0,range));
      light *= 1.0 - 0.23*smoothstep(220.0,wxDeck.x+wxShape.z,p.y);
      return wxRainSigma * wet * (1.0 - smoothstep(4500.0, 16000.0, range));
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
          float footprint=max(t*wxPixelAngle,ds*length(d.xz));
          float extinction = lowDensity(cameraPosition+d*t,t,abs(d.y)*ds*0.5+t*wxPixelAngle*0.35,footprint,light)*ds;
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

const CLOUD_TRACE = /* glsl */ `
  // RGB is premultiplied radiance. Distances bound the approximation for
  // foreground geometry that ends partway through a sampled cloud.
  vec4 cloud = vec4(0.0);
  float entry = 300000.0;
  float meanDepth = 300000.0;
  float surfaceAngle;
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
      tEnd = min(tEnd, max(wxFogFar,85000.0));
      if (tEnd<=t0) return;
    #endif

    float foot1 = surfaceAngle;
    float aoLo = wxDeck.y - wxShape.x;
    float aoK = 1.0 / wxShape.x;   // across the relief of the general top: towers are simply brightest

    float t = t0;
    float T = 1.0;        // transmittance so far
    float sT = 0.0;       // Σ weight × distance / light / height / thickness
    float sIll = 0.0;
    float sAo = 0.0;
    float sThick = 0.0;
    #ifdef WX_CUMULUS
      vec3 fairRadiance=vec3(0.0);
    #endif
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
          #ifdef WX_CUMULUS
            // A near wisp and a cloud kilometres behind it receive their
            // own light. Their mean distance can fall in a clear gap.
            float direct=mix(ht,nextHeight,location);
            float up=smoothstep(0.0,0.85,(y-base)/max(1.0,top-base));
            vec3 lit=mix(wxShade*0.93,wxLit,clamp(0.17+0.47*light*direct+0.36*up,0.0,1.0));
            fairRadiance+=w*mix(lit,wxFogColor,smoothstep(wxFogNear,wxFogFar,depth));
          #else
          sIll += w*light;
          sAo += w*clamp((mix(ht,nextHeight,location)-aoLo)*aoK,0.0,1.0);
          sThick += w*under(top,base);
          #endif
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
    #ifdef WX_CUMULUS
      cloud=vec4(fairRadiance,w);
      meanDepth=tc;
      return;
    #endif
    float ill = sIll / w;
    // Diffuse skylight below a deck averages over the surrounding cloud.
    // Fine scud still shapes the extinction, but its individual crests
    // should not carry bright outlines when seen from underneath.
    vec3 q = ori + d*tc;
    float foot = tc*foot1;
    float surfaceLod = clamp(log2(max(foot,1.0)/TEXEL),0.0,8.0), h0;
    surf(q.xz,max(surfaceLod,4.7),smoothstep(0.5,1.0,tc/wxFlat),yt,yb,h0);
    float neighbourhood = h0;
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
      #ifdef WX_RAIN
        // Sky is obscured in a hollow. Compare its height with the local
        // cloud mass and the ridge toward the light, in metres.
        float ridge, sunRange = max(420.0,2.0*foot);
        vec2 sunward=wxSunDir.xz/max(0.01,length(wxSunDir.xz));
        surf(q.xz+sunward*sunRange,max(surfaceLod,2.0),0.0,yt,yb,ridge);
        float hollow=smoothstep(12.0,200.0,max(neighbourhood-h0,(ridge-h0)*0.70));
        float valley=clamp((wxDeck.y-h0)/wxShape.x,0.0,1.0);
        top=wxLit*(0.68+0.34*lam)*(1.0-0.24*valley-0.24*hollow);
      #endif
      col = mix(col, top, ill);
    }
    col = mix(col, wxFogColor, smoothstep(wxFogNear, wxFogFar, tc));

    cloud = vec4(col*w, w);
    meanDepth = tc;
  }

  #ifdef WX_PATCHY
  void tracePatchy(vec3 d) {
    float centre = 0.5*(wxDeck.x+wxDeck.y);
    float height = cameraPosition.y-centre;
    float high = smoothstep(wxDeck.y+wxShape.y,wxDeck.y+wxShape.y+650.0,cameraPosition.y);
    if (high<=0.0 || d.y>=0.0) {
      traceDeck(d,300000.0); return;
    }
    // At cruise the distant layer is curved. This stable form of the
    // ray/shell intersection also remains finite at the tangent.
    float dip = sqrt(2.0*height/6371000.0);
    float tangent = -d.y-dip;
    float spread = max(wxPixelAngle, (wxDeck.y-wxDeck.x)/(6371000.0*dip));
    float horizon = smoothstep(-spread,spread,tangent);
    float dist = 2.0*height / (-d.y+sqrt(max(0.0,d.y*d.y-dip*dip)));
    float footprint = dist*wxPixelAngle;
    float slant = max(0.07, sqrt(max(0.0,d.y*d.y-dip*dip)));
    float blend = high*max(smoothstep(150.0,600.0,footprint/sqrt(slant)),smoothstep(51000.0,80000.0,dist));
    if (blend<1.0) traceDeck(d,300000.0);
    if (blend<=0.0) return;
    if (horizon<=0.0) { cloud*=1.0-blend; return; }
    // Mip alpha is the area actually occupied by cloud. A subpixel cloud
    // contributes its share even after its individual silhouette disappears.
    // Three footprints along the slant path preserve regional clearings.
    vec2 centreXZ = cameraPosition.xz+wxDrift+d.xz*dist;
    float extent = (wxDeck.y-wxDeck.x)*0.5/slant;
    float lod = clamp(log2(max(max(footprint,0.48*extent),TEXEL)/TEXEL),0.0,9.0);
    float coverage=0.0;
    for (int i=-1;i<=1;i++) {
      vec2 p=centreXZ+float(i)*extent*d.xz;
      coverage+=textureLod(wxField,cloudDomain(p).xy*INV_TILE,lod).a/3.0;
    }
    float alpha=(1.0-pow(max(0.0,1.0-coverage),1.0+extent/540.0))*horizon;
    vec3 tint=mix(wxFogColor,wxLit*(0.78+0.14*coverage),exp(-dist/94000.0));
    float local = (1.0-blend)*cloud.a, distant = blend*alpha;
    cloud = vec4((1.0-blend)*cloud.rgb+distant*tint,local+distant);
    if (cloud.a>0.0001) {
      // Scene depth is in the simulator's flat tangent space, including the
      // analytic water sheet. Compare both surfaces in those coordinates.
      float sceneDistance = height/(-d.y);
      entry=(local*entry+distant*max(0.0,sceneDistance-extent))/cloud.a;
      meanDepth=(local*meanDepth+distant*sceneDistance)/cloud.a;
    }
  }
  #endif
`;

/** The three fields as one half-float RGBA texture with its own (box) mips. */
function fieldTexture(f: CloudFields, deck: CloudDeck, sun: THREE.Vector3): THREE.DataTexture {
  const half = THREE.DataUtils.toHalfFloat;
  let n = FIELD_N;
  let level = new Float32Array(n * n * 4);
  for (let i = 0; i < n * n; i++) {
    level[i * 4] = f.cover[i];
    level[i * 4 + 1] = f.lump[i];
    level[i * 4 + 2] = f.tower[i];
    if (deck.cumulus) {
      const x=i%n, z=Math.floor(i/n), mask=n-1;
      const dx=1000*(f.lump[z*n+((x-1)&mask)]-f.lump[z*n+((x+1)&mask)]);
      const dz=1000*(f.lump[((z-1)&mask)*n+x]-f.lump[((z+1)&mask)*n+x]);
      const dy=2*FIELD_TILE/n;
      level[i*4+2]=THREE.MathUtils.clamp(0.32+0.76*(sun.x*dx+sun.y*dy+sun.z*dz)/Math.hypot(dx,dy,dz),0,1);
    }
    level[i * 4 + 3] = deck.cumulus ? THREE.MathUtils.smoothstep(f.lump[i]-f.cover[i],0,0.09) :
      THREE.MathUtils.smoothstep(f.cover[i],1-deck.cover-COVER_EDGE,1-deck.cover+COVER_EDGE);
  }
  const mips: { data: Uint16Array; width: number; height: number }[] = [];
  for (;;) {
    const px = Uint16Array.from(level,half);
    mips.push({ data: px, width: n, height: n });
    if (n === 1) break;
    const m = n >> 1;
    const next = new Float32Array(m * m * 4);
    for (let y = 0; y < m; y++) {
      for (let x = 0; x < m; x++) {
        for (let c = 0; c < 4; c++) {
          const i = (y * 2 * n + x * 2) * 4 + c;
          next[(y * m + x) * 4 + c] = 0.25 * (level[i] + level[i + 4] + level[i + n * 4] + level[i + n * 4 + 4]);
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
  in vec4 weatherDirection;
  out vec4 direction;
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
  in vec4 direction;
  ${WEATHER_ELEVATION}
  uniform float wxFloatWeather;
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
  #ifndef WX_FOG
  void sampleDeck(vec3 d) {
    cloud=vec4(0.0); entry=300000.0; meanDepth=300000.0;
    if (abs(d.y)<1e-5) d.y = d.y<0.0 ? -1e-5 : 1e-5;
    #ifdef WX_PATCHY
      tracePatchy(d);
    #else
      traceDeck(d, 300000.0);
    #endif
  }
  #endif
  void main() {
    vec3 cube = direction.xyz;
    if (direction.w>0.5) cube.y=weatherElevation(cube.y);
    vec3 d = normalize(cube);
    // Project both edges of this angular texel onto the layer. Filtering
    // after tracing cannot remove detail that aliased during this projection.
    vec3 dx=dFdx(d), dy=dFdy(d);
    vec2 tilt=d.xz*(sign(d.y)/max(abs(d.y),0.018));
    surfaceAngle=max(length(dx.xz-tilt*dx.y),length(dy.xz-tilt*dy.y));
    #ifndef WX_FOG
      // Two quadrature points straddle the pixel along its long projected
      // axis. Average radiance and opacity before reconstructing the image.
      vec3 axis = abs(dx.y)>abs(dy.y) ? dx : dy;
      vec3 offset = axis*(0.288675*(1.0-smoothstep(0.4,0.65,abs(d.y))));
      sampleDeck(normalize(d-offset));
      if (abs(d.y)<0.65) {
        vec4 firstCloud=cloud;
        vec2 firstDepth=vec2(entry,meanDepth);
        sampleDeck(normalize(d+offset));
        vec2 depthsMean=mix(firstDepth,vec2(entry,meanDepth),cloud.a/max(firstCloud.a+cloud.a,1e-8));
        entry=depthsMean.x;meanDepth=depthsMean.y;
        cloud=0.5*(firstCloud+cloud);
      }
    #endif
    if (abs(d.y)<1e-5) d.y=d.y<0.0 ? -1e-5 : 1e-5;
    #ifdef WX_RAIN
      // From above this height, every ray to a shower first traverses
      // eight optical depths of solid cloud. Those drops cannot be seen.
      if (showersHidden()) {
        lowNear=vec4(0.0); lowFar=vec4(0.0);
      } else traceLow(d, lowNear, lowFar);
    #elif defined(WX_FOG)
      traceLow(d, lowNear, lowFar);
    #endif
    #ifdef WX_FOG
      fogLight = vec4(lowLight,0,0,1);
    #endif
    #ifndef WX_FOG
      radiance = cloud;
      // Filter hit depths with the same coverage as the radiance. An empty
      // neighbour supplies zero weight when a foreground surface meets an edge.
      float weight = mix(floor(cloud.a*255.0+0.5)/255.0,cloud.a,wxFloatWeather);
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
    float yt,yb,ht;
    surf(p,1.5,0.0,yt,yb,ht);
    float shade = smoothstep(0.0,330.0,yt-yb);
    result = vec4(shade);
  }
`;
const DOMAIN_FRAGMENT = /* glsl */ `
  out vec4 result;
  void main() {
    vec2 p=wxDomainCentre+(gl_FragCoord.xy-${f1(DOMAIN_SIZE/2)})*${f1(DOMAIN_CELL)};
    vec3 field=weatherDomain(p);
    result=vec4(field.xy-p,field.z,1.0);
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
    WeatherFilter filterWeights = weatherFilter(weatherUV(d));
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
    #ifndef WX_FOG
      vec4 cloud = weatherSample(wxCloud,filterWeights);
    #endif
    #ifdef WX_RAIN
      vec4 depths = weatherSample(wxDepths,filterWeights);
      float front = decodeDistance(depths.rg,cloud.a);
      vec3 shower = vec3(0.0);
      float rainInFront = 0.0;
      if (!showersHidden()) {
    #endif
    #if defined(WX_FOG) || defined(WX_RAIN)
      vec4 nearDepths = weatherSample(wxLowNear,filterWeights), farDepths = weatherSample(wxLowFar,filterWeights);
      vec2 span = lowSegment(cameraPosition.y,dy);
      float lowTau = opticalDepth(nearDepths,farDepths,span,distance)*lampScale;
      #ifdef WX_FOG
        float sunward = pow(max(dot(d,wxSunDir),0.0),6.0);
        vec3 mist = mix(wxShade,wxLit,clamp(weatherSample(wxFogLighting,filterWeights).r+0.2*sunward,0.0,1.0));
        return wxMix(mist,source,exp(-lowTau));
      #else
        shower = mix(wxShade*vec3(0.48,0.54,0.64), mix(wxFogColor,wxLit,0.35), depths.a);
        rainInFront = lowTau;
        if (cloud.a>0.001 && front < min(span.y,distance)) {
          rainInFront = min(lowTau,opticalDepth(nearDepths,farDepths,span,front)*lampScale);
          source = wxMix(shower,source,exp(rainInFront-lowTau));
        }
      }
      #endif
    #endif
    #ifndef WX_FOG
      if (cloud.a>0.001) {
        float opacity = cloud.a;
        if (surface || lamp>0.0) {
          #ifndef WX_RAIN
            vec4 depths = weatherSample(wxDepths,filterWeights);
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

function airTexture(): THREE.DataTexture {
  const tex = new THREE.DataTexture(airBytes,AIR_SIZE,AIR_SIZE,THREE.RGBAFormat);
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
  private restoreDither?: boolean;
  private atlas?: WeatherAtlas;
  private viewport = new THREE.Vector4();
  private viewRays = new THREE.Matrix3();
  private shadowScene?: THREE.Scene;
  private domainScene?: THREE.Scene;
  private domainTarget?: THREE.WebGLRenderTarget;
  private domainCentre = new THREE.Vector2(Infinity,Infinity);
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
    this.fields = deck?.cumulus ? makeCumulusFields() : deck && wx.id !== 'fog' ? makeCloudFields() : null;
    if (!deck) return;
    if (wx.id === 'fog') {
      this.gridTexture = new THREE.DataTexture(this.gridData, this.gridSize, this.gridSize, THREE.RedFormat);
      this.gridTexture.minFilter = this.gridTexture.magFilter = THREE.LinearFilter;
      this.gridTexture.unpackAlignment = 1;
    }
    this.uniforms = {
      wxField: { value: this.fields ? fieldTexture(this.fields, deck, sunDir) : null },
      wxAir: { value: airTexture() },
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
      wxLocalDomain: { value:null }, wxDomainReady: { value:false }, wxDomainCentre: { value:this.domainCentre },
      wxFallShear: { value: this.fallShear },
      wxFaceSize: { value: this.faceSize }, wxShadowCentre: { value: this.shadowCentre },
      wxViewRays: { value: this.viewRays }, wxFloatWeather: { value: 0 },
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
      fragmentShader:this.flags + FIELD_GLSL + code,
      depthTest:false, depthWrite:false, blending:THREE.NoBlending, toneMapped:false,
    });
    this.atlas = new WeatherAtlas();
    const weatherPass = new THREE.Mesh(this.atlas.geometry,material(LOW_GEOMETRY + LOW_TRACE + CLOUD_TRACE + DEPTH_CODEC + PASS_FRAGMENT));
    weatherPass.frustumCulled = false;
    this.passScene.add(weatherPass);
    const triangle = new THREE.BufferGeometry();
    triangle.setAttribute('position', new THREE.Float32BufferAttribute([-1,-1,0, 3,-1,0, -1,3,0],3));
    if (this.fields) {
      const mesh=new THREE.Mesh(triangle,material(DOMAIN_FRAGMENT));
      mesh.frustumCulled=false;
      this.domainScene=new THREE.Scene();
      this.domainScene.add(mesh);
    }
    if (deck.cover < 0.99) {
      this.shadowTarget = new THREE.WebGLRenderTarget(192,192,targetOptions);
      this.uniforms.wxShadow = { value:this.shadowTarget.texture };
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
    const ceiling = surfaces && surfaces.yt > surfaces.yb
      ? Math.max(0, Math.round((surfaces.yb - elev) * 3.28084 / 100) * 100) : null;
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
    const gl = renderer.getContext();
    if (this.restoreDither === undefined) {
      this.restoreDither = gl.isEnabled(gl.DITHER);
      if (renderer.extensions.has('EXT_color_buffer_float')) {
        for (const tex of this.fieldTarget.textures) tex.type = THREE.HalfFloatType;
        this.uniforms.wxFloatWeather.value = 1;
        if (this.domainScene) {
          this.domainTarget = new THREE.WebGLRenderTarget(DOMAIN_SIZE,DOMAIN_SIZE,{
            type:THREE.HalfFloatType,depthBuffer:false,minFilter:THREE.NearestFilter,magFilter:THREE.NearestFilter,
          });
        }
      }
    }
    const stride = this.faceSize+4;
    this.fieldTarget.setSize(3*stride,2*stride);
    camera.updateMatrixWorld();
    this.atlas.select(camera,this.faceSize);
    this.uniforms.wxPixelAngle.value = 2/this.faceSize;
    const previous = renderer.getRenderTarget();
    // These passes encode measurements. Display dithering here would become
    // a fixed dot pattern once the atlas was magnified or decoded as depth.
    if (this.restoreDither) gl.disable(gl.DITHER);
    if (this.domainTarget && this.domainScene) {
      const cx=8192*Math.round((camera.position.x+this.drift.x)/8192);
      const cz=8192*Math.round((camera.position.z+this.drift.y)/8192);
      if (cx!==this.domainCentre.x || cz!==this.domainCentre.y) {
        this.domainCentre.set(cx,cz);
        renderer.setRenderTarget(this.domainTarget);
        renderer.render(this.domainScene,camera);
        this.uniforms.wxLocalDomain.value=this.domainTarget.texture;
        this.uniforms.wxDomainReady.value=true;
      }
    }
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
    if (this.restoreDither) gl.enable(gl.DITHER);
    // Reconstruct each surface ray using the viewport that will draw it.
    // At fractional pixel ratios setPixelRatio rounds viewport dimensions,
    // while restoring the drawing buffer after a render pass floors them.
    const vp = renderer.getCurrentViewport(this.viewport);
    const p = camera.projectionMatrix.elements, m = camera.matrixWorld.elements;
    const rays = this.viewRays.elements;
    for (let i=0; i<3; i++) {
      const right = m[i] / p[0], up = m[i+4] / p[5];
      rays[i] = 2*right/vp.z;
      rays[i+3] = 2*up/vp.w;
      rays[i+6] = right*(p[8]-1) + up*(p[9]-1) - m[i+8] - vp.x*rays[i] - vp.y*rays[i+3];
    }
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
