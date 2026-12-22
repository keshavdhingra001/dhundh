// Dhundh simulator: a pre-dawn NH-44 divided highway rendered with physically exact fog.
// World convention: camera sits at x = 0 (middle lane of the northbound carriageway), y = 1.3 m,
// looking exactly level down -Z. The world scrolls past it, so floating point stays tight over 70 km
// and the pinhole model {horizonRow, focalPx, cameraHeightM} handed to the estimator is exact.
import * as THREE from 'three';
import { FogBanks, betaToVis } from './fogbanks';
import { patchFogChunks, fogUniforms, fogifyTree, FOG_N, FOG_Z0, FOG_STEP } from './fogshader';
import * as tex from './textures';
import { CAPTURE } from '../clock';

export const CAM_HEIGHT_M = 1.3;
export const VFOV_DEG = 50;
export const CAPTURE_W = 320;
export const CAPTURE_H = 180;
export const FOG_COLOR = new THREE.Color('#8f979e'); // grey dawn airlight
const FAR = 2600;
export const EXPOSURE = 2.4;

export interface CameraModelLike { horizonRow: number; focalPx: number; cameraHeightM: number }

export type VehicleKind = 'truck' | 'car' | 'bus';
export interface VehicleSpec {
  id: string; kind: VehicleKind; alongM: number; laneX: number; speedKmh: number;
  tailLight?: number;     // 1 = normal, 0.15 = dim, 0 = missing
  oneLightOut?: boolean;
  oncoming?: boolean;
  seed?: number;
  tag?: string;           // e.g. 'weak-truck' for the demo director
}

interface Vehicle extends VehicleSpec {
  group: THREE.Group;
  glows: THREE.Sprite[];
  streaks: THREE.Mesh[];
  length: number;
  targetX: number;
}

export interface Landmark { kind: 'gantry' | 'dhaba' | 'milestone'; alongM: number; obj: THREE.Object3D }

export class Simulator {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly capCam: THREE.PerspectiveCamera;
  readonly rt: THREE.WebGLRenderTarget;
  banks: FogBanks;
  playerAlongM: number;
  speedKmh = 70;
  routeLengthM: number;
  vehicles: Vehicle[] = [];
  private landmarks: Landmark[] = [];
  private periodic: { obj: THREE.Object3D; period: number }[] = [];
  private scrollTex: { t: THREE.Texture; metresPerRepeat: number }[] = [];
  private sky!: THREE.Mesh;
  private headBeam!: THREE.Mesh;
  private glowTex = tex.glowTexture();
  private streakTex = tex.streakTexture();
  private cum = new Float32Array(FOG_N);
  private capBuf = new Uint8Array(CAPTURE_W * CAPTURE_H * 4);
  private capPending = false;
  timeScale = 1;
  autoDrive = true;
  cruiseKmh = 70;
  adviceKmh: number | null = null;
  manualKmh: number | null = null;

  constructor(canvas: HTMLCanvasElement, banks: FogBanks, startAlongM: number, routeLengthM: number) {
    patchFogChunks();
    this.banks = banks;
    this.playerAlongM = startAlongM;
    this.routeLengthM = routeLengthM;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance', preserveDrawingBuffer: CAPTURE });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.75));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.scene.background = FOG_COLOR.clone();
    this.scene.fog = new THREE.FogExp2(FOG_COLOR.clone(), 0.0001); // only to enable USE_FOG + fogColor; density unused

    this.camera = new THREE.PerspectiveCamera(VFOV_DEG, 16 / 9, 0.1, FAR);
    this.camera.position.set(0, CAM_HEIGHT_M, 0);
    this.camera.layers.enable(1);
    this.capCam = new THREE.PerspectiveCamera(VFOV_DEG, CAPTURE_W / CAPTURE_H, 0.1, FAR);
    this.capCam.position.copy(this.camera.position);
    this.capCam.layers.set(0); // display-only effects (headlight beam haze) live on layer 1
    // Linear render target: fog mixing here is exactly I = J t + A (1 - t)
    this.rt = new THREE.WebGLRenderTarget(CAPTURE_W, CAPTURE_H, { depthBuffer: true, type: THREE.UnsignedByteType });

    this.buildWorld();
    fogifyTree(this.scene);
  }

  /** Exact pinhole model of the capture camera, in capture-pixel units (row index coordinates). */
  cameraModel(): CameraModelLike {
    const focalPx = (CAPTURE_H / 2) / Math.tan(THREE.MathUtils.degToRad(VFOV_DEG / 2));
    return { horizonRow: CAPTURE_H / 2 - 0.5, focalPx, cameraHeightM: CAM_HEIGHT_M };
  }

  truthVisM(): number { return Math.min(2000, betaToVis(this.banks.betaAt(this.playerAlongM))); }

  resize(w: number, h: number) {
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    // keep the same vertical FOV as the capture camera
    this.camera.updateProjectionMatrix();
  }

