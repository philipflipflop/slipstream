/**
 * Force-based flight dynamics.
 * Body frame: -Z forward, +Y up, +X right (three.js convention).
 * Lift follows a real CL curve with post-stall falloff, induced drag scales
 * with CL², control authority scales with dynamic pressure, and air density
 * thins with altitude — so every aircraft flies like its numbers.
 */
import * as THREE from 'three';
import type { AircraftSpec } from './types';
import { clamp, wrapAngle } from '../core/math';
import { WATER_LEVEL, AIRPORTS, AirfieldDef } from '../world/heightfield';

export interface ControlInputs {
  pitch: number;    // -1..1, + = pull
  roll: number;     // -1..1, + = right
  yaw: number;      // -1..1, + = right rudder
  throttle: number; // 0..1
  flaps: number;    // 0..1
  gearDown: boolean;
  brakes: boolean;   // wheel brakes
  airbrake: boolean; // speed brake / spoilers (aircraft with airbrakeCd > 0)
  engineCut?: boolean; // helicopter practice engine failure (X) — absent/false = running
  /** fixed-wing practice failures: how many engines are dead (No.1 — the
   *  LEFT one — goes first). Absent/0 = all running. */
  enginesOut?: number;
}

export interface FlightState {
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  vel: THREE.Vector3;        // world m/s
  angVel: THREE.Vector3;     // body rad/s
  onGround: boolean;
  crashed: boolean;
  crashReason: string;
  // instruments
  airspeed: number;          // m/s
  aoa: number;               // rad
  gForce: number;
  stalled: boolean;
  heading: number;           // rad, 0 = north (-Z)
  pitchAngle: number;        // rad
  rollAngle: number;         // rad
  thrustFrac: number;        // realized thrust 0..~1.5 (AB)
  spool: number;             // realized engine fraction (jets lag the lever)
  gustT: number;             // turbulence phase accumulator
  trimAoA: number;           // autotrim: the AoA the pitch spring centres on
  rotorRpm: number;          // helicopter NR, 1 = 100% governed (planes: stays 1)
  vrs: number;               // helicopter vortex-ring severity 0..1 (planes: 0)
}

export function createState(): FlightState {
  return {
    pos: new THREE.Vector3(),
    quat: new THREE.Quaternion(),
    vel: new THREE.Vector3(),
    angVel: new THREE.Vector3(),
    onGround: true,
    crashed: false,
    crashReason: '',
    airspeed: 0,
    aoa: 0,
    gForce: 1,
    stalled: false,
    heading: 0,
    pitchAngle: 0,
    rollAngle: 0,
    thrustFrac: 0,
    spool: 0,
    gustT: 0,
    trimAoA: 0,
    rotorRpm: 1,
    vrs: 0,
  };
}

const GRAV = 9.81;

/**
 * Global turbulence intensity (0 = calm). The game sets a light default;
 * tests run with 0 so physics stay exactly deterministic and assertable.
 */
let turbulence = 0;
export function setTurbulence(t: number): void { turbulence = t; }

/**
 * Steady wind, world m/s, the direction the air MOVES TOWARD (defaults to
 * calm so tests stay bit-exact). All aerodynamics run on air-relative
 * velocity while positions integrate inertially — crosswind drift, crab
 * angles, head/tailwind ground-roll differences and hovering into wind all
 * fall out of that one subtraction.
 */
let windX = 0;
let windZ = 0;
let windY = 0;
export function setWind(vx: number, vz: number, vy = 0): void { windX = vx; windZ = vz; windY = vy; }

// scratch (no per-frame allocation)
const _qInv = new THREE.Quaternion();
const _vAir = new THREE.Vector3();
const _vLocal = new THREE.Vector3();
const _wDir = new THREE.Vector3();
const _liftDir = new THREE.Vector3();
const _force = new THREE.Vector3();
const _dq = new THREE.Quaternion();
const _fwd = new THREE.Vector3();
const _up = new THREE.Vector3();
const _euler = new THREE.Euler();
const _right = new THREE.Vector3(1, 0, 0);
const _hVel = new THREE.Vector3();

export type HeightFn = (x: number, z: number) => number;

