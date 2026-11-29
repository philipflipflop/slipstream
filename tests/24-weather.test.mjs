// Weather: the presets are flyable briefings, the cloud layer is a real
// layer (what you see depends on which side of it you are), and the
// coverage field the renderer draws is the one the sim samples.
import assert from 'node:assert/strict';
import {
  WEATHERS, weatherById, beneath, VIS_EXTINCTION, fogDensity, terrainMoisture, moistureAt,
  makeCumulusFields, rainFootprint, weatherOffset, sampleWind, windShelter,
  makeCoverField, sampleField, coverAt, FIELD_N, FIELD_TILE,
  makeCloudFields, deckSurfaces, deckDensity,
} from '../.test-build/world/weather.js';

// ---- presets ----
{
  assert.equal(weatherById('nonsense').id, 'fair', 'unknown weather should fall back to fair');
  assert.ok(weatherById('fair').deck.cumulus);
  assert.equal(weatherById('clear').deck, null);
  for (const w of WEATHERS) {
    assert.ok(w.wind[0] <= w.wind[1] && w.wind[1] <= 30, `${w.id}: wind range`);
    assert.ok(w.turb >= 0 && w.turb <= 1 && w.light > 0.2 && w.light <= 1 && w.grey >= 0 && w.grey <= 1, `${w.id}: ranges`);
    if (w.deck) {
      assert.ok(w.deck.top - w.deck.base >= 300, `${w.id}: a ${w.deck.top - w.deck.base} m layer is a sheet, not a layer`);
      assert.ok(w.cloudVis <= 800, `${w.id}: you can see ${w.cloudVis} m inside cloud`);
    }
  }
  console.log(`  ✓ ${WEATHERS.length} presets: ${WEATHERS.map((w) => w.id).join(', ')}`);
}

// Check the volumes and terrain that the live renderer and pilot reports use.
{
  const low = terrainMoisture(0, 0, () => 0);
  const ridge = terrainMoisture(0, 0, () => 250);
  const valley = terrainMoisture(0, 0, (x, z) => (x || z ? 260 : 45));
  assert.ok(valley > ridge && low > ridge);
  assert.equal(terrainMoisture(0,0,() => -120),low);
  assert.equal(terrainMoisture(0,0,(x,z) => x || z ? -2 : -150),low,
    'submerged relief cannot carve holes in a fog bank over open water');
  assert.equal(moistureAt(-400, 400, ix => ix < 0 ? 0 : 255), 0.5);
  assert.equal(fogDensity(0, 8, 0, low), 1);
  assert.equal(fogDensity(0, 250, 0, low), 0);
  let gaps = 0, cores = 0, tall = 0, showers = 0, dry = 0;
  const fair = weatherById('fair').deck, fairFields = makeCumulusFields();
  let covered=0;
  for(let i=0;i<fairFields.cover.length;i++)
    if(1000*(fairFields.lump[i]-fairFields.cover[i])>fair.soft) covered++;
  assert.ok(Math.abs(covered/fairFields.cover.length-fair.cover)<0.04,'scattered cloud coverage');
  for (let i = 0; i < 4000; i++) {
    const x = i * 127.3, z = -i * 63.7;
    if (fogDensity(x, 8, z, ridge) < 0.01) gaps++;
    if (deckDensity(fair,fairFields,x,1160,z)>0.95) cores++;
    if (deckDensity(fair,fairFields,x,1670,z)>0.95) tall++;
    if (rainFootprint(x, z) > 0.9) showers++;
    if (rainFootprint(x, z) < 0.05) dry++;
  }
  assert.ok(gaps > 300 && cores > 120 && cores < 1800 && tall > 5 && tall < cores);
  assert.ok(showers > 250 && dry > 250);
  // Scan both axes for the repetition that was visible at cruise altitude.
  function correlation(sample,dx,dz) {
    let n=0, sumA=0, sumB=0, squareA=0, squareB=0, product=0;
    for(let z=-48000;z<48000;z+=430) for(let x=-48000;x<48000;x+=470) {
      const a=sample(x,z), b=sample(x+dx,z+dz);
      n++; sumA+=a; sumB+=b; squareA+=a*a; squareB+=b*b; product+=a*b;
    }
    return (n*product-sumA*sumB)/Math.sqrt((n*squareA-sumA*sumA)*(n*squareB-sumB*sumB));
  }
  const occupancy=(x,z)=>Number(deckDensity(fair,fairFields,x,1160,z)>0.3);
  const fog=(x,z)=>fogDensity(x,8,z,low);
  for(const [sample,lag] of [[occupancy,2350],[fog,5800],[fog,10000],[rainFootprint,40800]]) {
    for(const [dx,dz] of [[lag,0],[0,lag]]) {
      const value=correlation(sample,dx,dz);
      assert.ok(Math.abs(value)<0.16,'weather repeats at '+[dx,dz]+', correlation '+value);
    }
  }
  assert.deepEqual(weatherOffset(1), weatherOffset(1));
  assert.notDeepEqual(weatherOffset(1), weatherOffset(2));
  assert.ok(Math.abs(Math.exp(-VIS_EXTINCTION) - 0.05) < 1e-9);
  console.log('  ✓ terrain-pooled banks, clear ridges, rounded cloud bodies, dry gaps and moving shower footprints');
}
{
  const wx = weatherById('rain'), wind = { x: 0, y: 0, z: 0 };
  const shelter = windShelter(0, 0, 8, 0, x => x < -500 ? 200 : 10);
  assert.equal(windShelter(0, 0, -8, 0, x => x < -500 ? 200 : 10), 0);
  sampleWind(wx, 8, 0, 0, 0, 0, 3, wind, shelter);
  assert.ok(wind.x < 6 && wind.y === 0);
  sampleWind(wx, 8, 0, 900, 0, 0, 3, wind, shelter);
  assert.ok(wind.x > 8 && wind.z > 0 && wind.y > 0.6);
  const first = { ...wind };
  sampleWind(wx, 8, 0, 900, 0, 0, 3, wind, shelter);
  assert.deepEqual(wind, first);
  console.log('  ✓ terrain shelter near the ground, veering aloft, repeatable vertical gusts in showers');
}

