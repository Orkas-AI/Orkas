'use strict';

// A single shot lives in its own timeline so it never replaces an existing edit.
function drawShot(THREE, GLTFLoader, spec, url, drops) {
  const [w, h] = spec.size;
  const renderer = new THREE.WebGLRenderer({ canvas: document.querySelector('canvas'), antialias: true, preserveDrawingBuffer: true });
  renderer.setSize(w, h, false);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(spec.background);
  const rig = new THREE.Group();
  scene.add(rig);
  const studio = new THREE.PerspectiveCamera(spec.fov, w/h, 0.01, 2000);
  let camera = studio, mixer, action;
  const rad = THREE.MathUtils.degToRad;
  for (const part of spec.parts) {
    const [x, y, z] = part.size;
    const geometry = part.kind === 'ball' ? new THREE.SphereGeometry(1,36,24)
      : part.kind === 'box' ? new THREE.BoxGeometry(2*x,2*y,2*z)
      : part.kind === 'cylinder' ? new THREE.CylinderGeometry(x,z,y,80)
      : new THREE.TorusGeometry(x,y,12,64);
    const mat = new THREE.MeshPhysicalMaterial({ color:part.color, metalness: spec.metal ?? part.metal,
      roughness:spec.roughness ?? part.rough, clearcoat:0.38,
      transmission:part.jelly ? 0.28 : 0, thickness:0.5, ior:1.34 });
    const obj = new THREE.Mesh(geometry,mat);
    if (part.kind === 'ball') obj.scale.set(x,y,z);
    obj.position.set(...part.at);
    obj.rotation.z = rad(part.tilt);
    if (part.kind === 'ring') obj.rotation.x = Math.PI/2;
    rig.add(obj);
  }
  const particles = drops(spec,0).map(() => {
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(1,16,10),
      new THREE.MeshPhysicalMaterial({ color:spec.color || '#55deff', roughness:0.08, transmission:0.44, thickness:0.16 }));
    scene.add(mesh);
    return mesh;
  });
  if (spec.physics !== 'none') {
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(120,120),
      new THREE.MeshStandardMaterial({color:spec.background,roughness:0.34}));
    ground.rotation.x = -Math.PI/2;
    ground.position.y = spec.floor;
    scene.add(ground);
  }
  for (const light of spec.lights) {
    const key = new THREE.PointLight(light.color,light.power*spec.light);
    key.position.set(...light.at);
    scene.add(key);
  }
  scene.add(new THREE.HemisphereLight(0xfffffa,0x948c91,0.85*spec.light));
  const ready = url && new GLTFLoader().loadAsync(url).then(gltf => {
    rig.add(gltf.scene);
    if(spec.camera === 'asset') {
      camera = gltf.cameras[0];
      if(!camera?.isPerspectiveCamera) throw Error('Choose a perspective scene camera.');
      camera.aspect = w/h;
      camera.updateProjectionMatrix();
    }
    gltf.scene.traverse(o => {
      if(!o.isMesh) return;
      for(const m of [].concat(o.material)) {
        if(spec.metal !== undefined) m.metalness = spec.metal;
        if(spec.roughness !== undefined) m.roughness = spec.roughness;
        if(spec.color) m.color.set(spec.color);
      }
    });
    if(gltf.animations.length) {
      mixer = new THREE.AnimationMixer(gltf.scene);
      action = mixer.clipAction(gltf.animations[0]);
      action.setLoop(THREE.LoopOnce,1);
      action.clampWhenFinished = true;
      action.play();
    }
  });
  return async t => {
    await ready;
    const p = spec.poses[Math.max(0, Math.min(spec.frames-1,Math.round(t*spec.fps)))];
    if (mixer) { action.reset().play(); mixer.setTime(p.time); }
    rig.position.set(...p.at);
    rig.rotation.y = rad(p.yaw);
    rig.scale.set(...p.stretch);
    if(camera === studio) {
      const radius = p.distance * Math.cos(rad(spec.pitch));
      camera.position.set(radius * Math.sin(rad(p.azimuth)), p.distance * Math.sin(rad(spec.pitch)), radius * Math.cos(rad(p.azimuth)));
      camera.lookAt(0,0,0);
    }
    drops(spec,p.time).forEach(([x,y,z,r],i) => {
      particles[i].position.set(x,y,z);
      particles[i].scale.setScalar(r);
    });
    renderer.render(scene,camera);
  };
}
function page(spec, drops) {
  const data = JSON.stringify(spec).replace(/</g, '\\u003c');
  return `<!doctype html><html><head>
<meta charset="utf-8">
<script src="./assets/vendor/gsap.min.js"></script>
<script type="importmap">{"imports":{"three":"./assets/vendor/three/three.module.min.js","three/addons/":"./assets/vendor/three/addons/"}}</script>
<style>body{margin:0}canvas{display:block;width:100%;height:100%}</style></head>
<body><main data-composition-id="main"><section data-scene-id="shot"><canvas></canvas></section></main>
<script>window.__timelines={};window.__sceneFrames={};</script>
<script type="module">
import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
// ORKAS-SCENE-MOTION-BEGIN:shot
{
window.__timelines.shot=gsap.timeline({paused:true});
window.__sceneFrames.shot=(${drawShot})(THREE,GLTFLoader,${data},${spec.model ? "'./assets/models/shot.glb'" : 'null'},${drops});
}
// ORKAS-SCENE-MOTION-END:shot
</script></body></html>`;
}

module.exports = { page };