/** Advance the simulation one substep. */
export function stepFlight(
  spec: AircraftSpec,
  st: FlightState,
  inp: ControlInputs,
  dt: number,
  heightAt: HeightFn,
): void {
  if (st.crashed) return;
  if (spec.engine === 'heli') {
    stepHeli(spec, st, inp, dt, heightAt);
    return;
  }

  const rho = 1.225 * Math.exp(-Math.max(st.pos.y, 0) / 8500);
  _vAir.set(st.vel.x - windX, st.vel.y - windY, st.vel.z - windZ);
  const V = _vAir.length();
  st.airspeed = V;

  const groundY = heightAt(st.pos.x, st.pos.z);
  const agl = st.pos.y - Math.max(groundY, WATER_LEVEL) - spec.gearHeight;

  // ground effect: within roughly a wingspan of the surface the wingtip
  // vortices are suppressed — induced drag falls away and lift firms up,
  // which is what makes a real flare float and a heavy takeoff "unstick"
  const span = Math.sqrt(spec.wingArea * spec.aspect);
  const ge = clamp(1 - agl / (span * 0.9), 0, 1);

  _qInv.copy(st.quat).invert();
  _vLocal.copy(_vAir).applyQuaternion(_qInv);

  // --- aerodynamic angles ---
  let aoa = 0;
  let slip = 0;
  if (V > 1) {
    aoa = Math.atan2(-_vLocal.y, -_vLocal.z);
    slip = Math.atan2(_vLocal.x, -_vLocal.z);
  }
  st.aoa = aoa;
  // skid angle for drag and side force, measured against whichever END of
  // the airframe faces the wind. `slip` runs to ±180° for air arriving from
  // behind, and 0.5·slip² then made the drag coefficient ~4.9: a parked
  // trainer was blown 24 m down the runway by a 15 kt tailwind. Identical
  // to `slip` for any flow from the front hemisphere (all normal flight).
  const skid = _vLocal.z <= 0 ? slip : Math.atan2(_vLocal.x, _vLocal.z);

  const qbar = 0.5 * rho * V * V;
  const S = spec.wingArea;

  _force.set(0, 0, 0);

  // --- lift / drag / side force ---
  let stalled = false;
  let liftFrac = 0; // L/W — how much of the weight the wings carry
  if (V > 1) {
    _wDir.copy(_vLocal).normalize();

    // lift coefficient with post-stall falloff
    let cl = spec.cl0 + spec.clSlope * aoa + spec.flapsCl * inp.flaps;
    const aAbs = Math.abs(aoa);
    if (aAbs > spec.stallAoA) {
      const over = clamp((aAbs - spec.stallAoA) / 0.12, 0, 1);
      const clMax = spec.cl0 + spec.clSlope * spec.stallAoA * Math.sign(aoa || 1) + spec.flapsCl * inp.flaps;
      cl = THREE.MathUtils.lerp(clMax, Math.sin(2 * aoa) * 0.9, over);
      stalled = over > 0.15;
    }

    const cdInduced = ((cl * cl) / (Math.PI * 0.72 * spec.aspect)) * (1 - 0.42 * ge * ge);
    const cd =
      spec.cd0 +
      cdInduced +
      0.5 * skid * skid + // skidding through the air costs energy
      spec.flapsCd * inp.flaps +
      (inp.airbrake ? spec.airbrakeCd : 0) +
      (inp.gearDown && spec.retractableGear ? spec.gearCd : 0) +
      (stalled ? 0.05 : 0);

    // lift ⟂ relative wind, in the plane of symmetry
    _liftDir.crossVectors(_right, _wDir).normalize();
    const L = qbar * S * cl * (1 + 0.07 * ge * ge);
    const D = qbar * S * cd;
    const Y = qbar * S * -1.1 * skid; // sideforce opposes slip
    liftFrac = L / (spec.mass * GRAV);

    _force.addScaledVector(_liftDir, L);
    _force.addScaledVector(_wDir, -D);
    _force.x += Y;
  }
  st.stalled = stalled && !st.onGround;

  // --- thrust ---
  // engines spool: a turbojet takes seconds to wind from idle to full power
  // while a prop responds almost immediately — the lever commands, the
  // spool delivers
  const spoolUp = spec.engine === 'jet' ? 0.5 : 2.4;
  const spoolDown = spec.engine === 'jet' ? 0.65 : 2.8;
  st.spool += clamp(inp.throttle - st.spool, -spoolDown * dt, spoolUp * dt);
  let thrustMul = st.spool;
  if (spec.afterburner && inp.throttle >= 0.995 && st.spool > 0.96) thrustMul *= spec.afterburner;
  const speedLoss = 1 - spec.propFalloff * clamp(V / spec.vne, 0, 1);
  const altLoss = spec.engine === 'jet' ? 0.45 + 0.55 * (rho / 1.225) : 0.6 + 0.4 * (rho / 1.225);
  // practice engine failures: dead engines give nothing and windmill (an
  // unfeathered propeller is a barn door; a fan less so)
  const nEng = spec.engines ?? 1;
  const dead = clamp(inp.enginesOut ?? 0, 0, nEng);
  const T = spec.maxThrust * thrustMul * speedLoss * altLoss * ((nEng - dead) / nEng);
  st.thrustFrac = (T / spec.maxThrust) || 0;
  _force.z -= T;
  if (dead > 0) _force.z += qbar * S * (spec.engine === 'prop' ? 0.016 : 0.006) * (dead / nEng);

  // g-force: what the seat feels — aerodynamic force along body-up over
  // weight (1.0 in level flight; the wheels make it 1 on the ground, below).
  // It used to add a speed-dependent bias (1 − V/500) on top: the G-meter
  // read 1.7–1.9 in steady level flight at every speed anyone flies.
  st.gForce = _force.y / (spec.mass * GRAV);

  // body forces → world, add gravity
  _force.applyQuaternion(st.quat);
  _force.y -= spec.mass * GRAV;

  st.vel.addScaledVector(_force, dt / spec.mass);
  st.pos.addScaledVector(st.vel, dt);

  // --- rotational dynamics ---
  const eff = qbar / (qbar + 420); // control surfaces need airflow
  const av = st.angVel;

  // structural/aero G-limit: at speed, pitch authority is capped so a full
  // pull holds roughly the airframe's rated load factor instead of letting
  // the nose swap ends (the 1.24 cancels the command/damping gain ratio so
  // a full-stick pull settles right at the rated G)
  const pitchRate = Math.min(spec.pitchRate, (spec.gLimit * GRAV) / (Math.max(V, 15) * 1.24));

  // fly-by-wire alpha limiter (fighter): washes out the pull near stall AoA
  let pitchCmd = inp.pitch;
  if (spec.fbw) {
    if (pitchCmd > 0 && aoa > 0) {
      pitchCmd *= clamp((spec.stallAoA * 0.92 - aoa) / (spec.stallAoA * 0.3), 0, 1);
    } else if (pitchCmd < 0 && aoa < 0) {
      pitchCmd *= clamp((aoa + spec.stallAoA * 0.7) / (spec.stallAoA * 0.3), 0, 1);
    }
  }

  // weathervane stability and damping both stiffen with true speed, so the
  // nose tracks the velocity vector instead of pirouetting at high Mach
  const vStiff = 1 + V / 260;
  const vDamp = 1 + V / 320;

  // autotrim: a real airframe is flown IN TRIM — the stab holds the 1g
  // angle of attack for the current speed and flap setting, so a neutral
  // stick means "hold the flight path", not "chase zero alpha". Without
  // this, low-G transports burn most of full stick just staying level
  // (the G-limit pitch cap leaves the A320 ~0.13 rad/s of authority while
  // the alpha spring pulls toward a diving 0°) and nose over hands-off.
  // FBW jets autotrim near-instantly (A320 normal law / fighter FCS);
  // conventional airframes follow at trim-wheel pace. On the ground and
  // below flying speed the trim parks at zero so the roll stays flat.
  {
    const clNeed = (spec.mass * GRAV) / Math.max(qbar * S, 1e-3);
    let trimTarget = clamp(
      (clNeed - spec.cl0 - spec.flapsCl * inp.flaps) / spec.clSlope,
      -0.35 * spec.stallAoA, 0.7 * spec.stallAoA,
    );
    // the 1g-trim assumption only holds near wings-level: banked steeply
    // (or inverted) "nose to 1g alpha" would pull through into a spiral,
    // so the compensation washes out with bank — as the A320's own
    // normal-law pitch compensation stops beyond 33° of roll
    trimTarget *= clamp(Math.cos(st.rollAngle) * 1.3, 0, 1);
    // …and fades near the ground (the A320 freezes trim below 100 ft RA
    // for the same reason): full trim + ground effect floats the flare
    // forever, and a landing should end with a landing
    trimTarget *= clamp(agl / 30, 0.3, 1);
    // (below flying speed — scaled to the airframe: a flat 30 m/s floor sat
    // ABOVE the trainer's whole approach, so the Skylark and Islander lost
    // their trim on final and nosed over unless held up by hand)
    const vTrimMin = Math.min(30, 0.85 * Math.sqrt(
      (2 * spec.mass * GRAV) / (1.225 * S * (spec.cl0 + spec.clSlope * spec.stallAoA)),
    ));
    if (st.onGround || V < vTrimMin) trimTarget = 0;
    const trimRate = spec.fbw ? 2.5 : 0.5; // 1/s
    st.trimAoA += (trimTarget - st.trimAoA) * Math.min(1, trimRate * dt);
  }

  // command terms scale with vDamp too, so damping shapes the response but
  // doesn't erode the achievable rates at speed
  const pitchVane = (aoa - st.trimAoA) * 5.5 * spec.stability * eff * vStiff;
  let aaX =
    pitchCmd * pitchRate * 5.2 * eff * vDamp -
    pitchVane -
    av.x * (4.2 * eff * vDamp + 0.35);
  let aaY =
    -inp.yaw * spec.yawRate * 2.4 * eff * vDamp -
    slip * 4.5 * spec.stability * eff * vStiff -
    av.y * (3.4 * eff * vDamp + 0.3);
  let aaZ =
    -inp.roll * spec.rollRate * 5.8 * eff * vDamp -
    av.z * (5.2 * eff * vDamp + 0.4);

  // prop torque + slipstream/P-factor: at high power and low airspeed the
  // propeller rolls the airframe left and the corkscrewing slipstream yaws
  // the nose left — a full-power takeoff wants a touch of right rudder.
  // Faded out by ~45 m/s so cruise stays hands-off trimmable.
  if (spec.engine === 'prop' && T > 0) {
    const lowV = clamp(1 - V / 45, 0, 1);
    aaZ += (T / spec.mass) * 0.05 * lowV;
    aaY += (T / spec.mass) * 0.04 * lowV;
  }

  // asymmetric thrust: with one of a pair dead, the live engine swings the
  // nose toward the dead one (and the yaw drags that wing down). It takes
  // rudder TOWARD the live engine — "dead foot, dead engine" — and the
  // lower the speed and the higher the power, the more of it.
  if (dead > 0 && dead < nEng && spec.asymYaw) {
    const swing = (T / spec.mass) * spec.asymYaw;
    aaY += swing;
    aaZ += swing * 0.35;
  }

  // light turbulence: smooth deterministic gusts, strongest down low where
  // thermals and terrain rotor live, fading out by ~2.5 km. Two shaping
  // rules keep it reading as air, not a metronome: (1) response scales
  // with the gust/airspeed ratio — a jet at 400 kt punches through the
  // same eddy a trainer bounces over, so cruise stays glassy while final
  // approach stays alive; (2) the fixed-frequency sines are amplitude-
  // modulated by slow incommensurate envelopes so no regular beat
  // survives — steady rhythmic rocking is what players read as
  // "rubber-banding".
  if (turbulence > 0 && !st.onGround) {
    st.gustT += dt;
    const g = st.gustT;
    const vRatio = clamp(55 / Math.max(V, 25), 0.2, 1);
    const ti = turbulence * vRatio * (0.35 + 0.65 * clamp(1 - st.pos.y / 2500, 0, 1));
    const envX = 0.35 + 0.65 * Math.abs(Math.sin(g * 0.47 + 1.3) * Math.sin(g * 0.89));
    const envZ = 0.35 + 0.65 * Math.abs(Math.sin(g * 0.61 + 0.4) * Math.sin(g * 1.13 + 2.2));
    aaX += (Math.sin(g * 2.17) + Math.sin(g * 5.3 + 2.0)) * 0.05 * ti * envX;
    aaZ += (Math.sin(g * 1.73 + 4.0) + Math.sin(g * 4.1 + 1.0)) * 0.085 * ti * envZ;
    aaY += Math.sin(g * 1.31 + 2.6) * 0.028 * ti;
    st.vel.y += Math.sin(g * 2.43 + 0.7) * 0.5 * ti * dt;
  }

  // --- ground interaction ---
  const surfaceY = Math.max(groundY, WATER_LEVEL - 0.5);
  const contactY = surfaceY + spec.gearHeight;

  if (st.pos.y <= contactY) {
    const sinkRate = -st.vel.y;
    _up.set(0, 1, 0).applyQuaternion(st.quat);

    // crash conditions
    const onWater = groundY < WATER_LEVEL - 0.6;
    _euler.setFromQuaternion(st.quat, 'YXZ');
    const badAttitude = _up.y < 0.7 || _euler.x < -0.45;
    if (onWater) {
      crash(st, V > 30 ? 'HIT THE WATER AT SPEED' : 'DITCHED IN THE SEA');
      return;
    }
    // the wheels are either down or they are not: touching down on a
    // retracted undercarriage writes the airframe off
    if (spec.retractableGear && !inp.gearDown) {
      crash(st, 'GEAR-UP LANDING — THE WHEELS WERE STILL IN THE WELLS');
      return;
    }
    if (sinkRate > 9) {
      crash(st, 'STRUCTURAL FAILURE — HARD IMPACT');
      return;
    }
    if (badAttitude) {
      crash(st, 'AIRFRAME DESTROYED ON IMPACT');
      return;
    }
    const slope = surfaceSlope(heightAt, st.pos.x, st.pos.z);
    if (slope > 0.35 && V > 12) {
      crash(st, 'FLEW INTO TERRAIN');
      return;
    }

    // settle on gear
    st.onGround = true;
    st.pos.y = contactY;
    if (st.vel.y < 0) st.vel.y = sinkRate > 2.2 ? sinkRate * -0.25 : 0; // small bounce on firm arrivals

    // rolling resistance + brakes oppose ground track
    // (drop is capped at gs, so friction alone brings the plane to rest
    // without ever fighting fresh thrust)
    _hVel.set(st.vel.x, 0, st.vel.z);
    const gs = _hVel.length();
    if (gs > 1e-6) {
      const decel = (inp.brakes ? 4.6 : 0.55) + gs * 0.012;
      const drop = Math.min(decel * dt, gs);
      st.vel.addScaledVector(_hVel.normalize(), -drop);
    }

    // tire grip: parked, the wheels react aero yaw moments STATICALLY — a
    // real jet sits dead still in a 10 kt crosswind, it neither slides nor
    // weathervanes. Grip yields progressively as ground speed builds.
    aaY *= gs < 1.5 ? 0 : 0.12 * clamp(gs / 15, 0.3, 1);

    // nosewheel steering, fading with speed
    const steer = -inp.yaw * 1.1 * clamp(1 - gs / 90, 0.18, 1) * clamp(gs / 4, 0, 1);
    aaY += (steer - av.y) * 6;

    // wheels keep the velocity tracking the nose
    _fwd.set(0, 0, -1).applyQuaternion(st.quat);
    _fwd.y = 0;
    _fwd.normalize();
    if (gs > 2) {
      const sign = _hVel.normalize().dot(_fwd) >= 0 ? 1 : -1;
      const k = clamp(8 * dt, 0, 1);
      st.vel.x = THREE.MathUtils.lerp(st.vel.x, _fwd.x * gs * sign, k);
      st.vel.z = THREE.MathUtils.lerp(st.vel.z, _fwd.z * gs * sign, k);
    } else {
      // parked or crawling: the tyres simply hold the airframe sideways.
      // Only the along-the-nose part of the velocity survives, so a beam
      // wind cannot pump sideways push into a forward creep (rotating the
      // velocity onto the nose, as above, preserves its magnitude).
      const along = st.vel.x * _fwd.x + st.vel.z * _fwd.z;
      st.vel.x = _fwd.x * along;
      st.vel.z = _fwd.z * along;
    }

    // ground springs the attitude toward its parked stance. The PITCH
    // spring fades as the wings pick up the weight (weight-on-wheels):
    // near rotation speed the gear is barely loaded and the elevator can
    // raise the nose — without this, transport wing loadings (A320) pin at
    // a degree or two of pitch and never rotate, because the G-limit cap
    // already shrinks pitch authority with speed while the parked-stance
    // spring never weakens. Tail-draggers get their tail-rise with speed
    // from the same physics.
    const roll = _euler.z;
    const pitch = _euler.x;
    const wow = clamp(1 - liftFrac, 0.12, 1);
    aaZ += (0 - roll) * 9 - av.z * 6;
    aaX += (spec.groundPitch - pitch) * 5.5 * wow - av.x * 3.2;
    // The tail only weathervanes in air arriving from AHEAD. Parked with
    // the wind on the beam or the tail, the angle of attack reads anything
    // up to ±180° and the alpha spring (a kinematic stand-in, far stronger
    // than a real stabiliser at 15 kt) heaved the nose 10–19° up: every
    // aircraft sat back on its tail at spawn whenever the random wind came
    // from the rear half. On the wheels that moment is the gear's to react;
    // the spring bites as forward airflow builds (full by 4 m/s — the
    // takeoff roll and a tail-dragger's tail-rise are untouched).
    aaX += pitchVane * (1 - clamp(-_vLocal.z / 4, 0, 1));
    st.gForce = 1;
  } else {
    st.onGround = false;
  }

  av.x += aaX * dt;
  av.y += aaY * dt;
  av.z += aaZ * dt;

  // integrate orientation (body rates, right-multiplied)
  _dq.set(av.x * dt * 0.5, av.y * dt * 0.5, av.z * dt * 0.5, 1).normalize();
  st.quat.multiply(_dq).normalize();

  // instruments (compass heading: clockwise from north, east = +90°)
  _fwd.set(0, 0, -1).applyQuaternion(st.quat);
  st.heading = Math.atan2(_fwd.x, -_fwd.z);
  _euler.setFromQuaternion(st.quat, 'YXZ');
  st.pitchAngle = _euler.x;
  st.rollAngle = _euler.z;
}

