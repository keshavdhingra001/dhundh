import './style.css';
import { NH44_DELHI_PANIPAT, NH44_LANDMARKS } from '../../shared/src/route';
import { routeLengthM, pointAlongRoute, projectOnRoute, geohashBounds } from '../../shared/src/geo';
import { cellsAhead, cellIdFor } from '../../shared/src/fogfield';
import { advise } from '../../shared/src/speed';
import { smoothVisibility } from '../../shared/src/visibility';
import type { Advisory, CameraModel, FogCell, FogReport, LightDetection, VisibilityEstimate } from '../../shared/src/types';
import { Simulator, CAPTURE_W, CAPTURE_H } from './sim/scene';
import { FogBanks, type FogBank } from './sim/fogbanks';
import { Api } from './api';
import { Voice, type Lang } from './voice';
import { Hud, drawOverlay, drawEye } from './hud';
import { StripMap, type MapCell } from './map/stripmap';
import { GeoMap } from './map/geomap';
import { makePeers, stepPeers, duePeerReports, type Peer } from './peers';
import { DemoDirector, burnOffStrength, type DemoAction, type DemoState } from './demo';
import { VisionClient } from './vision';
import { PhoneSource } from './phone';
import { egoLane, LightTracker, CALLOUT_MAX_VIS_M } from './lanes';
import { clock, CAPTURE, seedMathRandom } from './clock';

const params = new URLSearchParams(location.search);

const ROUTE = NH44_DELHI_PANIPAT;
const ROUTE_LEN = routeLengthM(ROUTE);
if (CAPTURE) seedMathRandom(20261220);
const SESSION = CAPTURE ? 'rec01' : Math.random().toString(36).slice(2, 7);
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function rng(seed: number) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

/** Find a stretch of the route inside one geohash-6 cell near `nearM`, so a fog bank sits in one cell. */
function pickCellStretch(nearM: number): { startM: number; endM: number; cellId: string } {
  let best = { startM: nearM, endM: nearM + 600, cellId: cellIdFor(pointAlongRoute(ROUTE, nearM).pos) };
  let curId = '', curStart = 0, bestScore = -Infinity;
  for (let a = nearM - 4000; a <= nearM + 4000; a += 10) {
    const id = cellIdFor(pointAlongRoute(ROUTE, a).pos);
    if (id !== curId) {
      if (curId) {
        const len = a - curStart; const score = len - Math.abs((curStart + a) / 2 - nearM) * 0.15;
        if (score > bestScore) { bestScore = score; best = { startM: curStart, endM: a, cellId: curId }; }
      }
      curId = id; curStart = a;
    }
  }
  return best;
}

