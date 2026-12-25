'use strict';

const { strategy } = require('./direction-plan.cjs');

// Only numeric adjustments and approved display choices can come back from an
// offline editor. Source identity and motion bindings stay with the production.
const choices = {
  engine: ['auto', 'three', 'hybrid', 'blender'], style: ['standard', 'realistic'],
  physics: ['none', 'jelly', 'liquid', 'bounce'], camera: ['studio', 'asset'],
  preferred: ['auto', 'three', 'blender'],
};
const ranges = {
  light: [0, 8], roughness: [0, 1], metal: [0, 1], fov: [5, 130], distance: [0.1, 500],
  azimuth: [-3600, 3600], orbit: [-720, 720], yaw: [-3600, 3600], spin: [-1440, 1440],
  samples: [1, 256], long_edge: [160, 3840], radius: [0.01, 20], floor: [-500, 500],
  restitution: [0, 1], pitch: [-85, 85], dolly: [-20, 20],
};
const knobs = [...Object.keys(choices), ...Object.keys(ranges), 'background', 'color'];

function tuneScene(shot, patch, check) {
  check(shot.scene3d && patch && typeof patch === 'object' && !Array.isArray(patch)
    && Object.keys(patch).every(k => knobs.includes(k)), 'Adjust an existing 3D shot without changing its source.');
  for (const [k, value] of Object.entries(patch)) {
    if (value === null) delete shot.scene3d[k];
    else shot.scene3d[k] = value;
  }
}

function validateScene(shot, board, i, check) {
  const s = shot.scene3d;
  check(board.production && !shot.source && !shot.still && (!shot.need || ['graphics', 'motion'].includes(shot.need))
    && !shot.estimate && shot.frames <= Math.min(3600, board.fps * 120),
  'Use one local 3D source and up to 120 seconds or 3600 frames. Remove the generation estimate.');
  check(s && typeof s === 'object' && !Array.isArray(s)
    && Object.keys(s).every(k => [...knobs, 'model', 'primitive', 'at', 'velocity'].includes(k)),
  'Check the 3D shot settings.');
  check((s.model !== undefined) !== (s.primitive !== undefined)
    && (s.model === undefined || (typeof s.model === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(s.model)))
    && (s.primitive === undefined || ['box', 'sphere', 'can', 'cup', 'crab'].includes(s.primitive)),
  'Choose one local GLB model ID or a supported primitive.');
  for (const [key, allowed] of Object.entries(choices)) {
    check(s[key] === undefined || allowed.includes(s[key]), 'Choose a supported 3D setting.');
  }
  for (const [key, [lo, hi]] of Object.entries(ranges)) {
    const v = s[key];
    check(v === undefined || (Number.isFinite(v) && v >= lo && v <= hi
      && (!['long_edge', 'samples'].includes(key) || Number.isInteger(v))), 'Check 3D range for ' + key + '.');
  }
  for (const v of [s.at, s.velocity]) check(v === undefined ||
    (Array.isArray(v) && v.length === 3 && v.every(n => Number.isFinite(n) && Math.abs(n) <= 500)),
  'Use three finite coordinates within 500 metres.');
  for (const v of [s.background, s.color]) check(v === undefined || (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)),
    'Use a six-digit colour.');
  const { engine, carry } = strategy(board, shot);
  check(!s.preferred || s.preferred === 'auto' || engine === 'hybrid' || engine === s.preferred,
    'Select a take that belongs to this render mode.');
  check(s.camera !== 'asset' || s.model, 'An embedded camera needs a GLB.');
  if (carry === 'motion' && board.shots[i - 1]?.scene3d) {
    const before = board.shots[i - 1].scene3d;
    check(before.model === s.model && before.primitive === s.primitive,
      'Use the same animated subject to continue motion, or reset the join.');
  }
}

