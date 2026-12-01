// Step 7: Design guide. A tooth-and-gum supported surgical guide made on the
// mouth scan (spec section 6): it follows the scan with a small fit gap, is
// blocked out along the path of insertion, holds a sleeve over each implant
// at the chosen offset, and can get inspection windows and support bars.
// The guide is built in a worker (core/guide/guide.ts) and exported as a
// binary STL in the scan's own coordinates after the clinician approves.
import type { AppState } from '../../app/state';
import type { CaseRecord } from '../../core/case/model';
import { newId } from '../../core/case/model';
import type { Vec3, Volume } from '../../core/volume/volume';
import type { TriMesh } from '../../core/mesh/mesh';
import { rayMesh } from '../../core/mesh/raycast';
import { writeStl } from '../../core/mesh/stl';
import { apply, I4, M4, mul as mulM } from '../../core/register/rigid';
import { icp, PointGrid } from '../../core/register/icp';
import {
  DEFAULT_GUIDE, defaultSleeve, GuideImplant, GuidePlan, GuideResult, GuideSleeve, guideFrame, holeD, insertionOf, OFFSETS, planKey, toScanCoords,
} from '../../core/guide/guide';
import { crownAxis, implantMesh, rot } from '../../core/implant/implant';
import { checkImplant, buildScene, loadRules, worst } from '../../core/implant/safety';
import { getScan, putScan, StoredScan } from '../../core/store/db';
import type { SceneSurface } from '../../render/vr/engine';
import { sphereMesh, tubeMesh } from '../../render/vr/shapes';
import { h, icon } from '../dom';
import { View3D } from '../view3d';
import { onScansChanged, scanMeshes } from '../scanCache';
import { exportFile } from '../exportFile';
import type { RoiControl } from './viewer';

type Tap = 'idle' | 'window' | 'rod-a' | 'rod-b' | 'area-add' | 'area-remove';
type Arch = 'upper' | 'lower';
export interface GuideHandle { el: HTMLElement; dispose(): void; refresh(): void }

const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];