for (const w of WEATHERS.filter(w => w.deck)) {
  assert.equal(beneath(w.deck, w.deck.base - 10), 1);
  assert.equal(beneath(w.deck, w.deck.top + 10), 0);
}

// ---- coverage field ----
{
  const f = makeCoverField();
  assert.equal(f.length, FIELD_N * FIELD_N);
  assert.deepEqual(makeCoverField(), f, 'the field is not deterministic');
  // equalised: a threshold of (1 − cover) leaves `cover` of the sky cloudy
  for (const cover of [0.25, 0.55, 0.8]) {
    let n = 0;
    for (let i = 0; i < f.length; i++) if (f[i] > 1 - cover) n++;
    assert.ok(Math.abs(n / f.length - cover) < 0.012, `cover ${cover}: field gives ${(n / f.length).toFixed(3)}`);
  }
  // tileable and continuous: no seam where the texture repeats
  let maxStep = 0;
  for (let i = 0; i < 4000; i++) {
    const x = (i / 4000) * FIELD_TILE * 2.2 - 500;
    const z = 7310 + i * 3.1;
    assert.ok(Math.abs(sampleField(f, x, z) - sampleField(f, x + FIELD_TILE, z - FIELD_TILE * 3)) < 1e-9, 'field does not tile');
    maxStep = Math.max(maxStep, Math.abs(sampleField(f, x + 15, z) - sampleField(f, x, z)));
  }
  assert.ok(maxStep < 0.12, `field jumps ${maxStep.toFixed(2)} in 15 m`);
  // a broken layer has both cloud and gaps, a solid one has no gaps
  let cloud = 0, gap = 0;
  for (let i = 0; i < 5000; i++) {
    const c = coverAt(f, i * 137.5, i * 71.3, 0.55);
    if (c > 0.98) cloud++;
    if (c < 0.02) gap++;
    assert.equal(coverAt(f, i * 137.5, i * 71.3, 1), 1);
  }
  assert.ok(cloud > 1500 && gap > 1000, `broken layer: ${cloud} cloud / ${gap} gap samples of 5000`);
  console.log(`  ✓ coverage field: deterministic, tileable, equalised; broken layer is ${(cloud / 50).toFixed(0)}% solid cloud, ${(gap / 50).toFixed(0)}% clear gaps`);
}

