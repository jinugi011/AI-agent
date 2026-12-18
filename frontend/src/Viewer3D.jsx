import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

const mats = (m) => [m].flat().filter(Boolean);
const each = (m, f) => (Array.isArray(m) ? m.map(f) : f(m));

/** three.js 장면. 화면(React)과는 set* 함수와 open() 으로만 주고받는다 */
function createStage(el) {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.toneMapping = THREE.NeutralToneMapping;
  el.prepend(renderer.domElement);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x3a3d44);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const room = pmrem.fromScene(new RoomEnvironment(), 0.04);
  const camera = new THREE.PerspectiveCamera(35, 1, 0.01, 100);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  const sun = new THREE.DirectionalLight(0xffffff, 1.5);
  sun.position.set(2, 4, 3);
  scene.add(sun);
  const ramp = new THREE.DataTexture(new Uint8Array([120, 120, 255, 255]), 4, 1, THREE.RedFormat);
  ramp.needsUpdate = true;
  const clock = new THREE.Clock();
  const view = { look: 'texture', bones: false, wire: false };
  let model; let mixer; let action; let clips = []; let skeleton; let grid; let box;

  const clear = () => {
    if (!model) return;
    const gone = new Set();
    model.traverse((o) => {
      if (o.geometry) gone.add(o.geometry);
      if (o.isSkinnedMesh) gone.add(o.skeleton);
      for (const m of [o.userData.texture, o.userData.toon, o.userData.clay].flat().filter(Boolean)) {
        gone.add(m);
        Object.values(m).forEach((v) => { if (v?.isTexture && v !== ramp) gone.add(v); });
      }
    });
    gone.forEach((x) => x.dispose());
    for (const o of [model, skeleton, grid]) if (o) { scene.remove(o); if (o !== model) o.dispose(); }
    model = skeleton = grid = mixer = action = box = null;
  };
  const apply = () => {
    const toon = view.look === 'toon';
    scene.environment = toon ? null : room.texture;
    sun.intensity = toon ? 3 : 1.5;
    model?.traverse((o) => {
      if (!o.isMesh) return;
      o.material = o.userData[view.look];
      mats(o.material).forEach((m) => { m.wireframe = view.wire; });
    });
    if (skeleton) skeleton.visible = view.bones;
  };
  const frame = () => {
    if (!box) return;
    const size = box.getSize(new THREE.Vector3()).length() || 1;
    const mid = box.getCenter(new THREE.Vector3());
    camera.near = size / 100; camera.far = size * 50; camera.updateProjectionMatrix();
    const fit = size / 2 / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2)) / Math.min(1, camera.aspect);
    camera.position.copy(mid).add(new THREE.Vector3(0.5, 0.25, 1).normalize().multiplyScalar(fit));
    controls.target.copy(mid); controls.update();
  };
  const play = (index) => {
    action?.stop();
    action = clips[index] ? mixer.clipAction(clips[index]).play() : null;
    if (action) action.paused = false;
    else model?.traverse((o) => o.isSkinnedMesh && o.skeleton.pose());
  };
  const show = (gltf) => {
    clear();
    model = gltf.scene; clips = gltf.animations;
    let tris = 0; const bones = new Set(); const all = new Set(); const maps = new Set();
    model.traverse((o) => {
      if (o.isBone) bones.add(o);
      if (!o.isMesh) return;
      o.frustumCulled = false;
      tris += (o.geometry.index ?? o.geometry.attributes.position).count / 3;
      each(o.material, (m) => { all.add(m); if (m.map) maps.add(m.map); });
      o.userData.texture = o.material;
      o.userData.toon = each(o.material, (m) => new THREE.MeshToonMaterial({ map: m.map ?? null, color: m.color, gradientMap: ramp, side: m.side, vertexColors: m.vertexColors, transparent: m.transparent, opacity: m.opacity, alphaTest: m.alphaTest }));
      o.userData.clay = each(o.material, (m) => new THREE.MeshStandardMaterial({ color: 0xc9c5bd, roughness: 0.9, side: m.side }));
    });
    scene.add(model);
    model.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(model, true);
    const s = box.getSize(new THREE.Vector3());
    if (bones.size) {
      skeleton = new THREE.SkeletonHelper(model);
      skeleton.material.depthTest = false;
      scene.add(skeleton);
    }
    grid = new THREE.GridHelper(s.length() * 2, 20, 0x70747d, 0x50545c);
    grid.position.y = box.min.y;
    scene.add(grid);
    mixer = new THREE.AnimationMixer(model);
    play(0); apply(); frame();
    return {
      clips: clips.map((c, i) => c.name || `동작 ${i + 1}`), bones: bones.size,
      lines: [
        `삼각형 ${Math.round(tris).toLocaleString()}개 · 재질 ${all.size}개`,
        maps.size ? `텍스처 ${[...maps].map((t) => `${t.image.width}×${t.image.height}`).join(', ')}` : '텍스처 없음',
        bones.size ? `뼈 ${bones.size}개 · 동작 ${clips.length}개` : '리깅 없음',
        `높이 ${s.y.toFixed(2)}m`,
      ],
    };
  };
  const watch = new ResizeObserver(() => {
    const { clientWidth: w, clientHeight: h } = el;
    if (!w || !h) return;
    renderer.setSize(w, h);
    camera.aspect = w / h; camera.updateProjectionMatrix();
  });
  watch.observe(el);
  renderer.setAnimationLoop(() => { mixer?.update(clock.getDelta()); controls.update(); renderer.render(scene, camera); });

  return {
    clear, frame, play,
    /** 읽는 사이 다른 모델을 열었으면(stale) 버린다 */
    async open(data, stale) {
      const gltf = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(data, '');
      return stale() ? null : show(gltf);
    },
    set(k, v) { view[k] = v; apply(); },
    spin(on) { controls.autoRotate = on; },
    pause(on) { if (action) action.paused = on; },
    destroy() {
      renderer.setAnimationLoop(null); watch.disconnect(); clear(); controls.dispose();
      ramp.dispose(); room.dispose(); pmrem.dispose(); renderer.dispose(); renderer.domElement.remove();
    },
  };
}