  // ------------------------------------------------------------------ world
  private lambert(color: THREE.ColorRepresentation, extra: THREE.MeshLambertMaterialParameters = {}) {
    return new THREE.MeshLambertMaterial({ color, ...extra });
  }

  private addPeriodic(obj: THREE.Object3D, period: number) { this.scene.add(obj); this.periodic.push({ obj, period }); }

  private instanced(geo: THREE.BufferGeometry, mat: THREE.Material, mats: THREE.Matrix4[]): THREE.InstancedMesh {
    const m = new THREE.InstancedMesh(geo, mat, mats.length);
    mats.forEach((mx, i) => m.setMatrixAt(i, mx));
    m.instanceMatrix.needsUpdate = true;
    m.frustumCulled = false;
    return m;
  }

  private buildWorld() {
    const s = this.scene;
    // lights: dim pre-dawn sky, a faint warm east, our own low beams
    s.add(new THREE.HemisphereLight(0x9aa6b8, 0x141618, 1.15));
    const east = new THREE.DirectionalLight(0xffc89a, 0.35); east.position.set(200, 40, -300); s.add(east);
    const beam = new THREE.SpotLight(0xfff1d6, 60, 140, 0.42, 0.75, 1.2);
    beam.position.set(0, 0.75, -1.5); beam.target.position.set(-0.5, 0, -45);
    s.add(beam, beam.target);

    // sky dome (vertex-coloured, unfogged, matches airlight at the horizon)
    const skyGeo = new THREE.SphereGeometry(FAR * 0.95, 48, 24);
    skyGeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(skyGeo.attributes.position.count * 3), 3));
    this.sky = new THREE.Mesh(skyGeo, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, fog: false, depthWrite: false }));
    this.sky.renderOrder = -10; s.add(this.sky);

    // ground
    const earthT = tex.earthTexture(); earthT.repeat.set(160, 160);
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(4000, 4000), this.lambert(0xffffff, { map: earthT }));
    ground.rotation.x = -Math.PI / 2; ground.position.set(0, -0.05, -1800); s.add(ground);
    this.scrollTex.push({ t: earthT, metresPerRepeat: 4000 / 160 });

    // carriageways
    const asT = tex.asphaltTexture(); asT.repeat.set(1, 2600 / 14);
    const asT2 = asT.clone(); asT2.needsUpdate = true;
    const roadMat = this.lambert(0xffffff, { map: asT });
    const road = new THREE.Mesh(new THREE.PlaneGeometry(13.2, 2700), roadMat);
    road.rotation.x = -Math.PI / 2; road.position.set(-0.9, 0, -1250); s.add(road);
    const road2 = new THREE.Mesh(new THREE.PlaneGeometry(12.6, 2700), this.lambert(0xffffff, { map: asT2 }));
    road2.rotation.x = -Math.PI / 2; road2.position.set(14.3, 0, -1250); s.add(road2);
    this.scrollTex.push({ t: asT, metresPerRepeat: 14 }, { t: asT2, metresPerRepeat: 14 });

    // median: raised kerb + oleander shrubs
    const median = new THREE.Mesh(new THREE.BoxGeometry(3.3, 0.22, 2700), this.lambert(0x3a3c36));
    median.position.set(7.0, 0.11, -1250); s.add(median);
    const kerbMat = this.lambert(0xd8d8d0);
    for (const kx of [5.38, 8.62]) {
      const kerb = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.26, 2700), kerbMat);
      kerb.position.set(kx, 0.13, -1250); s.add(kerb);
    }
    // continuous lines
    const white = new THREE.MeshLambertMaterial({ color: 0xe8e8e0, emissive: 0x2a2a28 });
    const yellow = new THREE.MeshLambertMaterial({ color: 0xe3b23c, emissive: 0x2a2008 });
    const line = (x: number, m: THREE.Material, w = 0.15) => {
      const l = new THREE.Mesh(new THREE.PlaneGeometry(w, 2700), m); l.rotation.x = -Math.PI / 2; l.position.set(x, 0.012, -1250); s.add(l);
    };
    line(-5.2, white); line(5.15, yellow); line(9.0, yellow); line(19.6, white);

    // lane dashes (3 m dash, 9 m gap), period 12 m
    const dashGeo = new THREE.PlaneGeometry(0.15, 3); dashGeo.rotateX(-Math.PI / 2);
    const dm: THREE.Matrix4[] = [];
    for (const x of [-1.75, 1.75, 12.5, 16.1]) for (let k = -12; k < 2700 / 12; k++) dm.push(new THREE.Matrix4().makeTranslation(x, 0.013, -k * 12));
    const dashes = this.instanced(dashGeo, white, dm);
    // cat's eyes on the lane lines (raised pavement markers) — tiny amber retroreflectors
    const catGeo = new THREE.BoxGeometry(0.12, 0.03, 0.08);
    const cm: THREE.Matrix4[] = [];
    for (const x of [-1.75, 1.75, 5.0]) for (let k = -6; k < 900 / 12; k++) cm.push(new THREE.Matrix4().makeTranslation(x, 0.02, -k * 12 - 6));
    const cats = this.instanced(catGeo, new THREE.MeshBasicMaterial({ color: new THREE.Color(1.6, 1.1, 0.35) }), cm);
    const dashGroup = new THREE.Group(); dashGroup.add(dashes, cats); this.addPeriodic(dashGroup, 12);

    // W-beam crash barrier on the median edge: rail + posts every 4 m
    const railMat = this.lambert(0x9aa0a6);
    const rail = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.32, 2700), railMat); rail.position.set(5.6, 0.62, -1250); s.add(rail);
    const rail2 = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.32, 2700), railMat); rail2.position.set(8.4, 0.62, -1250); s.add(rail2);
    const postGeo = new THREE.BoxGeometry(0.12, 0.75, 0.12);
    const pm: THREE.Matrix4[] = [];
    for (const x of [5.66, 8.34]) for (let k = -4; k < 2700 / 4; k++) pm.push(new THREE.Matrix4().makeTranslation(x, 0.37, -k * 4));
    const bposts = this.instanced(postGeo, this.lambert(0x6b7076), pm);
    // barrier reflectors every 8 m (red on our side facing us is amber in India: use amber)
    const refGeo = new THREE.BoxGeometry(0.02, 0.09, 0.09);
    const rm: THREE.Matrix4[] = [];
    for (let k = -2; k < 2700 / 8; k++) rm.push(new THREE.Matrix4().makeTranslation(5.56, 0.66, -k * 8));
    const brefl = this.instanced(refGeo, new THREE.MeshBasicMaterial({ color: new THREE.Color(1.8, 1.0, 0.2) }), rm);
    const bGroup = new THREE.Group(); bGroup.add(bposts, brefl); this.addPeriodic(bGroup, 8);

    // shrubs in the median, period 6 m
    const shrubGeo = new THREE.IcosahedronGeometry(0.7, 1);
    const sm: THREE.Matrix4[] = [];
    const r = mulberry(3);
    for (let k = -2; k < 2700 / 6; k++) {
      const sc = 0.7 + r() * 0.5;
      sm.push(new THREE.Matrix4().compose(new THREE.Vector3(7 + (r() - 0.5) * 0.8, 0.75, -k * 6 + r() * 2), new THREE.Quaternion(), new THREE.Vector3(sc * 1.1, sc, sc)));
    }
    this.addPeriodic(this.instanced(shrubGeo, this.lambert(0x26402a), sm), 6);

    // roadside delineator posts with retroreflective bands, every 25 m
    const delGeo = new THREE.BoxGeometry(0.16, 1.0, 0.16);
    const delBandGeo = new THREE.BoxGeometry(0.17, 0.16, 0.17);
    const dlm: THREE.Matrix4[] = [], dbm: THREE.Matrix4[] = [];
    for (let k = -2; k < 2700 / 25; k++) {
      dlm.push(new THREE.Matrix4().makeTranslation(-7.9, 0.5, -k * 25));
      dbm.push(new THREE.Matrix4().makeTranslation(-7.9, 0.82, -k * 25));
    }
    const delGroup = new THREE.Group();
    delGroup.add(this.instanced(delGeo, this.lambert(0xf2f2ee), dlm));
    delGroup.add(this.instanced(delBandGeo, new THREE.MeshBasicMaterial({ color: new THREE.Color(2.2, 2.0, 1.6) }), dbm));
    this.addPeriodic(delGroup, 25);

    // eucalyptus / sheesham rows and field trees in 1 km tiles
    const trunkGeo = new THREE.CylinderGeometry(0.16, 0.26, 1, 6); trunkGeo.translate(0, 0.5, 0);
    const canopyGeo = new THREE.IcosahedronGeometry(1, 1);
    const tm: THREE.Matrix4[] = [], cnm: THREE.Matrix4[] = [];
    const rt = mulberry(17);
    for (let tile = -1; tile < 3; tile++) {
      for (let i = 0; i < 150; i++) {
        const side = rt() < 0.62 ? -1 : 1;
        const x = side < 0 ? -10.5 - Math.pow(rt(), 1.6) * 45 : 23 + Math.pow(rt(), 1.6) * 45;
        const z = -(tile * 1000 + rt() * 1000);
        const h = 7 + rt() * 9;
        tm.push(new THREE.Matrix4().compose(new THREE.Vector3(x, 0, z), new THREE.Quaternion(), new THREE.Vector3(1 + h / 30, h * 0.75, 1 + h / 30)));
        const cw = 2.2 + rt() * 2.8;
        cnm.push(new THREE.Matrix4().compose(new THREE.Vector3(x, h * 0.78, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(0, rt() * 6, 0)), new THREE.Vector3(cw, h * 0.32, cw)));
      }
    }
    const treeGroup = new THREE.Group();
    treeGroup.add(this.instanced(trunkGeo, this.lambert(0x3b332b), tm));
    treeGroup.add(this.instanced(canopyGeo, this.lambert(0x253626, { flatShading: true }), cnm));
    this.addPeriodic(treeGroup, 1000);

    // power line poles along the service road (very NH-44)
    const poleGeo = new THREE.CylinderGeometry(0.1, 0.14, 9, 5); poleGeo.translate(0, 4.5, 0);
    const plm: THREE.Matrix4[] = [];
    for (let k = -1; k < 2700 / 60; k++) plm.push(new THREE.Matrix4().makeTranslation(-14, 0, -k * 60));
    this.addPeriodic(this.instanced(poleGeo, this.lambert(0x6f6a62), plm), 60);
    const wire = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.03, 2700), this.lambert(0x222222)); wire.position.set(-14, 8.4, -1250); s.add(wire);

    // our own low-beam haze, display only (layer 1) so it never biases the estimator
    const beamGeo = new THREE.ConeGeometry(7, 40, 24, 1, true); beamGeo.rotateX(-Math.PI / 2); beamGeo.translate(0, 0, -20);
    this.headBeam = new THREE.Mesh(beamGeo, new THREE.MeshBasicMaterial({ color: 0xfff0d0, transparent: true, opacity: 0.035, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false }));
    this.headBeam.position.set(0, 0.4, -1); this.headBeam.layers.set(1); s.add(this.headBeam);

    this.updateSky();
  }

  // ------------------------------------------------------------------ landmarks
  addGantry(alongM: number, kmToPanipat: number) {
    const g = new THREE.Group();
    const steel = this.lambert(0x8c939a);
    for (const x of [-7.2, 5.2]) { const p = new THREE.Mesh(new THREE.BoxGeometry(0.35, 7.2, 0.35), steel); p.position.set(x, 3.6, 0); g.add(p); }
    const truss = new THREE.Mesh(new THREE.BoxGeometry(13, 0.4, 0.4), steel); truss.position.set(-1, 6.9, 0); g.add(truss);
    const truss2 = truss.clone(); truss2.position.y = 5.6; g.add(truss2);
    const signT = tex.gantryTexture([
      { en: 'Panipat', hi: 'पानीपत', km: Math.round(kmToPanipat) },
      { en: 'Karnal', hi: 'करनाल', km: Math.round(kmToPanipat + 34) },
    ]);
    const sign = new THREE.Mesh(new THREE.PlaneGeometry(8, 3), new THREE.MeshLambertMaterial({ map: signT, emissive: 0xffffff, emissiveMap: signT, emissiveIntensity: 0.25 }));
    sign.position.set(-1.2, 6.25, 0.25); g.add(sign);
    fogifyTree(g); this.scene.add(g);
    this.landmarks.push({ kind: 'gantry', alongM, obj: g });
  }

  addDhaba(alongM: number, name = 'SHER-E-PUNJAB DHABA', hi = 'शेर-ए-पंजाब ढाबा') {
    const g = new THREE.Group();
    const x0 = -26;
    const wall = new THREE.Mesh(new THREE.BoxGeometry(14, 4, 9), this.lambert(0xb8a58a)); wall.position.set(x0, 2, -4.5); g.add(wall);
    const roof = new THREE.Mesh(new THREE.BoxGeometry(17, 0.3, 13), this.lambert(0x5b4636)); roof.position.set(x0 + 1, 4.1, -3.2); g.add(roof);
    // warm open front
    const front = new THREE.Mesh(new THREE.PlaneGeometry(10, 2.6), new THREE.MeshBasicMaterial({ color: new THREE.Color(2.4, 1.35, 0.55) }));
    front.position.set(x0 + 7.02, 1.5, -4.5); front.rotation.y = Math.PI / 2; g.add(front);
    const signT = tex.dhabaSignTexture(name, hi);
    const sign = new THREE.Mesh(new THREE.PlaneGeometry(9, 2.8), new THREE.MeshBasicMaterial({ map: signT, color: new THREE.Color(1.5, 1.4, 1.3) }));
    sign.position.set(x0 + 7.4, 5.8, -4.5); sign.rotation.y = Math.PI / 2; g.add(sign);
    const sPole = new THREE.Mesh(new THREE.BoxGeometry(0.2, 4.4, 0.2), this.lambert(0x333333)); sPole.position.set(x0 + 7.4, 2.2, -4.5); g.add(sPole);
    // string of fairy lights + charpai benches
    const bulbGeo = new THREE.SphereGeometry(0.09, 6, 4);
    const cols = [new THREE.Color(3, 1.6, 0.4), new THREE.Color(3, 0.6, 0.4), new THREE.Color(0.8, 2.6, 0.9), new THREE.Color(2.8, 2.6, 1.2)];
    for (let i = 0; i < 34; i++) {
      const z = 2 - i * 0.5;
      const b = new THREE.Mesh(bulbGeo, new THREE.MeshBasicMaterial({ color: cols[i % 4] }));
      b.position.set(x0 + 8.4, 4.0 - 0.35 * Math.sin((i % 9) / 8 * Math.PI), z); g.add(b);
    }
    for (let i = 0; i < 4; i++) {
      const c = new THREE.Mesh(new THREE.BoxGeometry(1, 0.45, 2), this.lambert(0x7a5a3a)); c.position.set(x0 + 10, 0.25, -1 - i * 2.6); g.add(c);
    }
    // warm glow sprites (scattered light makes them bloom in fog)
    for (let i = 0; i < 3; i++) {
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.glowTex, color: new THREE.Color(1.0, 0.62, 0.3), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, opacity: 0.55 }));
      sp.material.defines = { FOG_ADDITIVE: '' };
      sp.scale.set(8, 6, 1); sp.position.set(x0 + 8, 2, -1 - i * 3.5); g.add(sp);
    }
    // parked trucks on the apron
    for (let i = 0; i < 2; i++) {
      const t = this.buildVehicle({ id: `dhaba-${alongM}-${i}`, kind: 'truck', alongM: 0, laneX: 0, speedKmh: 0, tailLight: 0, seed: 40 + i + Math.floor(alongM) });
      t.group.position.set(x0 + 16 + i * 4, 0, 4 - i * 3); t.group.rotation.y = 0.15; g.add(t.group);
    }
    const light = new THREE.PointLight(0xffb066, 40, 40, 1.4); light.position.set(x0 + 9, 3.2, -4); g.add(light);
    fogifyTree(g); this.scene.add(g);
    this.landmarks.push({ kind: 'dhaba', alongM, obj: g });
  }

  private milestones: { obj: THREE.Mesh; km: number }[] = [];
  private buildMilestones() {
    for (let i = 0; i < 4; i++) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.75, 0.22), [
        this.lambert(0xe8e6df), this.lambert(0xe8e6df), this.lambert(0xf2c230), this.lambert(0xe8e6df),
        new THREE.MeshLambertMaterial({ color: 0xffffff }), this.lambert(0xe8e6df),
      ]);
      m.position.set(-8.6, 0.37, 0); m.rotation.y = 0.5;
      fogifyTree(m); this.scene.add(m);
      this.milestones.push({ obj: m, km: -9999 });
    }
  }
  private updateMilestones() {
    if (!this.milestones.length) this.buildMilestones();
    const baseKm = Math.floor(this.playerAlongM / 1000);
    this.milestones.forEach((ms, i) => {
      const km = baseKm + i;
      if (ms.km !== km) {
        ms.km = km;
        const kmLeft = Math.max(0, Math.round((this.routeLengthM - km * 1000) / 1000));
        const mats = ms.obj.material as THREE.MeshLambertMaterial[];
        mats[4].map?.dispose();
        mats[4].map = tex.milestoneTexture('Panipat', kmLeft); mats[4].needsUpdate = true;
      }
      ms.obj.position.z = -(km * 1000 + 3 - this.playerAlongM);
      ms.obj.visible = ms.obj.position.z < 30;
    });
  }

  // ------------------------------------------------------------------ vehicles
  private buildVehicle(spec: VehicleSpec): Vehicle {
    const g = new THREE.Group();
    const seed = spec.seed ?? Math.floor(Math.random() * 1000);
    const r = mulberry(seed);
    const glows: THREE.Sprite[] = [];
    const streaks: THREE.Mesh[] = [];
    let length = 4.3;
    const tail = spec.tailLight ?? 1;
    const tailCol = (k: number) => new THREE.Color(1, 0.0045, 0.003).multiplyScalar(Math.max(0.03, 160 * k)); // HDR: lamps are ~500x the airlight
    const addTail = (x: number, y: number, w: number, h: number, k: number) => {
      const lamp = new THREE.Mesh(new THREE.BoxGeometry(w, h, 0.05), new THREE.MeshBasicMaterial({ color: k > 0 ? tailCol(k) : new THREE.Color(0.08, 0.01, 0.01) }));
      lamp.position.set(x, y, 0.03); g.add(lamp);
      if (k > 0) {
        const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.glowTex, color: new THREE.Color(1, 0.05, 0.03).multiplyScalar(7 * k), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true }));
        sp.material.defines = { FOG_ADDITIVE: '' };
        sp.position.set(x, y, 0.15); sp.scale.setScalar(1.0); sp.userData.base = 1.0; g.add(sp); glows.push(sp);
        // display-only bloom (layer 1): what the eye perceives as the red halo in fog; the estimator never sees it
        const bloom = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.glowTex, color: new THREE.Color(1, 0.08, 0.05).multiplyScalar(2.2 * k), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true }));
        bloom.material.defines = { FOG_ADDITIVE: '' };
        bloom.position.set(x, y, 0.2); bloom.userData.base = 2.6; bloom.scale.setScalar(2.6); bloom.layers.set(1); g.add(bloom); glows.push(bloom);
        const st = new THREE.Mesh(new THREE.PlaneGeometry(0.35, 3.2), new THREE.MeshBasicMaterial({ map: this.streakTex, color: new THREE.Color(1, 0.06, 0.04).multiplyScalar(2.5 * k), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }));
        st.material.defines = { FOG_ADDITIVE: '' };
        st.rotation.x = -Math.PI / 2; st.position.set(x, 0.02, 1.7); g.add(st); streaks.push(st);
      }
    };
    if (spec.kind === 'truck') {
      length = 9.5;
      const bodyCol = [0xc2410c, 0x1d4ed8, 0x15803d, 0xb45309][seed % 4];
      const box = new THREE.Mesh(new THREE.BoxGeometry(2.5, 2.5, 6.8), [
        this.lambert(bodyCol), this.lambert(bodyCol), this.lambert(0x7a5a3a), this.lambert(0x222222),
        new THREE.MeshLambertMaterial({ map: tex.truckRearTexture(seed) }), this.lambert(bodyCol),
      ]);
      box.position.set(0, 2.15, -3.4); g.add(box);
      // tarpaulin hump
      const tarp = new THREE.Mesh(new THREE.CylinderGeometry(1.25, 1.25, 6.6, 12, 1, false, 0, Math.PI), this.lambert(0x2f4f3a));
      tarp.rotation.z = Math.PI / 2; tarp.rotation.y = Math.PI / 2; tarp.scale.set(1, 1, 0.4); tarp.position.set(0, 3.4, -3.4); g.add(tarp);
      const cab = new THREE.Mesh(new THREE.BoxGeometry(2.4, 2.4, 2.1), this.lambert(0xe8e0c8)); cab.position.set(0, 1.9, -8.0); g.add(cab);
      const chassis = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.35, 9.2), this.lambert(0x1a1a1a)); chassis.position.set(0, 0.75, -4.6); g.add(chassis);
      const bar = new THREE.Mesh(new THREE.BoxGeometry(2.3, 0.14, 0.1), this.lambert(0x2a2a2a)); bar.position.set(0, 0.5, 0.05); g.add(bar);
      const wheelGeo = new THREE.CylinderGeometry(0.52, 0.52, 0.34, 14); wheelGeo.rotateZ(Math.PI / 2);
      const wm = this.lambert(0x111111);
      for (const z of [-1.2, -2.4, -7.6]) for (const x of [-1.05, 1.05]) { const w = new THREE.Mesh(wheelGeo, wm); w.position.set(x, 0.52, z); g.add(w); }
      // red/white retroreflective tape (dim when no light hits it)
      for (let i = 0; i < 6; i++) {
        const tape = new THREE.Mesh(new THREE.PlaneGeometry(0.32, 0.06), new THREE.MeshLambertMaterial({ color: i % 2 ? 0xd0d0d0 : 0xaa1111 }));
        tape.position.set(-0.95 + i * 0.38, 0.62, 0.04); g.add(tape);
      }
      addTail(-1.0, 0.95, 0.28, 0.2, tail);
      addTail(1.0, 0.95, 0.28, 0.2, spec.oneLightOut ? 0 : tail);
    } else if (spec.kind === 'bus') {
      length = 11;
      const bus = new THREE.Mesh(new THREE.BoxGeometry(2.55, 3.0, 11), this.lambert([0x1e40af, 0xd97706, 0xb91c1c][seed % 3])); bus.position.set(0, 1.85, -5.5); g.add(bus);
      const win = new THREE.Mesh(new THREE.PlaneGeometry(2.2, 0.9), new THREE.MeshBasicMaterial({ color: new THREE.Color(0.25, 0.22, 0.15) })); win.position.set(0, 2.5, 0.01); g.add(win);
      addTail(-1.05, 0.9, 0.22, 0.32, tail); addTail(1.05, 0.9, 0.22, 0.32, spec.oneLightOut ? 0 : tail);
    } else {
      length = 4.3;
      const colors = [0xe5e7eb, 0x9ca3af, 0x7f1d1d, 0x1f2937, 0xf8fafc, 0x334155];
      const col = colors[Math.floor(r() * colors.length)];
      const body = new THREE.Mesh(new THREE.BoxGeometry(1.75, 0.7, 4.3), this.lambert(col)); body.position.set(0, 0.62, -2.15); g.add(body);
      const cabin = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.55, 2.2), this.lambert(0x1c2228)); cabin.position.set(0, 1.24, -2.3); g.add(cabin);
      const wheelGeo = new THREE.CylinderGeometry(0.32, 0.32, 0.22, 12); wheelGeo.rotateZ(Math.PI / 2);
      for (const z of [-0.8, -3.5]) for (const x of [-0.82, 0.82]) { const w = new THREE.Mesh(wheelGeo, this.lambert(0x0d0d0d)); w.position.set(x, 0.32, z); g.add(w); }
      addTail(-0.75, 0.82, 0.3, 0.12, tail); addTail(0.75, 0.82, 0.3, 0.12, spec.oneLightOut ? 0 : tail);
    }
    if (spec.oncoming) {
      // headlights face us; tail lights face away
      g.children.filter((c) => (c as THREE.Sprite).isSprite || c.userData.base).forEach((c) => (c.visible = false));
      g.rotation.y = Math.PI;
      for (const x of [-0.7, 0.7]) {
        const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.glowTex, color: new THREE.Color(9, 8.5, 7), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true }));
        sp.material.defines = { FOG_ADDITIVE: '' };
        sp.position.set(x, 0.75, -length - 0.2); sp.scale.setScalar(1.6); sp.userData.base = 1.6; g.add(sp); glows.push(sp);
      }
      streaks.length = 0;
    }
    fogifyTree(g);
    return { ...spec, seed, group: g, glows, streaks, length, targetX: spec.laneX };
  }

  addVehicle(spec: VehicleSpec): void {
    const v = this.buildVehicle(spec);
    this.scene.add(v.group);
    this.vehicles.push(v);
  }

  clearVehicles() { for (const v of this.vehicles) this.scene.remove(v.group); this.vehicles = []; }

  findVehicle(tag: string) { return this.vehicles.find((v) => v.tag === tag); }

  setLane(tag: string, x: number) { const v = this.findVehicle(tag); if (v) v.targetX = x; }

  /** Gap (m) to the vehicle ahead in our lane, plus its speed. */
  leadVehicle(): { gapM: number; speedKmh: number; v: Vehicle } | null {
    let best: { gapM: number; speedKmh: number; v: Vehicle } | null = null;
    for (const v of this.vehicles) {
      if (v.oncoming || Math.abs(v.laneX) > 2.3) continue; // any overlap with our 1.8 m wide car
      const gap = v.alongM - this.playerAlongM - 2.2; // our bonnet is ~2 m ahead of the eye
      if (gap > -2 && gap < 220 && (!best || gap < best.gapM)) best = { gapM: gap, speedKmh: v.speedKmh, v };
    }
    return best;
  }

  // ------------------------------------------------------------------ per-frame
  private updateSky() {
    const pos = this.sky.geometry.attributes.position as THREE.BufferAttribute;
    const col = this.sky.geometry.attributes.color as THREE.BufferAttribute;
    const beta = this.banks.betaAt(this.playerAlongM);
    const dense = Math.min(1, beta / 0.03); // inside a bank the whole sky is airlight
    const zen = new THREE.Color('#5a6575'); const warm = new THREE.Color('#b9a596');
    const c = new THREE.Color();
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const len = Math.hypot(x, y, z);
      const el = Math.max(0, y / len);
      c.copy(FOG_COLOR).lerp(zen, Math.pow(el, 0.55) * (1 - dense) * 0.85);
      // faint dawn warmth toward the east (+x) low on the horizon
      const eastness = Math.max(0, x / len);
      c.lerp(warm, eastness * Math.exp(-el * 9) * 0.45 * (1 - dense));
      col.setXYZ(i, c.r, c.g, c.b);
    }
    col.needsUpdate = true;
  }

  private skyTimer = 0;
  private skyBanks: FogBanks | null = null;

  /** Advance the simulation by dt seconds (wall clock); returns sim dt actually applied. */
  step(dtWall: number): number {
    const dt = Math.min(0.1, dtWall) * this.timeScale;
    this.banks.step(dt);

    // player longitudinal control: follow the co-pilot advice like an attentive driver
    let target = this.manualKmh ?? this.cruiseKmh;
    if (this.autoDrive && this.adviceKmh != null) target = Math.min(target, this.adviceKmh);
    const lead = this.leadVehicle();
    if (lead) {
      const desiredGap = Math.max(14, (this.speedKmh / 3.6) * 2.2);
      const follow = lead.speedKmh + (lead.gapM - desiredGap) * 0.6;
      target = Math.min(target, Math.max(0, follow));
    }
    const dv = target - this.speedKmh;
    const accel = dv > 0 ? 5 : 9; // km/h per second
    this.speedKmh += Math.sign(dv) * Math.min(Math.abs(dv), accel * dt);
    this.playerAlongM += (this.speedKmh / 3.6) * dt;

    // traffic
    for (const v of this.vehicles) {
      if (!v.oncoming) {
        const vis = this.banks.visAt(v.alongM);
        // traffic ahead also slows in fog (but trucks keep plodding)
        const fogCap = vis < 300 ? 12 + vis * 0.12 : 999;
        const target = Math.min(v.speedKmh, fogCap + (v.kind === 'truck' ? 6 : 0));
        v.alongM += (target / 3.6) * dt;
        v.laneX += Math.sign(v.targetX - v.laneX) * Math.min(Math.abs(v.targetX - v.laneX), dt * 1.1); // ~1.1 m/s lateral
      } else {
        v.alongM -= (v.speedKmh / 3.6) * dt;
      }
      // recycle traffic that fell far behind / ahead (keeps density without bookkeeping)
      const rel = v.alongM - this.playerAlongM;
      if (!v.tag && (rel < -120 || rel > 2600)) {
        // reappear just beyond what you can currently see, so traffic keeps emerging from the fog
        const sight = Math.min(1500, Math.max(160, this.truthVisM() * 1.6));
        v.alongM = this.playerAlongM + (rel < 0 ? sight + Math.random() * 400 : -100);
        if (v.oncoming) v.alongM = this.playerAlongM + Math.max(400, sight * 1.2) + Math.random() * 600;
      }
    }
    return dt;
  }

  private placeObjects() {
    const a = this.playerAlongM;
    for (const p of this.periodic) p.obj.position.z = ((a % p.period) + p.period) % p.period;
    for (const s of this.scrollTex) s.t.offset.y = (a / s.metresPerRepeat) % 1;
    for (const l of this.landmarks) {
      const z = -(l.alongM - a);
      l.obj.position.z = z;
      l.obj.visible = z < 80 && z > -FAR;
    }
    this.updateMilestones();
    const betaHere = this.banks.betaAt(a);
    for (const v of this.vehicles) {
      const z = -(v.alongM - a);
      v.group.position.set(v.laneX, 0, z);
      v.group.visible = z < 30 && z > -FAR;
      // forward-scatter halo grows with optical depth to the light
      const od = betaHere * Math.abs(z) * 0.5 + this.banks.betaAt(v.alongM) * Math.abs(z) * 0.5;
      for (const gsp of v.glows) gsp.scale.setScalar(gsp.userData.base * (1 + Math.min(3.5, od * 0.9)));
    }
  }

  private updateFogUniforms() {
    this.banks.cumulative(this.playerAlongM, FOG_Z0, FOG_STEP, FOG_N, this.cum);
    (fogUniforms.uFogCum.value as unknown as Float32Array).set(this.cum);
    fogUniforms.uFogBetaHere.value = this.banks.betaAt(this.playerAlongM);
  }

  render(dtWall: number) {
    this.placeObjects();
    this.updateFogUniforms();
    this.skyTimer += dtWall;
    if (this.skyTimer > 0.5 || this.skyBanks !== this.banks) { this.skyTimer = 0; this.skyBanks = this.banks; this.updateSky(); }
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.scene, this.camera);
  }

  /** Render the capture camera to the linear render target and read it back (async PBO when available). */
  async capture(): Promise<{ width: number; height: number; data: Uint8ClampedArray } | null> {
    if (this.capPending) return null;
    this.capPending = true;
    try {
      this.placeObjects();
      this.updateFogUniforms();
      this.renderer.setRenderTarget(this.rt);
      this.renderer.render(this.scene, this.capCam);
      this.renderer.setRenderTarget(null);
      const buf = this.capBuf;
      const r = this.renderer as unknown as { readRenderTargetPixelsAsync?: (...a: unknown[]) => Promise<unknown> };
      if (r.readRenderTargetPixelsAsync) await r.readRenderTargetPixelsAsync(this.rt, 0, 0, CAPTURE_W, CAPTURE_H, buf);
      else this.renderer.readRenderTargetPixels(this.rt, 0, 0, CAPTURE_W, CAPTURE_H, buf);
      // GL rows are bottom-up: flip so row 0 is the top of the image
      const out = new Uint8ClampedArray(buf.length);
      const row = CAPTURE_W * 4;
      // fixed camera exposure (linear gain) so the airlight sits mid-range; linear scaling keeps I = J·t + A·(1−t) exact
      for (let y = 0; y < CAPTURE_H; y++) {
        const src = (CAPTURE_H - 1 - y) * row, dst = y * row;
        for (let i = 0; i < row; i += 4) {
          out[dst + i] = buf[src + i] * EXPOSURE; out[dst + i + 1] = buf[src + i + 1] * EXPOSURE; out[dst + i + 2] = buf[src + i + 2] * EXPOSURE; out[dst + i + 3] = 255;
        }
      }
      return { width: CAPTURE_W, height: CAPTURE_H, data: out };
    } finally { this.capPending = false; }
  }

  /** Project a world point at (x, y, along) to normalised display coords (0..1), or null if behind. */
  projectToScreen(x: number, y: number, alongM: number): { u: number; v: number } | null {
    const p = new THREE.Vector3(x, y, -(alongM - this.playerAlongM));
    p.project(this.camera);
    if (p.z > 1 || p.z < -1) return null;
    return { u: (p.x + 1) / 2, v: (1 - p.y) / 2 };
  }
}

export function mulberry(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