async function boot() {
  const demo = params.has('demo');
  const hud = new Hud();
  const api = new Api();
  const towns = NH44_LANDMARKS.map((l) => ({ name: l.name, nameHi: l.nameHi, alongM: projectOnRoute(ROUTE, l.pos).alongM }));
  const murthal = towns.find((t) => t.name === 'Murthal')?.alongM ?? 25000;

  // ---------------------------------------------------------------- world setup
  let banks: FogBanks; let startAlong: number; let demoBank: FogBank | null = null; let demoCell = '';
  const rand = rng(demo ? 20261220 : clock.epoch() & 0xffff);
  if (demo) {
    const st = pickCellStretch(murthal - 1500);
    demoCell = st.cellId;
    // the bank blankets the whole geohash cell, so cars leaving the fog also leave the cell
    const center = (st.startM + st.endM) / 2;
    const half = (st.endM - st.startM) / 2 + 30;
    demoBank = { id: 'murthal', centerM: center, halfWidthM: half, edgeM: 90, coreVisM: 38, driftMps: 0 };
    banks = new FogBanks([demoBank]);
    startAlong = center - half - 90 - 2050;
  } else {
    startAlong = murthal - 6500;
    banks = new FogBanks([
      { id: 'b1', centerM: murthal - 1500, halfWidthM: 300, edgeM: 160, coreVisM: 42, driftMps: 0.6 },
      { id: 'b2', centerM: murthal + 9000, halfWidthM: 500, edgeM: 250, coreVisM: 120, driftMps: -0.4 },
      { id: 'b3', centerM: murthal + 21000, halfWidthM: 700, edgeM: 300, coreVisM: 35, driftMps: 0.5 },
      { id: 'b4', centerM: murthal + 33000, halfWidthM: 400, edgeM: 200, coreVisM: 70, driftMps: 0.3 },
    ]);
  }

  if (params.has('at')) startAlong = Number(params.get('at'));
  const canvas = $('gl') as HTMLCanvasElement;
  const sim = new Simulator(canvas, banks, startAlong, ROUTE_LEN);
  const resize = () => { const r = canvas.getBoundingClientRect(); sim.resize(r.width, r.height); };
  window.addEventListener('resize', resize); resize();

  // landmarks along the drive
  const gantryAt = startAlong + 260;
  sim.addGantry(gantryAt, (ROUTE_LEN - gantryAt) / 1000);
  for (let a = Math.ceil(startAlong / 5000) * 5000 + 5000; a < ROUTE_LEN; a += 5000) sim.addGantry(a, (ROUTE_LEN - a) / 1000);
  sim.addDhaba(startAlong + 520, 'SHER-E-PUNJAB DHABA', 'शेर-ए-पंजाब ढाबा');
  sim.addDhaba(startAlong + 3200, 'AMRIK SUKHDEV STYLE', 'पराठे · चाय · 24 घंटे');
  sim.addDhaba(murthal + 400, 'MURTHAL PARATHA DHABA', 'मुरथल के पराठे');
  for (let a = startAlong + 7000; a < ROUTE_LEN; a += 6500) sim.addDhaba(a, 'HIGHWAY KING DHABA', 'चाय · पराठा');

  // traffic
  const lanes = { left: -3.5, mid: 0, right: 3.5 };
  for (let i = 0; i < 12; i++) {
    const truck = i % 3 !== 2;
    const weak = i === 1 ? 0.3 : 1;
    sim.addVehicle({ id: `t${i}`, kind: truck ? 'truck' : i % 2 ? 'bus' : 'car', alongM: startAlong + 90 + i * 160 + rand() * 60, laneX: truck ? lanes.left : lanes.right,
      speedKmh: truck ? 40 + rand() * 12 : 80, tailLight: weak, oneLightOut: i === 4, seed: i * 13 + 3 });
  }
  if (!demo) for (let i = 0; i < 3; i++) sim.addVehicle({ id: `m${i}`, kind: 'car', alongM: startAlong + 380 + i * 520, laneX: lanes.mid, speedKmh: 62 + i * 4, seed: 99 + i });
  for (let i = 0; i < 9; i++) sim.addVehicle({ id: `o${i}`, kind: i % 3 ? 'car' : 'truck', alongM: startAlong + 200 + i * 260, laneX: 10.5 + (i % 3) * 3.5, speedKmh: 55 + (i % 4) * 9, oncoming: true, seed: 300 + i });

  // simulated peers (they report into the same API)
  let peers: Peer[];
  if (demo && demoBank) {
    const c = demoBank.centerM;
    const h = demoBank.halfWidthM;
    peers = makePeers(SESSION, [c - h * 0.6, c - h * 0.1, c + h * 0.4, c + h + 900, c + h + 2600, c + h + 5200, startAlong - 160], rand);
    peers[6].cruiseKmh = 60; // the car behind you
  } else {
    const al: number[] = [];
    for (let i = 0; i < 12; i++) al.push(startAlong + 600 + i * 2600 + rand() * 800);
    al.push(startAlong - 400, startAlong - 1500);
    peers = makePeers(SESSION, al, rand);
  }
  const myCarId = `car-${SESSION}`;

  // ---------------------------------------------------------------- services
  const voice = new Voice({ onSay: (text, src, v, at) => { hud.said(text, src, v, at); hud.log('voice', `<b>said</b> ${esc(text.slice(0, 70))}${text.length > 70 ? '…' : ''}`); } });
  const vision = new VisionClient();
  const strip = new StripMap($('strip') as HTMLCanvasElement);
  let geo: GeoMap | null = null; let useGeo = false;

  const cfg = await api.init();
  const awsLive = cfg.mode === 'aws';
  const azureLive = cfg.platform === 'azure';
  const awsChip = $('awsChip');
  if (awsLive) {
    awsChip.textContent = `AWS · live${cfg.region ? ' · ' + cfg.region : ''}`;
  } else if (azureLive) {
    awsChip.textContent = `Azure · live${cfg.region ? ' · ' + cfg.region : ''}`;
    awsChip.classList.add('azure');
  } else {
    awsChip.textContent = cfg.mode === 'local' ? 'AWS · local mode' : 'AWS · offline';
  }
  awsChip.classList.toggle('live', awsLive || azureLive);
  $('netInfo').textContent = api.online
    ? awsLive
      ? 'API Gateway → Lambda → DynamoDB'
      : azureLive
        ? 'Azure Container Apps · live SSE + FogField'
        : 'local API · same core as Lambda'
    : 'offline · in-browser fog field';
  if (cfg.mapStyleUrl) {
    geo = new GeoMap($('geomap'), cfg.mapStyleUrl, ROUTE);
    $('geomap').hidden = false;
    useGeo = await geo.init();
    if (!useGeo) $('geomap').hidden = true;
  }

  // cells + flashes
  const reporterSeen = new Map<string, number>();
  const flash = new Map<string, number>();
  let mapCells: MapCell[] = [];
  api.onCells = (cells) => {
    mapCells = cells.map((c) => {
      const b = geohashBounds(c.cellId);
      const prev = reporterSeen.get(c.cellId);
      if (prev !== undefined && c.reporters > prev) flash.set(c.cellId, 1);
      reporterSeen.set(c.cellId, c.reporters);
      return { cell: c, alongM: projectOnRoute(ROUTE, c.center).alongM, halfLenM: ((b.maxLat - b.minLat) * 111_000) / 2, flash: flash.get(c.cellId) ?? 0 };
    });
  };
  const shortCell = (id: string) => id.slice(-4);
  // Api polls the fog field before calling this, so the count is the cell as it is after the change
  api.onTransition = (t) => {
    const n = api.cells.find((c) => c.cellId === t.cellId)?.reporters;
    hud.log(t.to, `cell …${shortCell(t.cellId)} <b>${t.from ?? 'new'} → ${t.to}</b>${n ? ` · ${n} car${n === 1 ? '' : 's'}` : ''}`);
  };

  // ---------------------------------------------------------------- state
  let est: VisibilityEstimate | null = null;
  let smooth: number | null = null;
  let lights: LightDetection[] = [];
  let confirmedLights: LightDetection[] = [];
  const tracker = new LightTracker();
  let advisory: Advisory | null = null;
  let lastSpoken: Advisory | null = null;
  let lastSpokeAt = 0;
  let lastEstAt = clock.now();
  let started = false;
  let source: 'sim' | 'phone' = 'sim';
  let phone: PhoneSource | null = null;
  let lastFrame: { width: number; height: number; data: Uint8ClampedArray } | null = null;
  let camModel: CameraModel = sim.cameraModel();
  let myReportsInBank = 0;
  let director: DemoDirector | null = demo ? new DemoDirector() : null;
  let demoT0 = 0; let burnT0: number | null = null; let truckSpawned = false; let ended = false;

  const myPos = () => source === 'phone' && phone?.fix ? phone.fix : pointAlongRoute(ROUTE, sim.playerAlongM).pos;
  const myAlong = () => source === 'phone' && phone?.fix ? projectOnRoute(ROUTE, phone.fix).alongM : sim.playerAlongM;
  const mySpeed = () => source === 'phone' ? (phone?.speedKmh ?? 0) : sim.speedKmh;

  function computeAdvice() {
    const onboard = est && smooth != null ? { ...est, visibilityM: smooth } : null;
    const ahead = cellsAhead(api.cells, ROUTE, myAlong(), 8000);
    const callouts = (smooth ?? 2000) < CALLOUT_MAX_VIS_M ? confirmedLights : [];
    advisory = advise({ onboard, cellsAhead: ahead, lights: callouts, speedKmh: mySpeed() });
    // the auto-driver obeys like an attentive human: crowd warnings far ahead only ease the throttle
    const d = advisory.distanceAheadM;
    if (advisory.reasonCode === 'FOG_AHEAD_CONFIRMED' || advisory.reasonCode === 'FOG_AHEAD_REPORTED') {
      sim.adviceKmh = d != null && d > 650 ? Math.max(advisory.safeSpeedKmh, 60) : d != null && d > 480 ? Math.max(advisory.safeSpeedKmh, 45) : advisory.safeSpeedKmh;
    } else sim.adviceKmh = advisory.safeSpeedKmh;
    hud.banner(advisory);
    const RANK = { clear: 0, caution: 1, danger: 2, severe: 3 } as const;
    const sinceS = (clock.now() - lastSpokeAt) / 1000;
    let speak = false;
    if (lastSpoken === null) speak = advisory.reasonCode !== 'CLEAR';
    else if (RANK[advisory.level] > RANK[lastSpoken.level] || (advisory.reasonCode !== lastSpoken.reasonCode && advisory.reasonCode !== 'FOG_HERE')) speak = sinceS > 3;
    else if (advisory.reasonCode !== lastSpoken.reasonCode || advisory.level !== lastSpoken.level || Math.abs(advisory.safeSpeedKmh - lastSpoken.safeSpeedKmh) >= 10) speak = sinceS > 9;
    if (advisory.reasonCode === 'CLEAR' && lastSpoken?.level === 'clear') speak = false;
    if (advisory.reasonCode === 'FOG_CLEARING_AHEAD' && (advisory.distanceAheadM ?? 0) < 150) {
      // the cell we are in is clearing: say so plainly instead of "clearing in 5 metres"
      advisory = { ...advisory, distanceAheadM: 0, text: { en: 'Fog is clearing here. Cars in this stretch now see more than 400 metres.', hi: 'यहाँ कोहरा छँट रहा है। इस हिस्से की गाड़ियाँ अब 400 मीटर से ज़्यादा देख पा रही हैं।' } };
      hud.banner(advisory);
    }
    if (started && speak) {
      lastSpoken = advisory; lastSpokeAt = clock.now();
      void voice.announce(advisory);
    }
  }

  function myReport(): FogReport | null {
    if (!est || smooth == null || est.confidence < 0.3) return null; // never pollute the map with guesses
    if (source === 'phone' && !phone?.fix) return null;              // no GPS, no report
    const p = pointAlongRoute(ROUTE, myAlong());
    const hazards: string[] = [];
    if (lights.some((l) => l.distanceM != null && l.distanceM < 60)) hazards.push('vehicle-ahead');
    return {
      carId: myCarId, ts: clock.epoch(), pos: myPos(), headingDeg: ((p.headingDeg % 360) + 360) % 360,
      speedKmh: Math.round(Math.max(0, Math.min(199, mySpeed()))), visibilityM: Math.round(Math.max(5, Math.min(2000, smooth))),
      confidence: Math.max(0, Math.min(1, Number(est.confidence.toFixed(2)))), hazards, source: 'camera',
    };
  }
  function postMine() {
    const r = myReport(); if (!r) return;
    api.report(r);
    if (demo && cellIdFor(r.pos) === demoCell && r.visibilityM <= 200) myReportsInBank++;
    hud.log('me', `<b>your report</b> ${r.visibilityM} m · conf ${r.confidence.toFixed(2)}`);
  }

  // ---------------------------------------------------------------- vision loop (5 Hz)
  async function visionTick() {
    if (!started) return;
    let frame: { width: number; height: number; data: Uint8ClampedArray } | null = null;
    let linearize = false;
    if (source === 'sim') { frame = await sim.capture(); camModel = sim.cameraModel(); }
    else if (phone) { frame = phone.grab(); camModel = phone.cameraModel(); linearize = true; }
    if (!frame) return;
    lastFrame = frame;
    const res = await vision.run(frame, camModel, linearize);
    if (!res) return;
    const now = clock.now();
    est = res.est;
    smooth = smoothVisibility(smooth, res.est, (now - lastEstAt) / 1000);
    lastEstAt = now;
    lights = res.lights;
    confirmedLights = tracker.update(egoLane(lights, camModel, frame.width));
    $('eyeMs').textContent = res.ms.toFixed(1);
    $('eyeInfo').textContent = `β=${res.est.beta.toFixed(4)}/m · A=${Math.round(res.est.airlight)} · rows ${res.est.rowsUsed} · conf ${res.est.confidence.toFixed(2)}`;
    drawEye($('eye') as HTMLCanvasElement, frame, lights, camModel.horizonRow);
    computeAdvice();
    const truth = source === 'sim' ? sim.truthVisM() : null;
    hud.visibility(smooth, res.est.confidence, truth);
    hud.pushSpark(now / 1000, smooth, truth);
  }
  let visionBusy = false;
  clock.setInterval(() => { if (visionBusy) return; visionBusy = true; void clock.track(visionTick().finally(() => { visionBusy = false; })); }, 200);

  // fog map polling (SSE nudges extra polls when available)
  clock.setInterval(() => { void clock.track(api.pollFog()); }, 1500);
  void clock.track(api.pollFog());
  // my own camera reports every 3 s
  clock.setInterval(() => { if (started) postMine(); }, 3000);

  // ---------------------------------------------------------------- demo actions
  function doAction(a: DemoAction) {
    switch (a) {
      case 'warp-on': sim.timeScale = 4; showWarp(true); break;
      case 'warp-off': sim.timeScale = 1; showWarp(false); break;
      case 'spawn-truck':
        // the simulated car behind you closes up, so it is in this cell too when the fog lifts
        if (peers[6]) peers[6].alongM = Math.max(peers[6].alongM, sim.playerAlongM - 140);
        if (!truckSpawned) { truckSpawned = true; sim.addVehicle({ id: 'weak', tag: 'weak-truck', kind: 'truck', alongM: sim.playerAlongM + 62, laneX: 0, speedKmh: 13, tailLight: 0.3, seed: 7 }); }
        break;
      case 'truck-change-lane': sim.setLane('weak-truck', -3.5); break;
      case 'say-truck': {
        const pair = lights.filter((l) => l.distanceM != null).sort((x, y) => (x.distanceM! - y.distanceM!))[0];
        const lead = sim.leadVehicle();
        const d = Math.round(((pair?.distanceM ?? lead?.gapM ?? 30)) / 5) * 5;
        voice.sayRaw(voice.lang === 'hi' ? `आगे ${d} मीटर पर ट्रक, पीछे की लाइट कमज़ोर। दूरी बनाए रखें।` : `Truck ahead at ${d} metres, weak tail lights. Keep your distance.`, 'danger');
        break;
      }
      case 'report-now': postMine(); break;
      case 'burn-off': burnT0 = banks.tS; if (demoBank) demoBank.strength = (t) => burnOffStrength(t - (burnT0 ?? t)); break;
      case 'end': clock.setTimeout(() => showEnd(), 13000); break;
    }
  }
  function showWarp(on: boolean) { $('fpsChip').dataset.warp = on ? '1' : ''; }
  function showEnd() {
    if (ended) return; ended = true;
    const el = document.createElement('div'); el.className = 'end';
    el.innerHTML = `<div class="start-card"><div class="big"><span class="hi">धुंध</span> Dhundh</div>
      <p>Camera visibility · tail-light detection · a crowd fog map confirmed by many cars · a voice that only repeats physics.</p>
      <p class="dim">Built on AWS: API Gateway · Lambda · DynamoDB · Step Functions · Amazon Location · Polly · Bedrock Nova 2 Lite</p>
      <button class="cta" onclick="location.reload()">Replay ▸</button></div>`;
    $('feed').appendChild(el);
  }

  // ---------------------------------------------------------------- render loop
  let last = clock.now(); let fpsAcc = 0, fpsN = 0;
  let lastPeerFlush = 0; const pending: FogReport[] = [];
  function frame(now: number) {
    const dtWall = Math.min(0.1, (now - last) / 1000); last = now;
    fpsAcc += dtWall; fpsN++;
    if (fpsAcc > 0.5) { $('fpsChip').textContent = `${Math.round(fpsN / fpsAcc)} fps${sim.timeScale > 1 ? ` · ⏩ ${sim.timeScale}×` : ''}`; fpsAcc = 0; fpsN = 0; }
    if (started && source === 'sim') {
      const dt = sim.step(dtWall);
      stepPeers(peers, dt, (a) => banks.visAt(a), ROUTE_LEN);
      pending.push(...duePeerReports(peers, banks.tS, clock.epoch(), (a) => banks.visAt(a), (a) => pointAlongRoute(ROUTE, a), rand));
      if (pending.length && now - lastPeerFlush > 700) { api.report(pending.splice(0)); lastPeerFlush = now; }
    }
    if (source === 'sim') sim.render(dtWall);
    for (const [k, v] of flash) { const nv = v - dtWall * 0.35; if (nv <= 0) flash.delete(k); else flash.set(k, nv); }
    mapCells.forEach((c) => (c.flash = flash.get(c.cell.cellId) ?? 0));

    // overlay boxes on the feed
    const r = canvas.getBoundingClientRect();
    if (source === 'sim') {
      const s = r.height / CAPTURE_H;
      const map = (x: number, y: number): [number, number] => [r.width / 2 + (x - CAPTURE_W / 2) * s, y * s];
      drawOverlay($('overlay') as HTMLCanvasElement, markEgo(lights, confirmedLights).map(centerOf), map, s, (camModel.horizonRow + 0.5) * s, now);
      hud.speed(sim.speedKmh, advisory?.safeSpeedKmh ?? 100, advisory?.distanceAheadM ?? null);
    } else if (phone) {
      const m = phone.screenMap(r.width, r.height);
      drawOverlay($('overlay') as HTMLCanvasElement, markEgo(lights, confirmedLights).map(centerOf), m.map, m.scale, m.map(0, camModel.horizonRow + 0.5)[1], now);
      hud.speed(phone.speedKmh ?? 0, advisory?.safeSpeedKmh ?? 100);
    }

    // map
    const along = myAlong();
    const peerView = peers.map((p) => ({ id: p.id, alongM: p.alongM, visM: p.lastVisM, speedKmh: p.speedKmh }));
    if (useGeo && geo) geo.update(api.cells, myPos(), peerView.map((p) => ({ ...p, pos: pointAlongRoute(ROUTE, p.alongM).pos })), true);
    else strip.draw({ meAlongM: along, meSpeedKmh: mySpeed(), routeLenM: ROUTE_LEN, towns, cells: mapCells, peers: source === 'sim' ? peerView : [],
      truthAt: source === 'sim' ? (a) => banks.visAt(a) : undefined, nowMs: now });

    // director
    if (director && started && !director.done) {
      const truck = sim.findVehicle('weak-truck');
      const bankFront = demoBank ? demoBank.centerM - demoBank.halfWidthM - demoBank.edgeM * 0.5 : 0;
      const cell = api.cells.find((c) => c.cellId === demoCell);
      const st: DemoState = {
        t: (now - demoT0) / 1000, truthVisM: sim.truthVisM(), estVisM: smooth, speedKmh: sim.speedKmh, adviceKmh: advisory?.safeSpeedKmh ?? 100,
        reason: advisory?.reasonCode ?? '', distToBankM: bankFront - sim.playerAlongM,
        truckGapM: truck ? truck.alongM - sim.playerAlongM : null,
        truckDetected: !!truck && lights.some((l) => l.distanceM != null && Math.abs(l.distanceM - (truck.alongM - sim.playerAlongM)) < 25),
        bankCellStatus: cell?.status ?? null, bankCellReporters: cell?.reporters ?? 0, myReportsInBank,
      };
      for (const b of director.update(st)) {
        hud.caption(b.caption, b.aws, awsLive);
        b.actions?.forEach(doAction);
      }
    }
    if (!CAPTURE) requestAnimationFrame(frame);
  }
  if (CAPTURE) {
    // Deterministic capture: the recorder calls __dhundhStep() once per video frame (1/30 s of virtual time),
    // waits for the returned promise (vision, API calls), then screenshots.
    const STEP_MS = 1000 / 30;
    const w = window as unknown as Record<string, unknown>;
    w.__dhundhStep = async (n = 1) => {
      for (let i = 0; i < n; i++) {
        clock.advance(STEP_MS);
        frame(clock.now());
        await clock.idle();
      }
      return { t: clock.now() / 1000, beat: director?.current?.id ?? null, done: !!director?.done, ended };
    };
    w.__dhundhReady = true;
  } else requestAnimationFrame(frame);

  // ---------------------------------------------------------------- controls
  const start = () => {
    if (started) return;
    started = true; voice.unlock(); $('start').style.display = 'none'; demoT0 = clock.now();
    hud.log('me', `<b>drive started</b> ${demo ? 'demo director' : 'free drive'} · car ${myCarId}`);
  };
  $('startBtn').onclick = start;
  $('startPhone').onclick = () => $('srcPhone').click();
  if (params.has('autostart') || params.has('demo') && params.has('autoplay')) start();
  const setLang = (l: Lang) => { voice.lang = l; hud.lang = l; $('langBtn').innerHTML = l === 'en' ? '<b>EN</b> | हिं' : 'EN | <b>हिं</b>'; if (advisory) hud.banner(advisory); };
  setLang(params.get('lang') === 'hi' ? 'hi' : 'en');
  $('langBtn').onclick = () => setLang(voice.lang === 'en' ? 'hi' : 'en');
  $('voiceBtn').onclick = () => { voice.enabled = !voice.enabled; $('voiceBtn').classList.toggle('on', voice.enabled); $('voiceBtn').textContent = voice.enabled ? '🔊 VOICE' : '🔇 MUTED'; };
  window.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp') { sim.manualKmh = Math.min(120, (sim.manualKmh ?? sim.speedKmh) + 5); sim.autoDrive = false; }
    else if (e.key === 'ArrowDown') { sim.manualKmh = Math.max(0, (sim.manualKmh ?? sim.speedKmh) - 5); sim.autoDrive = false; }
    else if (e.key === 'a') { sim.autoDrive = true; sim.manualKmh = null; }
    else if (e.key === 'l') setLang(voice.lang === 'en' ? 'hi' : 'en');
    else if (e.key === 'v') $('voiceBtn').click();
    else if (e.key === 'm' && geo) { useGeo = !useGeo; $('geomap').hidden = !useGeo; }
    else if (e.key === ' ' || e.key === 'Enter') start();
  });
  $('srcSim').onclick = () => {
    source = 'sim'; phone?.stop(); $('cam').hidden = true; canvas.hidden = false;
    $('srcSim').classList.add('on'); $('srcPhone').classList.remove('on'); smooth = null;
  };
  $('srcPhone').onclick = async () => {
    phone ??= new PhoneSource($('cam') as HTMLVideoElement);
    const ok = await phone.start();
    if (!ok) { hud.log('me', '<b>camera unavailable</b> (needs https + permission)'); return; }
    source = 'phone'; canvas.hidden = true; $('cam').hidden = false; smooth = null; start();
    $('srcPhone').classList.add('on'); $('srcSim').classList.remove('on');
    phone.calibrate($('calib'), $('calibLine'), $('camH') as HTMLInputElement, $('camFov') as HTMLInputElement, $('calibDone'));
  };

  // expose for debugging / screenshots
  (window as unknown as { dhundh: unknown }).dhundh = { sim, api, peers, banks, get est() { return est; }, get smooth() { return smooth; }, get lights() { return lights; }, get advisory() { return advisory; }, get frame() { return lastFrame; }, director, start };
}

function markEgo(ls: LightDetection[], confirmed: LightDetection[]) { const ego = new Set(confirmed.map((l) => `${l.x},${l.y}`)); return ls.map((l) => ({ ...l, ego: ego.has(`${l.x},${l.y}`) })); }
function centerOf<T extends LightDetection>(l: T): T { return { ...l, x: l.x + l.w / 2, y: l.y + l.h / 2 }; }
function esc(s: string) { return s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!)); }
export type { FogCell };

if (params.has('selftest')) {
  void import('./selftest').then((m) => m.runSelfTest());
} else {
  void boot();
}