export function renderGuide(s: AppState, c: CaseRecord, onChange: () => void, roi: RoiControl): GuideHandle {
  const v = s.volume!;
  const vols = (): Volume[] => { const r = roi.volume(); return r ? [r, v] : [v]; };
  const sc = c.scans;
  const meshes = scanMeshes(c.id);
  const showNumbers = s.mode !== 'patient';
  const doctor = s.mode === 'doctor';
  const imps = c.implants ?? [];
  const arch = (): Arch => sc?.treating ?? 'lower';
  const g = (c.guide ??= { ...DEFAULT_GUIDE, sleeves: [] });
  // Keep one sleeve per implant (new implants get the default sleeve).
  g.sleeves = imps.map((im) => g.sleeves.find((x) => x.implant === im.id) ?? defaultSleeve(im.id, im.cervicalD));
  let tap: Tap = 'idle';
  let rodA: Vec3 | null = null;
  let selSleeve = imps[0]?.id ?? null;
  let message = '';
  let busy = '';
  let result: GuideResult | null = null;
  let resultKey = '';
  let showGuide = true, showScan = true, showImplants = true;
  let approveName = '';
  let approveTick = false;
  const save = () => onChange();
  const gImplants = (): GuideImplant[] => imps.map((im) => ({ id: im.id, fdi: im.fdi, platform: im.platform, axis: im.axis, length: im.length, cervicalD: im.cervicalD }));
  const key = () => planKey(g, gImplants());

  // ---------- the scan the guide sits on
  const bases = new Map<string, StoredScan>();
  async function loadBases() {
    for (const k of ['orig', 'guide'] as const) {
      const m = await getScan(c.id, `${arch()}:${k}`).catch(() => undefined);
      if (m) bases.set(k, m); else bases.delete(k);
    }
    if (g.base === 'file' && !bases.has('guide')) g.base = 'original';
    mount(); updatePanel(); schedule();
  }
  /** Mesh and scan → world fit for the chosen base. */
  function base(): { m: StoredScan; fit: M4; label: string } | null {
    if (!sc?.m) return null;
    const edited = meshes.get(arch());
    if (g.base === 'file' && bases.has('guide') && g.file?.arch === arch()) return { m: bases.get('guide')!, fit: mulM(sc.m, g.file.fit ?? I4), label: g.file.name };
    if (g.base === 'original' && bases.has('orig')) return { m: bases.get('orig')!, fit: sc.m, label: 'Original scan' };
    return edited ? { m: edited, fit: sc.m, label: bases.has('orig') ? 'Edited scan' : 'Scan' } : null;
  }

  // ---------- build in the worker
  let worker: Worker | null = null;
  let reqId = 0, timer = 0;
  function build(now = false) {
    clearTimeout(timer);
    if (!now) { timer = window.setTimeout(() => build(true), 700); return; }
    const b = base();
    if (!b || !imps.length) return;
    worker ??= new Worker('guide.worker.js');
    const id = ++reqId, k = key(), t0 = Date.now();
    busy = 'Making the guide…'; updatePanel();
    worker.onmessage = (ev: MessageEvent) => {
      const m = ev.data;
      if (m.id !== reqId) return;
      busy = '';
      if (m.type === 'error') { message = m.message; result = null; }
      else {
        result = m.result as GuideResult; resultKey = k;
        message = `Guide made in ${((Date.now() - t0) / 1000).toFixed(1)} s.`;
        // Fill in automatic offsets so the doctor sees them.
      }
      hero?.invalidate(); thumb?.invalidate(); schedule(); updatePanel();
    };
    const P = b.m.full;
    worker.postMessage({ id, positions: P.positions, indices: P.indices, m: Array.from(b.fit), plan: JSON.parse(JSON.stringify(g)), implants: gImplants() });
  }
  function changed(rebuild = true) { save(); if (rebuild && result) build(); updatePanel(); hero?.invalidate(); schedule(); }

  // ---------- implant safety summary (an unaccepted red blocks approval)
  const scene = imps.length ? buildScene(vols(), c.anatomy.nerves, c.anatomy.teeth) : null;
  const rules = loadRules();
  // Same checks as Plan implant (with the crown axis and the full-detail box when there is one).
  const implantLevels = () => imps.map((im) => {
    if (!scene) return { im, lv: 'ok' as const };
    scene.vols = vols();
    const sp = im.crown ? c.prosthetic?.spans.find((x) => x.id === im.crown!.span) : undefined;
    const u = sp?.units[im.crown!.unit];
    return { im, lv: worst(checkImplant(im, imps, scene, rules, sp && u ? crownAxis(sp, u).axis : undefined)) };
  });

  // ---------- picking
  const pick = (ro: Vec3, rd: Vec3): number => {
    const b = base();
    let best = b ? rayMesh(b.m.display, ro, rd, b.fit) : Infinity;
    if (showGuide && result && (tap === 'idle' || tap.startsWith('rod'))) best = Math.min(best, rayMesh(result.mesh, ro, rd));
    return best;
  };
  function tapped(p: Vec3) {
    const Z = insertionOf(g, gImplants());
    if (tap === 'window') {
      g.windows.push({ id: newId(), p, n: Z, d: 3 });
      tap = 'idle'; message = 'Window added. Put it on a tooth away from the sleeves.'; changed(); mount(); return;
    }
    if (tap === 'rod-a') { rodA = add(p, mul(Z, g.gap + g.thickness * 0.5)); tap = 'rod-b'; updatePanel(); schedule(); hero?.invalidate(); return; }
    if (tap === 'rod-b' && rodA) {
      g.rods.push({ id: newId(), a: rodA, b: add(p, mul(Z, g.gap + g.thickness * 0.5)), d: 2.5 });
      rodA = null; tap = 'idle'; message = 'Support bar added.'; changed(); mount(); return;
    }
    if (tap === 'area-add' || tap === 'area-remove') { g.stamps.push({ p, r: 4, add: tap === 'area-add' }); changed(); return; }
  }

  // ---------- scene
  const sphere = sphereMesh();
  const sleeveMesh = new Map<string, TriMesh>();
  function surfaces(): SceneSurface[] {
    const out: SceneSurface[] = [];
    const b = base();
    if (!b) return out;
    if (showScan || !result) out.push({ key: `gbase:${c.id}:${g.base}:${b.m.display.indices.length}`, color: [0.9, 0.72, 0.74], mesh: () => b.m.display, model: b.fit });
    if (showImplants) for (const im of imps) {
      const k = `gimp:${im.id}:${[...im.platform, ...im.axis, im.length, im.cervicalD].map((x) => x.toFixed(3)).join(',')}`;
      out.push({ key: k, color: [0.72, 0.75, 0.8], mesh: () => implantMesh(im, 20) });
    }
    if (result) {
      for (const si of result.sleeves) {
        const sl = g.sleeves.find((x) => x.implant === si.implant);
        if (!sl) continue;
        const r = sl.mode === 'sleeve' ? sl.outerD / 2 : sl.innerD / 2;
        const k = `gsleeve:${si.top.map((x) => x.toFixed(3)).join(',')}:${r}:${sl.height}`;
        let m = sleeveMesh.get(k);
        if (!m) { m = tubeMesh([{ p: si.top, r }, { p: si.bottom, r }], 24); sleeveMesh.set(k, m); }
        const mm = m;
        out.push({ key: k, color: sl.mode === 'sleeve' ? [0.8, 0.82, 0.86] : [0.95, 0.75, 0.3], mesh: () => mm });
      }
      if (showGuide) out.push({ key: `guide:${resultKey}:${result.mesh.indices.length}`, color: [0.55, 0.78, 0.95], mesh: () => result!.mesh });
    }
    if (rodA) out.push({ key: 'sphere', color: [0.98, 0.68, 0.29], mesh: () => sphere, at: [...rodA, 0.7] as [number, number, number, number] });
    for (const w of g.windows) out.push({ key: 'sphere', color: [0.36, 0.7, 1], mesh: () => sphere, at: [...w.p, 0.4] as [number, number, number, number] });
    return out;
  }

  // ---------- views
  let hero: View3D | null = null, thumb: View3D | null = null;
  const heroArea = h('div', { class: 'hero is3d' });
  function home(): { center: Vec3; size: number } {
    if (!imps.length) return { center: v.origin, size: 80 };
    let ctr: Vec3 = [0, 0, 0];
    for (const im of imps) ctr = add(ctr, mul(add(im.platform, mul(im.axis, -6)), 1 / imps.length));
    return { center: ctr, size: Math.max(40, g.reach * 2 + 8) };
  }
  function lookAlong(d: Vec3) {
    if (!hero) return;
    hero.resetView();
    hero.look((Math.atan2(d[0], -d[1]) * 180) / Math.PI, (Math.asin(Math.max(-0.999, Math.min(0.999, d[2]))) * 180) / Math.PI);
    hero.draw();
  }
  function mount() {
    hero?.dispose(); hero = null; thumb?.dispose(); thumb = null;
    const b = base();
    if (!b || !imps.length) {
      heroArea.replaceChildren(h('div', { class: 'hero-empty' }, icon('tooth', 40),
        h('h3', null, !sc?.m ? 'Line up the mouth scan first' : !imps.length ? 'Plan the implants first' : 'Loading the scan…'),
        h('p', { class: 'muted' }, !imps.length ? 'The guide holds a sleeve over each planned implant. Go back to "Plan implant".' : 'The guide is made on the lined-up scan of the implant jaw.')));
      return;
    }
    hero = new View3D({ base: v, volume: () => false, cursor: () => null, home, surfaces, pickSurface: pick, setCursor: tapped }, { label: 'Surgical guide in 3D', bar: false });
    heroArea.replaceChildren(hero.el, h('span', { class: 'badge' }, badgeText()));
    // Look down the path of insertion, a little from the cheek.
    const Z = insertionOf(g, gImplants());
    lookAlong(Z);
    schedule();
  }
  const badgeText = () => tap === 'window' ? 'Tap a tooth where you want to see the guide seat'
    : tap === 'rod-a' ? 'Tap where the bar starts (on the guide area)' : tap === 'rod-b' ? 'Tap where the bar ends'
    : tap === 'area-add' ? 'Tap to add guide area (tap Done when finished)' : tap === 'area-remove' ? 'Tap to take guide area away (tap Done when finished)'
    : 'Drag to turn, pinch to zoom.';
  let raf = 0;
  function schedule() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; const bd = heroArea.querySelector('.badge'); if (bd) bd.textContent = badgeText(); hero?.draw(); }); }

  // ---------- file the guide sits on (another STL/OBJ from the scanner)
  const fileInput = h('input', { type: 'file', accept: '*/*', style: 'display:none', onchange: (e: Event) => { const f = (e.target as HTMLInputElement).files?.[0]; if (f) importFile(f); (e.target as HTMLInputElement).value = ''; } }) as HTMLInputElement;
  function importFile(f: File) {
    const w = new Worker('mesh.worker.js');
    busy = `Reading ${f.name}…`; updatePanel();
    w.onmessage = async (ev: MessageEvent) => {
      const m = ev.data;
      if (m.type === 'progress') return;
      w.terminate();
      if (m.type === 'error') { busy = ''; message = m.message; updatePanel(); return; }
      const stored: StoredScan = { full: m.full, display: m.display ?? m.full };
      // Same scanner session = same coordinates as the lined-up scan; else line it up on that scan's surface.
      busy = 'Matching it to the lined-up scan…'; updatePanel();
      await new Promise((r) => setTimeout(r, 30));
      const ref = meshes.get(arch());
      let fit: M4 = I4, rms = 0;
      if (ref) {
        const grid = new PointGrid(ref.full.positions, 1);
        const P = stored.full.positions, n = P.length / 3, step = Math.max(1, Math.floor(n / 3000));
        const src: Vec3[] = [];
        for (let i = 0; i < n; i += step) src.push([P[i * 3], P[i * 3 + 1], P[i * 3 + 2]]);
        let near = 0;
        for (const p of src) if (grid.nearest(p, 0.3).i >= 0) near++;
        if (near / src.length < 0.6) {
          const r = icp(src, grid, I4, { iterations: 40, maxDist: 3 });
          fit = r.m; rms = r.rms;
          let ok = 0;
          for (const p of src) if (grid.nearest(apply(fit, p), 0.4).i >= 0) ok++;
          if (ok / src.length < 0.5) { busy = ''; message = `${f.name} does not match the lined-up scan. Use a file from the same scan of this jaw.`; updatePanel(); return; }
          message = `${f.name} was matched to the lined-up scan (${rms.toFixed(2)} mm).`;
        } else message = `${f.name} lines up with the scan as it is.`;
      }
      try { await putScan(c.id, `${arch()}:guide`, stored); } catch { /* shown for now */ }
      bases.set('guide', stored);
      g.file = { name: f.name, arch: arch(), fit };
      g.base = 'file';
      busy = ''; result = null; changed(false); mount(); build(true);
    };
    w.postMessage({ file: f, id: 1 });
  }

  // ---------- panel
  const panel = h('aside', { class: 'side-card card' });
  function row(label: string, value: string, minus: () => void, plus: () => void, minusLabel = '−', plusLabel = '+', rebuild = true) {
    return h('div', { class: 'tune-row' },
      h('span', { class: 'tune-label' }, label),
      showNumbers ? h('span', { class: 'tune-value' }, value) : h('span'),
      h('button', { class: 'chip', 'aria-label': `${label} ${minusLabel}`, onclick: () => { minus(); changed(rebuild); } }, minusLabel),
      h('button', { class: 'chip', 'aria-label': `${label} ${plusLabel}`, onclick: () => { plus(); changed(rebuild); } }, plusLabel));
  }
  const stepIn = (list: number[], x: number, d: 1 | -1) => d > 0 ? (list.find((y) => y > x + 1e-6) ?? x) : ([...list].reverse().find((y) => y < x - 1e-6) ?? x);
  function sleeveBox(sl: GuideSleeve): HTMLElement {
    const im = imps.find((x) => x.id === sl.implant)!;
    const info = result?.sleeves.find((x) => x.implant === sl.implant);
    const off = sl.offset ?? info?.offset;
    const seg = (m: GuideSleeve['mode'], label: string) => h('button', { class: sl.mode === m ? 'on' : '', 'aria-pressed': String(sl.mode === m), onclick: () => { sl.mode = m; changed(); } }, label);
    return h('div', { class: 'sleeve-box' },
      h('div', { class: 'segmented small', role: 'group', 'aria-label': 'Hole type' }, seg('sleeve', 'Metal sleeve'), seg('sleeveless', 'No sleeve')),
      h('div', { class: 'tune' },
        sl.mode === 'sleeve' ? row('Sleeve outer Ø', `${sl.outerD.toFixed(2)} mm`, () => { sl.outerD = Math.max(3, +(sl.outerD - 0.05).toFixed(2)); }, () => { sl.outerD = Math.min(8, +(sl.outerD + 0.05).toFixed(2)); }) : null,
        row(sl.mode === 'sleeve' ? 'Sleeve inner Ø' : 'Drill guide Ø', `${sl.innerD.toFixed(2)} mm`, () => { sl.innerD = Math.max(1.5, +(sl.innerD - 0.05).toFixed(2)); }, () => { sl.innerD = Math.min(sl.mode === 'sleeve' ? sl.outerD - 0.3 : 7, +(sl.innerD + 0.05).toFixed(2)); }),
        row('Sleeve height', `${sl.height.toFixed(1)} mm`, () => { sl.height = Math.max(2, +(sl.height - 0.5).toFixed(1)); }, () => { sl.height = Math.min(10, +(sl.height + 0.5).toFixed(1)); }),
        row('Offset (sleeve top to implant)', off === undefined ? 'auto' : `${off} mm${sl.offset === undefined ? ' (auto)' : ''}`,
          () => { sl.offset = stepIn(OFFSETS, sl.offset ?? off ?? 10, -1); }, () => { sl.offset = stepIn(OFFSETS, sl.offset ?? off ?? 10, 1); }),
        row('Hole clearance', `${sl.clearance.toFixed(2)} mm`, () => { sl.clearance = Math.max(0, +(sl.clearance - 0.01).toFixed(2)); }, () => { sl.clearance = Math.min(0.4, +(sl.clearance + 0.01).toFixed(2)); })),
      sl.offset !== undefined ? h('button', { class: 'chip small', onclick: () => { sl.offset = undefined; changed(); } }, 'Offset back to auto') : null,
      showNumbers ? h('div', { class: 'stat' }, `Printed hole Ø ${holeD(sl).toFixed(2)} mm · drill length ${off !== undefined ? (off + im.length).toFixed(1) : '…'} mm`) : null,
      h('details', { class: 'tech' }, h('summary', null, 'How to measure your guide drill'),
        h('p', { class: 'small' }, `The drill must reach the bottom of the implant while its stop rests on the top of the sleeve. So the working length of the drill is the offset plus the implant length: ${off ?? '(offset)'} + ${im.length} = ${off !== undefined ? (off + im.length).toFixed(1) : '…'} mm.`),
        h('p', { class: 'small' }, 'To measure a drill: put a ruler or calliper on the flat underside of the stop (or the shoulder that sits on the sleeve) and measure to the very tip. Many drills cut up to 0.5–1 mm past their marked length: check the maker\'s chart and set "Drill past the tip" in Plan implant to match.'),
        h('p', { class: 'small' }, `The sleeve's inner Ø must match the drill's guiding part (or the drill key). Printed holes for metal sleeves are made ${sl.clearance.toFixed(2)} mm larger than the sleeve; print a test piece and adjust the clearance until the sleeve presses in firmly.`)));
  }
  function updatePanel() {
    const body: (HTMLElement | null)[] = [];
    if (!sc?.m || !imps.length) {
      panel.replaceChildren(h('h2', null, 'Surgical guide'), h('p', { class: 'muted small' }, !imps.length ? 'Plan the implants first (step 6).' : 'Needs the lined-up mouth scan.'));
      return;
    }
    body.push(h('p', { class: 'muted small' }, 'The guide sits on the teeth and gum of the scan and holds a sleeve over each implant. Check every line, approve, then export the STL for printing.'));
    // Base scan
    const hasOrig = bases.has('orig'), hasFile = bases.has('guide') && g.file?.arch === arch();
    const baseBtn = (k: GuidePlan['base'], label: string) => h('button', { class: g.base === k ? 'on' : '', 'aria-pressed': String(g.base === k), onclick: () => { g.base = k; result = null; changed(false); mount(); build(true); } }, label);
    body.push(h('h3', null, 'Guide sits on'),
      h('div', { class: 'segmented small', role: 'group', 'aria-label': 'Guide sits on' },
        hasOrig ? baseBtn('original', 'Original scan') : null, baseBtn('edited', hasOrig ? 'Edited scan' : 'Scan'), hasFile ? baseBtn('file', 'Other file') : null),
      hasOrig ? h('p', { class: 'tool-help' }, g.base === 'original' ? 'The scan as it came from the scanner: the guide fits the teeth as they are on the day of surgery.' : 'The scan with your edits (e.g. a tooth taken out): use it only if the mouth will look like this at surgery.') : null,
      h('button', { class: 'btn secondary small', onclick: () => fileInput.click() }, icon('folder', 16), hasFile ? `Replace other file (${g.file!.name})` : 'Use another STL / OBJ for the guide'), fileInput);
    if (!result) body.push(h('button', { class: 'btn primary', disabled: !!busy, onclick: () => build(true) }, icon('check', 18), 'Make the guide'));
    if (busy) body.push(h('div', { class: 'ok-line small' }, busy));
    // Checks
    if (result) {
      const lv = result.checks.some((x) => x.level === 'stop') ? 'stop' : result.checks.some((x) => x.level === 'warn') ? 'warn' : 'ok';
      body.push(h('div', { class: `safety-card ${lv}` },
        h('div', { class: 'safety-head' }, h('span', { class: `dot ${lv}` }), h('strong', null, lv === 'ok' ? 'Guide checks clear' : lv === 'warn' ? 'Check the amber lines' : 'Fix the red lines before export')),
        ...result.checks.map((ch) => h('div', { class: `check-row ${ch.level}` }, h('span', { class: `dot ${ch.level}` }), h('div', { class: 'check-text' }, h('span', { class: 'small' }, ch.text)))),
        showNumbers ? h('p', { class: 'muted small' }, `${(result.mesh.indices.length / 3).toLocaleString()} triangles · ${(result.volume / 1000).toFixed(2)} ml of resin · ${result.cell.toFixed(2)} mm detail`) : null));
    }
    // Sleeves
    body.push(h('h3', null, 'Sleeves'),
      imps.length > 1 ? h('div', { class: 'segmented small', role: 'group', 'aria-label': 'Implant' }, imps.map((im) => h('button', { class: selSleeve === im.id ? 'on' : '', onclick: () => { selSleeve = im.id; updatePanel(); } }, String(im.fdi)))) : null);
    const sl = g.sleeves.find((x) => x.implant === selSleeve) ?? g.sleeves[0];
    if (sl) body.push(sleeveBox(sl));
    if (imps.length > 1 && sl) body.push(h('button', { class: 'chip small', onclick: () => { for (const o of g.sleeves) if (o !== sl) Object.assign(o, { ...sl, implant: o.implant }); changed(); } }, 'Use these sleeve settings for all'));
    // Shape
    body.push(h('h3', null, 'Guide shape'), h('div', { class: 'tune' },
      row('Reach over the teeth', `${g.reach} mm`, () => { g.reach = Math.max(8, g.reach - 2); }, () => { g.reach = Math.min(40, g.reach + 2); }, 'Smaller', 'Larger'),
      row('Edge down the teeth', `${g.edge.toFixed(1)} mm`, () => { g.edge = Math.max(2, +(g.edge - 0.5).toFixed(1)); }, () => { g.edge = Math.min(10, +(g.edge + 0.5).toFixed(1)); }, 'Higher', 'Lower'),
      row('Wall thickness', `${g.thickness.toFixed(1)} mm`, () => { g.thickness = Math.max(1.2, +(g.thickness - 0.2).toFixed(1)); }, () => { g.thickness = Math.min(4, +(g.thickness + 0.2).toFixed(1)); }),
      row('Fit gap to the teeth', `${g.gap.toFixed(2)} mm`, () => { g.gap = Math.max(0, +(g.gap - 0.02).toFixed(2)); }, () => { g.gap = Math.min(0.4, +(g.gap + 0.02).toFixed(2)); }, 'Tighter', 'Looser')),
      h('div', { class: 'row-btns' },
        h('button', { class: `chip${tap === 'area-add' ? ' on' : ''}`, onclick: () => { tap = tap === 'area-add' ? 'idle' : 'area-add'; updatePanel(); schedule(); } }, tap === 'area-add' ? 'Done' : 'Add area'),
        h('button', { class: `chip${tap === 'area-remove' ? ' on' : ''}`, onclick: () => { tap = tap === 'area-remove' ? 'idle' : 'area-remove'; updatePanel(); schedule(); } }, tap === 'area-remove' ? 'Done' : 'Take area away'),
        g.stamps.length ? h('button', { class: 'chip', onclick: () => { g.stamps = []; changed(); } }, 'Undo area changes') : null),
      doctor ? h('div', { class: 'segmented small', role: 'group', 'aria-label': 'Detail' },
        h('button', { class: g.cell >= 0.24 ? 'on' : '', onclick: () => { g.cell = 0.25; changed(); } }, 'Normal detail'),
        h('button', { class: g.cell < 0.24 ? 'on' : '', onclick: () => { g.cell = 0.18; changed(); } }, 'Fine (slower)')) : null);
    // Path of insertion
    const Z = insertionOf(g, gImplants());
    const fr = guideFrame(Z);
    const im0 = imps[0];
    const tiltBy = (axis: Vec3, deg: number) => { g.insertion = rot(Z, axis, (deg * Math.PI) / 180); };
    body.push(h('h3', null, 'Path of insertion'), h('div', { class: 'tune' },
      row('Tilt cheek / tongue', '', () => tiltBy(im0?.md ?? fr.X, -3), () => tiltBy(im0?.md ?? fr.X, 3), 'Tongue', 'Cheek'),
      row('Tilt front / back', '', () => tiltBy(im0?.bl ?? fr.Y, 3), () => tiltBy(im0?.bl ?? fr.Y, -3), 'Front', 'Back')),
      h('p', { class: 'muted small' }, g.insertion ? 'Set by hand. Undercuts on this path are filled in so the guide can go on and off.' : 'Average of the implant axes. Undercuts on this path are filled in so the guide can go on and off.'),
      g.insertion ? h('button', { class: 'chip small', onclick: () => { g.insertion = undefined; changed(); } }, 'Back to automatic path') : null,
      h('button', { class: 'chip small', onclick: () => lookAlong(Z) }, 'Look down the path'));
    // Windows and bars
    body.push(h('h3', null, 'Inspection windows'),
      h('p', { class: 'tool-help' }, 'Small holes over cusp tips or incisal edges: you see the tooth touching through them when the guide is fully seated.'),
      h('div', { class: 'pair-list' }, g.windows.map((w, i) => h('div', { class: 'pair-row' }, h('span', { class: 'dot info' }), h('strong', null, `Window ${i + 1}`),
        h('span', null, showNumbers ? `Ø ${w.d.toFixed(1)} mm` : ''),
        h('button', { class: 'chip small', 'aria-label': `Window ${i + 1} smaller`, onclick: () => { w.d = Math.max(1.5, +(w.d - 0.5).toFixed(1)); changed(); } }, '−'),
        h('button', { class: 'chip small', 'aria-label': `Window ${i + 1} larger`, onclick: () => { w.d = Math.min(6, +(w.d + 0.5).toFixed(1)); changed(); } }, '+'),
        h('button', { class: 'icon-btn small', 'aria-label': `Remove window ${i + 1}`, onclick: () => { g.windows.splice(i, 1); changed(); mount(); } }, icon('trash', 16))))),
      h('button', { class: `btn secondary small${tap === 'window' ? ' on' : ''}`, onclick: () => { tap = tap === 'window' ? 'idle' : 'window'; updatePanel(); schedule(); } }, icon('plus', 16), tap === 'window' ? 'Tap a tooth… (cancel)' : 'Add a window'));
    body.push(h('h3', null, 'Support bars'),
      h('p', { class: 'tool-help' }, 'Bars stiffen a long or free-end guide so it does not flex: across the arch or to teeth on the other side.'),
      h('div', { class: 'pair-list' }, g.rods.map((r, i) => h('div', { class: 'pair-row' }, h('span', { class: 'dot info' }), h('strong', null, `Bar ${i + 1}`),
        h('span', null, showNumbers ? `Ø ${r.d.toFixed(1)} mm` : ''),
        h('button', { class: 'chip small', 'aria-label': `Bar ${i + 1} thinner`, onclick: () => { r.d = Math.max(1.5, +(r.d - 0.5).toFixed(1)); changed(); } }, '−'),
        h('button', { class: 'chip small', 'aria-label': `Bar ${i + 1} thicker`, onclick: () => { r.d = Math.min(5, +(r.d + 0.5).toFixed(1)); changed(); } }, '+'),
        h('button', { class: 'icon-btn small', 'aria-label': `Remove bar ${i + 1}`, onclick: () => { g.rods.splice(i, 1); changed(); mount(); } }, icon('trash', 16))))),
      h('button', { class: `btn secondary small${tap.startsWith('rod') ? ' on' : ''}`, onclick: () => { tap = tap.startsWith('rod') ? 'idle' : 'rod-a'; rodA = null; updatePanel(); schedule(); hero?.invalidate(); } }, icon('plus', 16), tap === 'rod-a' ? 'Tap the start… (cancel)' : tap === 'rod-b' ? 'Tap the end… (cancel)' : 'Add a bar'));
    // Show
    body.push(h('h3', null, 'Show'), h('div', { class: 'nudge' },
      h('button', { class: `chip${showGuide ? ' on' : ''}`, onclick: () => { showGuide = !showGuide; hero?.invalidate(); schedule(); updatePanel(); } }, 'Guide'),
      h('button', { class: `chip${showScan ? ' on' : ''}`, onclick: () => { showScan = !showScan; hero?.invalidate(); schedule(); updatePanel(); } }, 'Scan'),
      h('button', { class: `chip${showImplants ? ' on' : ''}`, onclick: () => { showImplants = !showImplants; hero?.invalidate(); schedule(); updatePanel(); } }, 'Implants')));
    // Approve and export
    body.push(approveBox());
    body.push(h('p', { class: 'plan-notice small' }, 'A printed guide is a surgical device. Check its fit on a printed model before any patient use.'));
    panel.replaceChildren(h('h2', null, 'Surgical guide'), ...(body.filter(Boolean) as HTMLElement[]),
      message ? h('div', { class: /not|empty|could not|does not|No scan/i.test(message) ? 'warn-line' : 'ok-line small' }, message) : h('span'));
  }
  function approveBox(): HTMLElement {
    const levels = implantLevels();
    const red = levels.filter((x) => x.lv === 'stop');
    const guideRed = result?.checks.filter((x) => x.level === 'stop') ?? [];
    const k = key();
    const fresh = !!result && resultKey === k;
    const approved = g.approved && g.approved.key === k;
    const box = h('div', { class: `approve-box${approved ? ' ok' : ''}` }, h('h3', null, 'Approve and export'));
    if (red.length) box.append(h('div', { class: 'warn-line' }, `Implant ${red.map((x) => x.im.fdi).join(', ')} still has a red safety line. Fix it or keep it with a reason in Plan implant.`));
    if (guideRed.length) box.append(h('div', { class: 'warn-line' }, 'Fix the red guide checks first.'));
    if (!fresh) box.append(h('p', { class: 'muted small' }, result ? 'Settings changed: the guide is being made again.' : 'Make the guide first.'));
    if (approved) {
      box.append(h('div', { class: 'ok-line small' }, icon('check', 16), `Approved by ${g.approved!.by}, ${new Date(g.approved!.at).toLocaleString()}`),
        h('div', { class: 'row-btns' },
          h('button', { class: 'btn primary', disabled: !fresh, onclick: () => doExport('save') }, icon('next', 16), 'Save guide STL'),
          h('button', { class: 'btn secondary', disabled: !fresh, onclick: () => doExport('share') }, 'Share…')),
        h('button', { class: 'chip small', onclick: () => { g.approved = undefined; save(); updatePanel(); } }, 'Withdraw approval'));
    } else if (s.mode !== 'patient') {
      const can = fresh && !red.length && !guideRed.length;
      const name = h('input', { type: 'text', value: approveName, placeholder: 'Clinician name', 'aria-label': 'Clinician name', oninput: (e: Event) => { approveName = (e.target as HTMLInputElement).value; } }) as HTMLInputElement;
      const tick = h('input', { type: 'checkbox', checked: approveTick, onchange: (e: Event) => { approveTick = (e.target as HTMLInputElement).checked; } }) as HTMLInputElement;
      box.append(
        h('label', { class: 'check-line small' }, tick, 'I have checked every implant on the slices and the guide on the scan. This is a planning aid: I take clinical responsibility for the plan.'),
        h('label', { class: 'field' }, h('span', null, 'Approved by'), name),
        h('button', { class: 'btn primary', disabled: !can, onclick: () => {
          if (!approveTick || approveName.trim().length < 2) { message = 'Tick the box and write your name to approve.'; updatePanel(); return; }
          g.approved = { by: approveName.trim(), at: new Date().toISOString(), key: k };
          message = 'Approved. The guide can be exported.'; save(); updatePanel();
        } }, icon('lock', 16), 'Approve the plan'));
    }
    return box;
  }
  async function doExport(how: 'save' | 'share') {
    const b = base();
    if (!result || !b) return;
    const scanMesh = toScanCoords(result.mesh, b.fit);
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const name = `guide-${imps.map((x) => x.fdi).join('-')}-${day}.stl`;
    try { message = await exportFile(name, 'model/stl', writeStl(scanMesh, `Surgical guide ${imps.map((x) => x.fdi).join(' ')} (scan coordinates, mm)`), how); }
    catch (e) { message = /cancel/i.test(String(e)) ? 'Export cancelled.' : `Could not export: ${e instanceof Error ? e.message : e}`; }
    updatePanel();
  }

  const el = h('div', { class: 'viewer guided' }, h('div', { class: 'viewer-main' }, heroArea), panel);
  const off = onScansChanged(() => { mount(); updatePanel(); });
  mount(); updatePanel();
  loadBases().then(() => { if (base() && imps.length) build(true); });
  return {
    el,
    refresh() { hero?.invalidate(); schedule(); },
    dispose() { cancelAnimationFrame(raf); clearTimeout(timer); worker?.terminate(); off(); hero?.dispose(); thumb?.dispose(); },
  };
}