/**
 * Helicopter dynamics — a compact momentum model rather than blade-element:
 *   throttle = collective (rotor thrust along body-up, governed RPM)
 *   pitch/roll = cyclic as ATTITUDE command (SAS feel — keyboard-flyable)
 *   yaw = pedals (rate command + weathervane at speed + torque at hover)
 * Thrust gains translational lift through ETL, ground effect in the hover,
 * loses authority with density altitude and climb-rate inflow, and droops
 * near vne (retreating blade). Skid gear: no rolling, firm friction, and a
 * far lower tolerance for sideways or fast arrivals than wheels.
 */
function stepHeli(
  spec: AircraftSpec,
  st: FlightState,
  inp: ControlInputs,
  dt: number,
  heightAt: HeightFn,
): void {
  const rho = 1.225 * Math.exp(-Math.max(st.pos.y, 0) / 8500);
  _vAir.set(st.vel.x - windX, st.vel.y - windY, st.vel.z - windZ);
  const V = _vAir.length();
  st.airspeed = V;
  st.aoa = 0;
  st.stalled = false;

  const groundY = heightAt(st.pos.x, st.pos.z);
  const agl = st.pos.y - Math.max(groundY, WATER_LEVEL) - spec.gearHeight;
  const R = Math.sqrt(spec.wingArea / Math.PI); // rotor radius from disc area

  _qInv.copy(st.quat).invert();
  _vLocal.copy(_vAir).applyQuaternion(_qInv);

  // collective through a short rotor/governor lag
  st.spool += clamp(inp.throttle - st.spool, -2.4 * dt, 2.0 * dt);
  const coll = st.spool;

  // --- rotor thrust along body up ---
  const ge = clamp(1 - agl / (R * 1.1), 0, 1);         // ground effect
  const vh = Math.hypot(_vAir.x, _vAir.z);             // AIR-relative: hovering into wind earns ETL
  const etl = 1 + 0.13 * clamp(vh / 18, 0, 1);         // translational lift
  const dens = 0.62 + 0.38 * (rho / 1.225);            // density altitude
  const inflow = 1 - 0.42 * clamp(_vAir.y / 10, -0.25, 1); // climb costs power
  const fast = clamp((V / spec.vne - 0.85) / 0.3, 0, 1);    // retreating-blade droop

  // autorotation: airflow through the disc keeps the rotor driven — free
  // thrust with the collective full down. BOTH components matter: vertical
  // upflow (descent, flares) AND forward airspeed across the disc (a
  // turning rotor in forward flight keeps lifting immediately — that's how
  // gyroplanes fly), so a collective chop at cruise eases into the glide
  // instead of dropping out of the sky while the sink builds. Straight
  // down the bite caps out and the sink rate stays brutal, as in life.
  const descend = Math.max(0, -_vLocal.y);
  const drive = descend + Math.min(vh, 50) * 0.064;
  const autoBite = clamp(drive / 16, 0, 0.55);
  const effColl = Math.max(coll, autoBite);

  // vortex ring state ("power settling"): descending into your own downwash
  // — sink near the hover induced velocity (~7.5 m/s here) at low airspeed
  // WITH power on eats the lift and shakes the airframe. Recover the real
  // way: lower the collective or fly forward out of the ring.
  const vrs = coll > 0.35
    ? clamp((descend - 6.5) / 4, 0, 1) * clamp(1 - vh / 11, 0, 1)
    : 0;
  st.vrs = vrs;

  // rotor RPM (NR, 1 = 100%): FADEC governs it while the engine runs. Cut
  // the engine and NR lives on rotor energy alone — upflow through the disc
  // feeds it (autorotation and the flare both raise `descend`), pulling
  // collective spends it. Lift goes with NR², so a drooped rotor — not a
  // script — is what limits the flare and punishes a slow collective-down.
  const engineOut = inp.engineCut === true;
  if (!engineOut) {
    st.rotorRpm += (1 - st.rotorRpm) * 1.4 * dt; // relight: governor spools NR back
  } else {
    // forward airspeed drives the windmilling rotor too, not just descent
    const nrEq = clamp(drive / 7.5, 0, 1.12) - coll * 0.55;
    st.rotorRpm += (Math.max(nrEq, 0) - st.rotorRpm) * 0.5 * dt;
  }
  st.rotorRpm = clamp(st.rotorRpm, 0, 1.15);
  const nr2 = st.rotorRpm * st.rotorRpm;

  const lift = spec.maxThrust * effColl * nr2 * dens * etl * inflow *
    (1 + 0.10 * ge * ge) * (1 - 0.18 * fast) * (1 - 0.4 * vrs);
  _force.set(0, lift, 0);
  st.thrustFrac = engineOut ? 0 : coll; // engine torque (drives the TRQ gauge)

  // translating tendency: the tail rotor's anti-torque thrust also shoves
  // the whole ship sideways in the hover — hold a whisper of left cyclic
  if (!engineOut) _force.x += coll * 150 * clamp(1 - vh / 40, 0, 1);

  // --- fuselage drag (anisotropic flat plate: the disc resists vertical
  // airflow far more than the streamlined nose does forward flight) ---
  const f = spec.cd0 * spec.wingArea;
  _force.x -= 0.5 * rho * V * _vLocal.x * f * 1.9;
  _force.y -= 0.5 * rho * V * _vLocal.y * f * 4.2;
  _force.z -= 0.5 * rho * V * _vLocal.z * f;

  st.gForce = _force.y / (spec.mass * GRAV);

  _force.applyQuaternion(st.quat);
  _force.y -= spec.mass * GRAV;
  st.vel.addScaledVector(_force, dt / spec.mass);
  st.pos.addScaledVector(st.vel, dt);

  // --- attitude: cyclic commands an attitude, pedals command yaw rate ---
  const av = st.angVel;
  _euler.setFromQuaternion(st.quat, 'YXZ');
  const lowV = clamp(1 - vh / 40, 0, 1);

  // control authority rides on the rotor: a drooped disc barely answers
  const auth = clamp(0.15 + 0.85 * nr2, 0.15, 1);

  // full deflection reaches ±40° pitch / ±54° bank — enough for steep
  // turns and aggressive quick-stops without losing the SAS-stable feel
  // (testers called the old ±26°/±34° envelope "on rails")
  //
  // …but the SAS is not a cage: the last ~8% of stick throw washes the
  // attitude hold out into a pure RATE command, so holding the stick on
  // the stop rolls (or flips) the ship straight through — you CAN roll a
  // helicopter; you usually shouldn't. The attitude error is capped too,
  // so a knocked-over ship recovers at a realistic cyclic rate instead of
  // rubber-banding elastically upright.
  const overP = clamp((Math.abs(inp.pitch) - 0.92) / 0.08, 0, 1);
  const overR = clamp((Math.abs(inp.roll) - 0.92) / 0.08, 0, 1);
  const targetPitch = inp.pitch * 0.7;   // + = nose up
  const targetRoll = -inp.roll * 0.95;   // euler.z, − = bank right
  let aaX = (
    (clamp(wrapAngle(targetPitch - _euler.x), -1.1, 1.1) * 4.5 * spec.pitchRate - av.x * 3.8) * (1 - overP) +
    (inp.pitch * spec.pitchRate * 2.0 - av.x * 2.2) * overP
  ) * auth;
  let aaZ = (
    (clamp(wrapAngle(targetRoll - _euler.z), -1.1, 1.1) * 4.0 * spec.rollRate - av.z * 4.2) * (1 - overR) +
    (-inp.roll * spec.rollRate * 2.0 - av.z * 2.2) * overR
  ) * auth;

  // flapback: the advancing blade lifts harder as speed builds, tilting the
  // disc aft — the nose wants up with speed and holding cruise takes a
  // standing push of forward cyclic (speed stability, the real heli feel)
  aaX += vh * 0.008;

  // vortex ring buffet: the ring is turbulent — the ship bucks and rolls
  if (vrs > 0) {
    st.gustT += dt * 4;
    aaX += Math.sin(st.gustT * 7.3) * 0.55 * vrs;
    aaZ += Math.sin(st.gustT * 9.1 + 1.7) * 0.7 * vrs;
  }

  let slip = 0;
  if (vh > 2) slip = Math.atan2(_vLocal.x, -_vLocal.z);
  let aaY =
    (-inp.yaw * spec.yawRate * 2.6 -
      av.y * 3.0 -
      slip * 2.4 * clamp(vh / 25, 0, 1)) * auth -
    (engineOut ? 0 : coll * 0.22 * lowV); // torque: nose walks right at power in the hover

  // light turbulence, strongest down low (same shaping as fixed-wing)
  if (turbulence > 0 && !st.onGround) {
    st.gustT += dt;
    const g = st.gustT;
    const ti = turbulence * (0.35 + 0.65 * clamp(1 - st.pos.y / 2500, 0, 1));
    aaX += (Math.sin(g * 2.17) + Math.sin(g * 5.3 + 2.0)) * 0.04 * ti;
    aaZ += (Math.sin(g * 1.73 + 4.0) + Math.sin(g * 4.1 + 1.0)) * 0.06 * ti;
    aaY += Math.sin(g * 1.31 + 2.6) * 0.03 * ti;
    st.vel.y += Math.sin(g * 2.43 + 0.7) * 0.5 * ti * dt;
  }

  // --- skid gear ---
  const surfaceY = Math.max(groundY, WATER_LEVEL - 0.5);
  const contactY = surfaceY + spec.gearHeight;
  if (st.pos.y <= contactY) {
    const sinkRate = -st.vel.y;
    _up.set(0, 1, 0).applyQuaternion(st.quat);
    const onWater = groundY < WATER_LEVEL - 0.6;
    if (onWater) {
      crash(st, V > 20 ? 'HIT THE WATER AT SPEED' : 'DITCHED IN THE SEA');
      return;
    }
    // skid crush + collapsing seats soak up a far harder arrival in a real
    // autorotation — anything up to a ~30 kt (15.4 m/s) impact is survivable
    // with the engine out, against the 5 m/s powered limit. Botch the flare
    // worse than that and it is still a wreck: vertical autos stay deadly.
    const sinkLimit = engineOut ? 15.4 : 5;
    if (sinkRate > sinkLimit) {
      crash(st, 'STRUCTURAL FAILURE — HARD LANDING');
      return;
    }
    if (_up.y < 0.85) {
      crash(st, 'ROLLED THE SKIDS ON TOUCHDOWN');
      return;
    }
    if (surfaceSlope(heightAt, st.pos.x, st.pos.z) > 0.28) {
      crash(st, 'TOUCHED DOWN ON STEEP GROUND');
      return;
    }
    if (Math.hypot(st.vel.x, st.vel.z) > 16) { // GROUND speed — wind doesn't dig skids in
      crash(st, 'SKIDS DUG IN — TOO FAST');
      return;
    }

    st.onGround = true;
    st.pos.y = contactY;
    if (st.vel.y < 0) st.vel.y = 0;

    // skids scrape to a stop fast; there is no steering on the ground
    _hVel.set(st.vel.x, 0, st.vel.z);
    const gs = _hVel.length();
    if (gs > 1e-6) {
      const drop = Math.min((6 + gs * 0.4) * dt, gs);
      st.vel.addScaledVector(_hVel.normalize(), -drop);
    }
    aaY -= av.y * 6;
    aaZ += (0 - _euler.z) * 9 - av.z * 6;
    aaX += (spec.groundPitch - _euler.x) * 7 - av.x * 4;
    st.gForce = 1;
  } else {
    st.onGround = false;
  }

  av.x += aaX * dt;
  av.y += aaY * dt;
  av.z += aaZ * dt;

  _dq.set(av.x * dt * 0.5, av.y * dt * 0.5, av.z * dt * 0.5, 1).normalize();
  st.quat.multiply(_dq).normalize();

  _fwd.set(0, 0, -1).applyQuaternion(st.quat);
  st.heading = Math.atan2(_fwd.x, -_fwd.z);
  _euler.setFromQuaternion(st.quat, 'YXZ');
  st.pitchAngle = _euler.x;
  st.rollAngle = _euler.z;
}