function scenePlan(board, check) {
  const shots = [];
  let prior;
  for (const s of board.shots) {
    if (!s.scene3d) { prior = undefined; continue; }
    const { engine, carry } = strategy(board, s);
    const prev = carry === 'motion' && prior;
    const cfg = s.scene3d;
    const longest = cfg.long_edge ?? prev?.long_edge ?? 1280;
    const ratio = board.aspect.split(':').map(Number);
    const size = ratio.map(d => 2 * Math.round(longest * d / Math.max(...ratio) / 2));
    const scene = {
      camera: 'studio', background: '#163c42', light: 1, distance: 5, pitch: 8, fov: 35,
      spin: 0, yaw: 0, orbit: 0, azimuth: 0, dolly: 0, at: [0, 0, 0], velocity: [0, 0, 0],
      physics: 'none', radius: 1, floor: -1, restitution: 0.67, samples: 16,
      ...(prev && Object.fromEntries(['camera', 'distance', 'pitch', 'fov', 'spin', 'yaw', 'orbit', 'azimuth', 'dolly',
        'at', 'velocity', 'physics', 'radius', 'floor', 'restitution'].map(k => [k, prev[k]]))),
      ...cfg, id: s.id, engine, frames: s.frames, fps: board.fps, size, long_edge: longest,
      ...(s.style?.palette && { background: s.style.palette[0], palette: s.style.palette }),
      startFrame: prev ? prev.startFrame + prev.frames : 0,
    };
    if (prev) {
      for (const k of ['at','velocity','spin','yaw','orbit','azimuth','pitch','distance','fov','dolly','camera','physics','floor','radius','restitution']) {
        check(JSON.stringify(scene[k]) === JSON.stringify(prev[k]),
          'A continued 3D action inherits its motion and camera. Edit the first shot or reset the join.');
      }
    }
    check(scene.distance + scene.dolly * (scene.startFrame + scene.frames - 1) / board.fps > 0.05,
      'Shorten the camera move before it crosses the target.');
    if (cfg.model) scene.sha256 = board.models[cfg.model];
    shots.push(scene);
    prior = scene;
  }
  return { schema: 1, revision: board.revision, units: 'metres', up: 'Y', shots };
}

// Sample in absolute time across linked shots. Gravity, contact and damped
// compression use a fixed sub-step. Radial expansion preserves jelly volume.
function poses(s) {
  const rows = [];
  const [x, y, z] = s.at, [vx, vy, vz] = s.velocity;
  const gravity = ['bounce', 'jelly'].includes(s.physics);
  let h = y, speed = vy, squash = 0, rate = 0;
  const steps = Math.ceil(120 / s.fps), dt = 1 / (s.fps * steps);
  for (let i = 0; i < s.startFrame + s.frames; i++) {
    const t = i / s.fps;
    if (i >= s.startFrame) {
      const scale = 1 - squash, side = 1 / Math.sqrt(scale);
      const height = gravity ? Math.max(h, s.floor + s.radius) - s.radius * squash : y + vy * t;
      rows.push({ at: [x + vx*t, height, z + vz*t], velocity: [vx, gravity ? speed : vy, vz],
        yaw: s.yaw + s.spin*t, azimuth: s.azimuth + s.orbit*t, distance: s.distance + s.dolly*t,
        stretch: [side, scale, side], time: t });
    }
    if (gravity) for (let k = 0; k < steps; k++) {
      speed -= 9.81 * dt;
      h += speed * dt;
      if (h < s.floor + s.radius) {
        h = s.floor + s.radius;
        if (s.physics === 'jelly' && speed < -0.3) rate += Math.min(11, -speed * 2.5);
        speed = speed < -0.3 ? -speed * s.restitution : 0;
      }
      rate -= (620 * squash + 11 * rate) * dt;
      squash = Math.max(-0.23, Math.min(0.5, squash + rate * dt));
    }
  }
  return rows;
}