// ---- the shape of the layer: a volume, not two sheets ----
{
  const f = makeCloudFields();
  assert.deepEqual(makeCloudFields(), f, 'the cloud fields are not deterministic');
  // no feature may sit on the noise lattice: the lump field's creases (its
  // lowest ranks) must not favour the 64 lattice lines of its coarsest octave
  {
    const N = FIELD_N, cell = N / 4;
    let onLine = 0, offLine = 0, nOn = 0, nOff = 0;
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const low = f.lump[y * N + x] < 0.15 ? 1 : 0;
      if (x % cell === 0 || y % cell === 0) { onLine += low; nOn++; } else { offLine += low; nOff++; }
    }
    const ratio = (onLine / nOn) / (offLine / nOff);
    assert.ok(ratio > 0.6 && ratio < 1.6, `creases are ${ratio.toFixed(2)}× as common on the lattice lines as off them`);
  }
  // no tile comes round again: the same point one tile on has a different top
  {
    const d = WEATHERS.find((w) => w.id === 'overcast').deck;
    let same = 0;
    for (let i = 0; i < 400; i++) {
      const x = i * 211.7, z = i * 87.3 - 9000;
      const a = deckSurfaces(d, f, x, z).yt;
      if (Math.abs(a - deckSurfaces(d, f, x + FIELD_TILE, z).yt) < 8 && Math.abs(a - deckSurfaces(d, f, x, z + FIELD_TILE).yt) < 8) same++;
    }
    assert.ok(same < 40, `${same} of 400 points have the same top one tile on — the layer repeats`);
  }
  assert.deepEqual(f.cover, makeCoverField(), 'the coverage the sim samples is not the field the layer is built on');
  for (const w of WEATHERS.filter((x) => x.deck && !x.deck.cumulus && x.id !== 'fog')) {
    const d = w.deck;
    const solid = d.cover >= 0.99;
    const mid = (d.base + d.top) / 2;
    let lo = Infinity, hi = -Infinity, baseLo = Infinity, baseHi = -Infinity, cloudy = 0, n = 0, above = 0;
    let maxSlope = 0;
    for (let i = 0; i < 6000; i++) {
      const x = i * 173.3 - 40000, z = i * 97.1 + 12000;
      const s = { ...deckSurfaces(d, f, x, z) };
      n++;
      if (s.yt <= s.yb) {
        assert.ok(!solid, `${w.id}: a hole in a solid deck at ${x.toFixed(0)}, ${z.toFixed(0)}`);
        assert.equal(deckDensity(d, f, x, mid, z), 0);
        continue;
      }
      cloudy++;
      lo = Math.min(lo, s.yt); hi = Math.max(hi, s.yt);
      baseLo = Math.min(baseLo, s.yb); baseHi = Math.max(baseHi, s.yb);
      if (s.yt > d.top) above++;
      // the briefing's cloudbase is the LOWEST the cloud comes (ILS minima hold)
      assert.ok(s.yb >= d.base - 1e-6, `${w.id}: cloud at ${s.yb.toFixed(0)} m, below the ${d.base} m base`);
      assert.ok(s.yt <= d.top + d.towers + 1e-6, `${w.id}: top at ${s.yt.toFixed(0)} m, above the march slab`);
      assert.equal(deckDensity(d, f, x, s.yt + 1, z), 0, `${w.id}: cloud above its own top`);
      assert.equal(deckDensity(d, f, x, s.yb - 1, z), 0, `${w.id}: cloud below its own base`);
      if (solid) assert.ok(deckDensity(d, f, x, (s.yt + s.yb) / 2, z) > 0.99, `${w.id}: thin in the middle`);
      const s2 = deckSurfaces(d, f, x + 20, z);
      if (s2.yt > s2.yb) maxSlope = Math.max(maxSlope, Math.abs(s2.yt - s.yt) / 20);
    }
    // a top with relief — not a plane — and (where the preset has them) towers standing out of it
    assert.ok(hi - lo > d.relief * 0.6, `${w.id}: the top only varies ${(hi - lo).toFixed(0)} m`);
    if (d.towers > 0) assert.ok(above > 20 && above < n * 0.2, `${w.id}: ${above} of ${n} samples stand above the general top`);
    if (d.ragged > 0 && solid) assert.ok(baseHi - baseLo > d.ragged * 0.8 && baseLo < d.base + d.ragged * 0.1, `${w.id}: base ${baseLo.toFixed(0)}–${baseHi.toFixed(0)} m`);
    if (!solid) assert.ok(cloudy > n * (d.cover - 0.12) && cloudy < n * (d.cover + 0.2), `${w.id}: ${cloudy} of ${n} samples have cloud`);
    // density is continuous along any line through it (no sheet to punch through)
    let prev = 0, maxJump = 0, edge = 0;
    for (let y = d.base - 50; y <= d.top + d.towers + 50; y += 2) {
      const v = deckDensity(d, f, 3000, y, -7000);
      maxJump = Math.max(maxJump, Math.abs(v - prev));
      if (v > 0.02 && v < 0.98) edge++;
      prev = v;
    }
    assert.ok(maxJump < 0.12, `${w.id}: density jumps ${maxJump.toFixed(2)} in 2 m of climb`);
    const skim = d.top - d.relief * 0.45 - d.soft * 0.5;
    prev = deckDensity(d, f, 0, skim, 0);
    let flips = 0, sharp = 0;
    for (let x = 0; x < 60000; x += 10) {
      const v = deckDensity(d, f, x, skim, x * 0.37);
      // (a cumulus flank can be a cliff — but edges are soft as a rule)
      if (Math.abs(v - prev) > 0.3) sharp++;
      if ((v > 0.5) !== (prev > 0.5)) flips++;
      prev = v;
    }
    // (the flanks of the cumulus bodies in a broken layer ARE steep; a solid deck's top is not)
    assert.ok(sharp <= (solid ? 3 : 40), `${w.id}: ${sharp} hard edges (density jumping 0.3 in 10 m) in 60 km of level flight`);
    // skimming the tops you are in and out of them
    assert.ok(flips >= 4, `${w.id}: 60 km along the tops crossed cloud ${flips} times`);
    console.log(`  ✓ ${w.id}: top ${lo.toFixed(0)}–${hi.toFixed(0)} m (steepest ${maxSlope.toFixed(2)}), base ${baseLo.toFixed(0)}–${baseHi.toFixed(0)} m, ${flips} cloud edges in 60 km along the tops`);
  }
}