function surfaceSlope(heightAt: HeightFn, x: number, z: number): number {
  const e = 6;
  const dx = heightAt(x + e, z) - heightAt(x - e, z);
  const dz = heightAt(x, z + e) - heightAt(x, z - e);
  return Math.hypot(dx, dz) / (2 * e);
}

/** End the flight against something solid (terrain or an obstacle). */
export function crash(st: FlightState, reason: string): void {
  st.crashed = true;
  st.crashReason = reason;
  st.vel.multiplyScalar(0.1);
  st.angVel.set(0, 0, 0);
}

/** 1g stall speed (m/s, sea level) at a flap setting 0..1. */
export function stallSpeed(spec: AircraftSpec, flaps: number): number {
  const clMax = spec.cl0 + spec.clSlope * spec.stallAoA + spec.flapsCl * flaps;
  return Math.sqrt((2 * spec.mass * GRAV) / (1.225 * spec.wingArea * clMax));
}

/** Reference approach speed: 1.3 × the stall speed in the configuration. */
export function approachSpeed(spec: AircraftSpec, flaps: number): number {
  return stallSpeed(spec, flaps) * 1.3;
}

/** Best-glide speed, m/s TRUE (what the tape shows) at altitude `y`: where
 *  lift/drag peaks (CL² = CD0·π·e·AR), clean. What to pitch for when the
 *  engines have gone quiet — it rises with height as the air thins. */