// Small parametric actors are useful before a product model is available.
// Both renderers consume the same dimensions, material values and transforms.
function primitives(s) {
  const parts = [];
  function add(kind, size, at, color, metal = 0, rough = 0.32, tilt = 0, jelly = false) {
    parts.push({ kind, size, at, color, metal, rough, tilt, jelly });
  }
  const red = s.color || '#ff653b', cream = '#fff4da', silver = '#c4cbd1';
  const ball = (a, p, c, tilt = 0, jelly = false) => add('ball', a, p, c, 0, 0.2, tilt, jelly);
  if (s.primitive === 'can') {
    add('cylinder', [0.55,1.86,0.55], [0,0,0], red, 0.55);
    for (const sign of [-1,1]) {
      add('cylinder', [0.51,0.12,0.51], [0,0.94*sign,0], silver, 0.85);
      add('cylinder', [0.53,0.045,0.53], [0,0.974*sign,0], silver, 0.95,0.19);
      add('cylinder', [0.554,0.02,0.554], [0,0.78*sign,0], cream,0.2);
    }
    ball([0.33,0.33,0.065],[0,0,0.527],cream);
    ball([0.25,0.25,0.05],[0,0,0.556],'#ffa328');
    ball([0.13,0.05,0.04],[0.14,0.33,0.537],'#00543c',30);
  } else if (s.primitive === 'cup') {
    add('cylinder', [0.58,0.075,0.58], [0,-0.62,0], cream);
    add('cylinder', [0.76,1.18,0.76], [0,0,0],s.color || '#e7bb84');
    add('cylinder', [0.72,0.055,0.72], [0,0.58,0],'#4e2110');
    add('ring',[0.75,0.035,1],[0,0.59,0],cream);
    add('handle',[0.36,0.086,1],[0.77,0,0],cream);
    for (let j = 0; j < 5; j++) {
      ball([0.26-0.03*j,0.011,0.20],[0,0.613,-0.3+0.14*j],cream);
    }
  } else if (s.primitive === 'crab') {
    ball([0.79,0.58,0.53],[0,-0.1,0],red,0,true);
    for (const x of [-1,1]) {
      ball([0.11,0.23,0.12],[0.29*x,0.42,0.06],red,-10*x,true);
      ball([0.165,0.20,0.155],[0.32*x,0.61,0.12],cream);
      ball([0.085,0.118,0.079],[0.32*x,0.62,0.236],'#132435');
      ball([0.028,0.039,0.024],[0.32*x-0.019,0.68,0.304],'#ffffff');
      ball([0.16,0.057,0.04],[0.44*x,0,0.435],'#fc3550',15*x);
      ball([0.12,0.38,0.13],[0.88*x,0.09,0],red,-42*x,true);
      ball([0.27,0.29,0.22],[1.12*x,0.36,0],red,0,true);
      for(const k of [-1,1]) ball([0.094,0.205,0.115],[1.12*x+0.138*k,0.58,0],red,-15*k,true);
      for(let j=0;j<3;j++) {
        ball([0.32,0.105,0.12],[(0.91-j*0.115)*x,-0.31-j*0.15,0.19*j-0.1],red,(17+j*6)*x,true);
        ball([0.09,0.19,0.105],[(1.15-j*0.114)*x,-0.45-j*0.16,0.19*j-0.1],red,17*x,true);
      }
      ball([0.072,0.021,0.022],[0.055*x,0.063,0.51],'#571c27',22*x);
    }
  } else if (s.primitive) add(s.primitive === 'box' ? 'box' : 'ball', [1,1,1], [0,0,0],red,0,0.28,0,s.physics === 'jelly');
  return parts;
}

// Ballistic liquid parcels with a fixed emitter, gravity and a dissipative
// collision on the support. Blender fuses nearby parcels into one surface.
function drops(s, time) {
  if (s.physics !== 'liquid') return [];
  const result = [];
  for (let k=0;k<44;k++) {
    const t = (time + k/44 * 1.3) % 1.3;
    const angle = k * 2.39996, speed = 0.8 + 0.35*Math.cos(k);
    const lift = 3.8 + 0.55*Math.sin(k);
    const landing = (lift + Math.sqrt(lift*lift + 19.62*0.6))/9.81;
    const bounce = Math.max(0, t-landing);
    const h = bounce ? Math.max(0,bounce*(1.35-4.905*bounce)) : 0.6+t*(lift-4.905*t);
    const r = 0.45 + speed * t;
    result.push([r*Math.cos(angle),s.floor + h + 0.055,r*Math.sin(angle), (0.065 + 0.022*Math.cos(3*k))*Math.min(1,(1.3-t)*6)]);
  }
  return result;
}
module.exports = { tuneScene, validateScene, scenePlan, poses, primitives, drops };