/** GLB 뷰어. url(주소) 이나 file(끌어다 놓은 파일) 하나를 연다 */
export default function Viewer3D({ url, file, name, tall }) {
  const el = useRef(null);
  const stage = useRef(null);
  const [note, setNote] = useState('');
  const [info, setInfo] = useState(null);
  const [look, setLook] = useState('texture');
  const [on, setOn] = useState({ bones: false, wire: false, spin: false });
  const [clip, setClip] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    try { stage.current = createStage(el.current); } catch { setNote('이 브라우저에서는 3D 화면을 열 수 없습니다. 파일을 내려받아 보세요.'); }
    return () => { stage.current?.destroy(); stage.current = null; };
  }, []);
  useEffect(() => {
    if (!stage.current || !(file || url)) return undefined;
    const abort = new AbortController();
    setNote('여는 중…'); setInfo(null);
    (async () => {
      let data;
      if (file) data = await file.arrayBuffer();
      else {
        const r = await fetch(url, { signal: abort.signal });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        data = await r.arrayBuffer();
      }
      const got = await stage.current?.open(data, () => abort.signal.aborted || !stage.current);
      if (got) { setInfo(got); setClip(0); setPaused(false); setNote(''); }
    })().catch((e) => { if (!abort.signal.aborted) { stage.current?.clear(); setNote(`3D 파일을 열지 못했습니다: ${e.message}`); } });
    return () => abort.abort();
  }, [url, file]);

  const toggle = (k) => (e) => {
    const v = e.target.checked;
    setOn({ ...on, [k]: v });
    if (k === 'spin') stage.current?.spin(v); else stage.current?.set(k, v);
  };
  return (
    <div className={`m3-viewer${tall ? ' tall' : ''}`}>
      <div className="m3-view" ref={el}>
        {note && <p role="status">{note}</p>}
        {info && <div className="m3-info">{name && <strong>{name}</strong>}{info.lines.map((l) => <span key={l}>{l}</span>)}</div>}
      </div>
      <div className="m3-bar">
        <label>보기 <select value={look} onChange={(e) => { setLook(e.target.value); stage.current?.set('look', e.target.value); }}>
          <option value="texture">텍스처</option><option value="toon">툰</option><option value="clay">형태만</option></select></label>
        {info?.bones > 0 && <label><input type="checkbox" checked={on.bones} onChange={toggle('bones')} /> 뼈대</label>}
        <label><input type="checkbox" checked={on.wire} onChange={toggle('wire')} /> 폴리곤 선</label>
        <label><input type="checkbox" checked={on.spin} onChange={toggle('spin')} /> 자동 회전</label>
        {info?.clips.length > 0 && (
          <label>동작 <select value={clip} onChange={(e) => { const i = Number(e.target.value); setClip(i); setPaused(false); stage.current?.play(i); }}>
            <option value={-1}>기본 자세</option>{info.clips.map((c, i) => <option key={c + i} value={i}>{c}</option>)}</select></label>)}
        {info?.clips.length > 0 && clip >= 0 && (
          <button type="button" className="secondary aw-small" onClick={() => { stage.current?.pause(!paused); setPaused(!paused); }}>{paused ? '재생' : '멈춤'}</button>)}
        <button type="button" className="secondary aw-small" onClick={() => stage.current?.frame()}>시점 초기화</button>
      </div>
    </div>
  );
}