export function bestGlideSpeed(spec: AircraftSpec, y = 0): number {
  const clMax = spec.cl0 + spec.clSlope * spec.stallAoA;
  const cl = Math.min(Math.sqrt(spec.cd0 * Math.PI * 0.72 * spec.aspect), clMax * 0.75);
  const rho = 1.225 * Math.exp(-Math.max(y, 0) / 8500);
  return Math.sqrt((2 * spec.mass * GRAV) / (rho * spec.wingArea * cl));
}

/** A runway end to fly to (structurally an IlsApproach — kept local so the
 *  flight model stays free of nav imports). */
export interface ApproachTarget {
  course: number;
  thrX: number;
  thrZ: number;
  elev: number;
}

/**
 * Put the aircraft on final: `distance` metres from the threshold, on the
 * 3° glide path (plus `offAlt`), `offLat` metres right of the centreline,
 * configured and TRIMMED for the approach — gear down, the given flap, at
 * reference speed, crabbed into the current wind so the ground track runs
 * down the centreline, engine spooled to the power the descent needs.
 * Returns the control settings the caller should load into its inputs.
 * Helicopters arrive level at 60 kt, 150 m above the field.
 */
export function spawnOnApproach(
  spec: AircraftSpec,
  st: FlightState,
  app: ApproachTarget,
  distance: number,
  flaps = 2 / 3,
  offLat = 0,
  offAlt = 0,
): { throttle: number; flaps: number; speed: number } {
  const dirX = Math.sin(app.course);
  const dirZ = -Math.cos(app.course);
  const heli = spec.engine === 'heli';
  const gamma = heli ? 0 : -3 * Math.PI / 180;
  if (heli || spec.flapsCl <= 0) flaps = 0;
  const V = heli ? 31 : approachSpeed(spec, flaps);

  const x = app.thrX - dirX * distance - dirZ * offLat;
  const z = app.thrZ - dirZ * distance + dirX * offLat;
  // glide path from the station 300 m inside the threshold (2.5 m mast)
  const y = heli
    ? app.elev + 150 + offAlt
    : app.elev + 2.5 + Math.tan(-gamma) * (distance + 300) + offAlt;
  st.pos.set(x, y, z);

  // air velocity that makes the GROUND track follow the course in this wind
  const horiz = V * Math.cos(gamma);
  const wAlong = windX * dirX + windZ * dirZ;
  const wSq = windX * windX + windZ * windZ;
  const gs = wAlong + Math.sqrt(Math.max(horiz * horiz - wSq + wAlong * wAlong, 1));
  const ax = gs * dirX - windX;
  const az = gs * dirZ - windZ;
  const hdg = Math.atan2(ax, -az);
  st.vel.set(gs * dirX, V * Math.sin(gamma), gs * dirZ);

  // trim: the alpha that carries the weight at this speed and flap
  const rho = 1.225 * Math.exp(-Math.max(y, 0) / 8500);
  const qbar = 0.5 * rho * V * V;
  let alpha = 0;
  let throttle = 0.62; // helicopter: just under hover collective at ETL
  if (!heli) {
    const clNeed = (spec.mass * GRAV * Math.cos(gamma)) / (qbar * spec.wingArea);
    alpha = clamp(
      (clNeed - spec.cl0 - spec.flapsCl * flaps) / spec.clSlope,
      -0.35 * spec.stallAoA, 0.7 * spec.stallAoA,
    );
    const cd = spec.cd0 + (clNeed * clNeed) / (Math.PI * 0.72 * spec.aspect) +
      spec.flapsCd * flaps + (spec.retractableGear ? spec.gearCd : 0);
    const need = qbar * spec.wingArea * cd + spec.mass * GRAV * Math.sin(gamma);
    const speedLoss = 1 - spec.propFalloff * clamp(V / spec.vne, 0, 1);
    const altLoss = spec.engine === 'jet' ? 0.45 + 0.55 * (rho / 1.225) : 0.6 + 0.4 * (rho / 1.225);
    throttle = clamp(need / (spec.maxThrust * speedLoss * altLoss), 0, 0.95);
  }
  st.quat.setFromEuler(new THREE.Euler(heli ? -0.06 : gamma + alpha, -hdg, 0, 'YXZ'));
  st.angVel.set(0, 0, 0);
  st.onGround = false;
  st.crashed = false;
  st.crashReason = '';
  st.stalled = false;
  st.gForce = 1;
  st.spool = throttle;
  st.gustT = 0;
  st.trimAoA = alpha;
  st.rotorRpm = 1;
  st.vrs = 0;
  st.airspeed = V;
  st.heading = hdg;
  st.pitchAngle = gamma + alpha;
  st.rollAngle = 0;
  return { throttle, flaps, speed: V };
}

/** Park the aircraft at the runway threshold, pointing down the strip.
 *  At a parallel-runway international this is the MAIN (western) runway. */
export function spawnOnRunway(
  spec: AircraftSpec,
  st: FlightState,
  heightAt: HeightFn,
  field: AirfieldDef = AIRPORTS[0],
): void {
  // threshold = centre minus (half length − 150 m) along the runway heading
  const d = field.length / 2 - 150;
  const across = field.rwySep ? -field.rwySep / 2 : 0;
  const x = field.x - field.sinH * d + field.cosH * across;
  const z = field.z + field.cosH * d + field.sinH * across;
  st.pos.set(x, 0, z);
  st.pos.y = heightAt(x, z) + spec.gearHeight;
  st.quat.setFromEuler(new THREE.Euler(spec.groundPitch, -field.heading, 0, 'YXZ'));
  st.vel.set(0, 0, 0);
  st.angVel.set(0, 0, 0);
  st.onGround = true;
  st.crashed = false;
  st.crashReason = '';
  st.stalled = false;
  st.gForce = 1;
  st.spool = 0;
  st.gustT = 0;
  st.trimAoA = 0;
  st.rotorRpm = 1;
  st.vrs = 0;
}
