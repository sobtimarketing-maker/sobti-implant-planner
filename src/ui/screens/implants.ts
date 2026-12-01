// Step 6: Plan implant (crown-down). Each crown gets an implant along its long
// axis, platform just under the bone crest, sized to the bone and kept clear
// of the nerve and sinus. The doctor checks it on slices cut through the
// implant (cheek-tongue, front-back, across) and in 3D, moves, tilts and
// resizes it, and the safety card updates live. Red findings can only be
// kept with a written reason (CLAUDE.md rule 5).
//
// Slice frames (world LPS mm): every slice is cut through the selected
// implant's axis. "Cheek-tongue" has bl to the right and down-the-jaw down;
// "front-back" has md (mesial → distal) to the right. "Across" is square to
// the axis, halfway down the implant. Image px = mm / PX from the slice origin.
import type { AppState } from '../../app/state';
import type { CaseRecord } from '../../core/case/model';
import { newId, toothName } from '../../core/case/model';
import type { Vec3, Volume } from '../../core/volume/volume';
import type { TriMesh } from '../../core/mesh/mesh';
import { planeSegments, rayMesh } from '../../core/mesh/raycast';
import { buildUnit, BuiltCrown, CrownSpan, isUpper } from '../../core/crown/crown';
import {
  accessLine, apexOf, apicalFor, crownAxis, DIAMETERS, implantMesh, LENGTHS, longestSafe, moveImplant, PlannedImplant, proposeImplant, radiusAt, reframe, tiltImplant, vec,
} from '../../core/implant/implant';
import {
  airAlong, buildScene, Check, checkImplant, DEFAULT_RULES, loadRules, nerveDistance, SafetyRules, SafetyScene, saveRules, worst,
} from '../../core/implant/safety';
import { unpackMask } from '../../core/segment/regionGrow';
import { surfaceNets } from '../../core/segment/surfaceNets';
import { autoWindow } from '../../render/mpr';
import { contains, samplePlane } from '../../render/oblique';
import { getEngine, SceneSurface } from '../../render/vr/engine';
import { tubeMesh } from '../../render/vr/shapes';
import { nerveTube } from '../../core/anatomy/nerve';
import { h, icon } from '../dom';
import { ImageCanvas, ImageSource, OVERLAY_COLORS } from '../imageCanvas';
import { View3D } from '../view3d';
import { onScansChanged, scanMeshes } from '../scanCache';
import type { RoiControl } from './viewer';

type Hero = 'bl' | 'md' | 'across' | '3d';
export interface ImplantsHandle { el: HTMLElement; dispose(): void; refresh(): void }

const { add, sub, mul, dot, cross, norm } = vec;
const PX = 0.12, SIZE = 36;
const LEVEL_COLOR = { ok: '#2BB673', warn: '#F0A830', stop: '#E5484D', info: '#7FB2FF' } as const;
const HERO_LABEL: Record<Hero, string> = { bl: 'Cheek–tongue', md: 'Front–back', across: 'Across', '3d': '3D' };

interface Frame { origin: Vec3; u: Vec3; v: Vec3; n: Vec3 }
type Img = ImageSource & Frame;

export function renderImplants(s: AppState, c: CaseRecord, onChange: () => void, roi: RoiControl): ImplantsHandle {
  const v = s.volume!;
  const vols = (): Volume[] => { const r = roi.volume(); return r ? [r, v] : [v]; };
  const imps = (c.implants ??= []);
  const spans = (): CrownSpan[] => c.prosthetic?.spans ?? [];
  const meshes = scanMeshes(c.id);
  const showNumbers = s.mode !== 'patient';
  const doctor = s.mode === 'doctor';
  const win = c.view?.ww ? { wc: c.view.wc, ww: c.view.ww } : autoWindow(v);
  let rules: SafetyRules = loadRules();
  let selId: string | null = imps[0]?.id ?? null;
  let hero: Hero = 'bl';
  let showCrowns = true, showScans = true, showTeeth = false, showZones = true, showCt = false;
  let message = '';
  let acceptFor: string | null = null;
  const save = () => onChange();
  const sel = () => imps.find((x) => x.id === selId) ?? null;

  // ---------- anatomy for the checks (built once per anatomy change)
  let sceneKey = '';
  let scene: SafetyScene | null = null;
  const toothMesh = new Map<string, TriMesh>();
  function safetyScene(): SafetyScene {
    const key = JSON.stringify([c.anatomy.nerves, c.anatomy.teeth.map((t) => [t.id, t.mask.bits.length, t.volumeMm3])]);
    if (key !== sceneKey || !scene) {
      sceneKey = key;
      scene = buildScene(vols(), c.anatomy.nerves, c.anatomy.teeth);
      toothMesh.clear();
    }
    scene.vols = vols();
    return scene;
  }
  const toothSurf = (t: CaseRecord['anatomy']['teeth'][number]) => {
    let m = toothMesh.get(t.id);
    if (!m) { m = surfaceNets(unpackMask(t.mask)); toothMesh.set(t.id, m); }
    return m;
  };

  // ---------- crowns (display only, so no bite grinding)
  const crownCache = new Map<string, BuiltCrown>();
  function crownOf(sp: CrownSpan, i: number): BuiltCrown {
    const u = sp.units[i];
    const key = `${sp.id}:${i}:${[u.fdi, u.md, u.bl, u.height, u.turn, u.shiftM, u.shiftB, ...u.origin].map((x) => (+x).toFixed(3)).join(',')}:${sp.library}:${sp.shade}`;
    let b = crownCache.get(key);
    if (!b) { b = buildUnit({ ...sp, adapt: false }, u, null); crownCache.set(key, b); }
    return b;
  }
  const crownFor = (imp: PlannedImplant) => {
    if (!imp.crown) return null;
    const sp = spans().find((x) => x.id === imp.crown!.span);
    const u = sp?.units[imp.crown.unit];
    return sp && u ? { sp, u, axis: crownAxis(sp, u) } : null;
  };

  // ---------- checks
  const checks = new Map<string, { key: string; list: Check[] }>();
  const impKey = (imp: PlannedImplant) => JSON.stringify([imp.platform, imp.axis, imp.cervicalD, imp.apicalD, imp.length, imp.accepted, rules, sceneKey]);
  function checksOf(imp: PlannedImplant): Check[] {
    const sc = safetyScene();
    // Depends on the other implants too.
    const key = impKey(imp) + imps.map((o) => o.id === imp.id ? '' : impKey(o)).join('|');
    let e = checks.get(imp.id);
    if (!e || e.key !== key) { e = { key, list: checkImplant(imp, imps, sc, rules, crownFor(imp)?.axis.axis) }; checks.set(imp.id, e); }
    return e.list;
  }
  const proposeInput = () => {
    const sc = safetyScene();
    return {
      vols: vols(), boneHU: rules.boneHU, upper: false, nerveMargin: rules.nerve, sinusMargin: rules.sinus, drillExtra: rules.drillExtra,
      nerveDist: (p: Vec3) => nerveDistance(sc, p).d,
      airAlong: (p: Vec3, d: Vec3, m: number) => airAlong(vols(), p, d, m),
    };
  };
  function pontics(): Set<number> { return new Set(c.plan.sites.filter((x) => x.treatment === 'bridge-pontic').map((x) => x.fdi)); }
  function placeAll() {
    const skip = pontics();
    let n = 0;
    for (const sp of spans()) sp.units.forEach((u, i) => {
      if (skip.has(u.fdi) || imps.some((x) => x.crown?.span === sp.id && x.crown.unit === i)) return;
      const inp = { ...proposeInput(), upper: isUpper(u.fdi) };
      const imp = proposeImplant(newId(), u.fdi, sp, i, inp);
      imps.push(imp); n++;
      if (!selId) selId = imp.id;
    });
    if (n) selId = imps[imps.length - n].id;
    message = n ? `${n} implant${n > 1 ? 's' : ''} placed under the crown${n > 1 ? 's' : ''}. Check each one on the slices.` : 'Every crown already has an implant.';
    if (skip.size && n) message += ` Teeth planned as bridge pontics (${[...skip].join(', ')}) were left without one.`;
    save(); requestRoi(); mount(); updatePanel();
  }
  function backToCrown(imp: PlannedImplant) {
    const cr = crownFor(imp);
    if (!cr) return;
    const p = proposeImplant(imp.id, imp.fdi, cr.sp, imp.crown!.unit, { ...proposeInput(), upper: isUpper(imp.fdi) });
    imp.platform = p.platform; imp.axis = p.axis; imp.md = p.md; imp.bl = p.bl;
    message = 'Placed again on the crown axis, centred in the ridge, under the bone crest. Size kept.';
  }
  function suggestSize(imp: PlannedImplant) {
    const cr = crownFor(imp);
    const inp = { ...proposeInput(), upper: isUpper(imp.fdi) };
    if (cr) { const p = proposeImplant(imp.id, imp.fdi, cr.sp, imp.crown!.unit, inp); imp.cervicalD = p.cervicalD; imp.shape = p.shape; imp.apicalD = apicalFor(imp.shape, imp.cervicalD); }
    imp.length = longestSafe(imp, inp);
    message = `Suggested: Ø ${imp.cervicalD} × ${imp.length} mm for this bone.`;
  }
  function requestRoi() {
    const imp = sel();
    if (!imp || !roi.canLoad()) return;
    const mid = add(imp.platform, mul(imp.axis, imp.length / 2));
    const r = roi.volume();
    if (!r || !contains(r, mid, 8)) roi.request(mid);
  }

  // ---------- slices through the selected implant
  function frameFor(kind: Hero, imp: PlannedImplant): Frame {
    const down = isUpper(imp.fdi) ? mul(imp.axis, -1) : imp.axis; // image down = towards the chin
    const centre = add(imp.platform, mul(imp.axis, imp.length / 2 - 4));
    let u: Vec3, vv: Vec3;
    if (kind === 'md') { u = imp.md; vv = down; }
    else if (kind === 'across') {
      const c2 = add(imp.platform, mul(imp.axis, imp.length / 2));
      u = imp.md; vv = isUpper(imp.fdi) ? mul(imp.bl, -1) : imp.bl;
      return { origin: sub(c2, add(mul(u, SIZE / 2), mul(vv, SIZE / 2))), u, v: vv, n: norm(cross(u, vv)) };
    } else { u = imp.bl; vv = down; }
    return { origin: sub(centre, add(mul(u, SIZE / 2), mul(vv, SIZE / 2))), u, v: vv, n: norm(cross(u, vv)) };
  }
  function sliceImage(f: Frame): Img {
    const n = Math.round(SIZE / PX);
    const data = new Int16Array(n * n);
    samplePlane(vols(), f.origin, f.u, f.v, PX, n, n, data, true);
    return { w: n, h: n, pxW: PX, pxH: PX, data, ...f };
  }
  const toImg = (f: Frame, p: Vec3): [number, number] => { const d = sub(p, f.origin); return [dot(d, f.u) / PX, dot(d, f.v) / PX]; };
  const fromImg = (f: Frame, x: number, y: number): Vec3 => add(f.origin, add(mul(f.u, x * PX), mul(f.v, y * PX)));
  const planeDist = (f: Frame, p: Vec3) => dot(sub(p, f.origin), f.n);

  type Ctx = CanvasRenderingContext2D;
  type Map2 = (x: number, y: number) => [number, number];
  function drawSegs(ctx: Ctx, map: Map2, f: Frame, segs: number[], color: string, width: number) {
    if (!segs.length) return;
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.beginPath();
    for (let i = 0; i < segs.length; i += 6) {
      const a = toImg(f, [segs[i], segs[i + 1], segs[i + 2]]), b = toImg(f, [segs[i + 3], segs[i + 4], segs[i + 5]]);
      const [ax, ay] = map(a[0], a[1]), [bx, by] = map(b[0], b[1]);
      ctx.moveTo(ax, ay); ctx.lineTo(bx, by);
    }
    ctx.stroke();
  }
  function label(ctx: Ctx, x: number, y: number, text: string, color: string, dpr: number) {
    ctx.font = `600 ${12 * dpr}px Inter, sans-serif`;
    const w = ctx.measureText(text).width + 10 * dpr, hgt = 18 * dpr;
    ctx.fillStyle = 'rgba(14,42,87,.85)'; ctx.fillRect(x - w / 2, y - hgt / 2, w, hgt);
    ctx.fillStyle = color; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(text, x, y);
    ctx.textBaseline = 'alphabetic';
  }
  /** Implant outline in a plane that holds (or nearly holds) its axis. */
  function drawImplant(ctx: Ctx, map: Map2, f: Frame, imp: PlannedImplant, color: string, dpr: number, selected: boolean) {
    const sideDir = norm(cross(f.n, imp.axis));
    const left: [number, number][] = [], right: [number, number][] = [];
    for (let t = 0; t <= imp.length + 1e-6; t += 0.25) {
      const cc = add(imp.platform, mul(imp.axis, t)), r = radiusAt(imp, t);
      left.push(map(...toImg(f, add(cc, mul(sideDir, -r))))); right.push(map(...toImg(f, add(cc, mul(sideDir, r)))));
    }
    ctx.beginPath();
    left.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    for (let i = right.length - 1; i >= 0; i--) ctx.lineTo(...right[i]);
    ctx.closePath();
    ctx.fillStyle = selected ? 'rgba(200,206,216,.55)' : 'rgba(200,206,216,.35)'; ctx.fill();
    ctx.strokeStyle = color; ctx.lineWidth = (selected ? 2.2 : 1.4) * dpr; ctx.stroke();
    // Thread marks.
    ctx.lineWidth = 0.8 * dpr; ctx.strokeStyle = 'rgba(90,100,115,.7)'; ctx.beginPath();
    for (let i = 4; i < left.length - 2; i += 3) { ctx.moveTo(...left[i]); ctx.lineTo(...right[i]); }
    ctx.stroke();
    // Drill extension (dashed) and screw-access line up through the crown.
    const apex = apexOf(imp), tip = add(apex, mul(imp.axis, rules.drillExtra));
    ctx.setLineDash([4 * dpr, 3 * dpr]); ctx.strokeStyle = color; ctx.lineWidth = 1.5 * dpr; ctx.beginPath();
    ctx.moveTo(...map(...toImg(f, apex))); ctx.lineTo(...map(...toImg(f, tip)));
    if (selected) { const [a, b] = accessLine(imp); ctx.moveTo(...map(...toImg(f, imp.platform))); ctx.lineTo(...map(...toImg(f, b))); void a; }
    ctx.stroke(); ctx.setLineDash([]);
    if (selected) {
      // Grip for tilting at the apex.
      const [ax, ay] = map(...toImg(f, apex));
      ctx.fillStyle = '#FBAE49'; ctx.beginPath(); ctx.arc(ax, ay, 6 * dpr, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = '#0E2A57'; ctx.lineWidth = 1.5 * dpr; ctx.stroke();
    }
  }
  function drawSlice(ctx: Ctx, map: Map2, f: Frame, compact: boolean, dpr: number) {
    const lw = (compact ? 1 : 1.6) * dpr;
    const sp = spans();
    // Mouth scans
    if (showScans && c.scans?.m) for (const [arch, ms] of meshes) drawSegs(ctx, map, f, planeSegments(ms.display, c.scans.m, f.origin, f.n), arch === c.scans.treating ? '#FF5FC8' : '#7FD4FF', lw);
    // Teeth
    if (showTeeth) c.anatomy.teeth.forEach((t, i) => { const col = OVERLAY_COLORS[(i % 7) + 1]; drawSegs(ctx, map, f, planeSegments(toothSurf(t), null, f.origin, f.n), `rgb(${col.join(',')})`, lw); });
    // Crowns
    if (showCrowns) for (const s2 of sp) s2.units.forEach((_, i) => drawSegs(ctx, map, f, planeSegments(crownOf(s2, i).mesh, null, f.origin, f.n), '#F4EBDD', lw));
    // Nerve: canal where it crosses the slice, and the safety zone around it.
    const scn = safetyScene();
    for (const tube of scn.nerve) for (const q of tube) {
      const d = Math.abs(planeDist(f, q.p));
      const zone = q.r + rules.nerve;
      if (d > zone) continue;
      const [x, y] = map(...toImg(f, q.p));
      const k = map(1, 0)[0] - map(0, 0)[0];
      if (showZones) { ctx.fillStyle = 'rgba(240,168,48,.10)'; ctx.beginPath(); ctx.arc(x, y, (Math.sqrt(zone * zone - d * d) / PX) * k, 0, Math.PI * 2); ctx.fill(); }
      if (d < q.r) { ctx.fillStyle = 'rgba(229,72,77,.55)'; ctx.beginPath(); ctx.arc(x, y, (Math.sqrt(q.r * q.r - d * d) / PX) * k, 0, Math.PI * 2); ctx.fill(); }
    }
    for (const fo of scn.foramina) if (Math.abs(planeDist(f, fo)) < 2.5) { const [x, y] = map(...toImg(f, fo)); ctx.strokeStyle = '#FBAE49'; ctx.lineWidth = 2 * dpr; ctx.beginPath(); ctx.arc(x, y, 7 * dpr, 0, Math.PI * 2); ctx.stroke(); }
    // Implants
    const s0 = sel();
    for (const imp of imps) {
      if (imp.id !== s0?.id) {
        // Others: their cut outline.
        drawSegs(ctx, map, f, planeSegments(implantMesh(imp, 16), null, f.origin, f.n), LEVEL_COLOR[worst(checksOf(imp))], lw);
        continue;
      }
      const lv = worst(checksOf(imp));
      if (Math.abs(dot(f.n, imp.axis)) < 0.3) drawImplant(ctx, map, f, imp, LEVEL_COLOR[lv], dpr, true);
      else {
        // Across: a ring where the implant crosses this slice.
        const t = dot(sub(f.origin, imp.platform), f.n) / (dot(imp.axis, f.n) || 1);
        const cc = add(imp.platform, mul(imp.axis, t));
        const [x, y] = map(...toImg(f, cc)); const k = map(1, 0)[0] - map(0, 0)[0];
        ctx.strokeStyle = LEVEL_COLOR[lv]; ctx.lineWidth = 2 * dpr; ctx.fillStyle = 'rgba(200,206,216,.45)';
        ctx.beginPath(); ctx.arc(x, y, (radiusAt(imp, Math.max(0, Math.min(imp.length, t))) / PX) * k, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      }
      // Closest-point lines with values (full view only).
      if (!compact && showNumbers) for (const ch of checksOf(imp)) {
        if (!ch.at || !ch.to || ch.value === null || ch.unit !== 'mm' || ch.level === 'info') continue;
        if (ch.id === 'tooth' && ch.level === 'ok') continue;
        if (Math.abs(planeDist(f, ch.at)) > 3 && Math.abs(planeDist(f, ch.to)) > 3) continue;
        const a = map(...toImg(f, ch.at)), b = map(...toImg(f, ch.to));
        const col = LEVEL_COLOR[ch.level === 'stop' && ch.accepted ? 'warn' : ch.level];
        ctx.strokeStyle = col; ctx.lineWidth = 1.5 * dpr; ctx.beginPath(); ctx.moveTo(...a); ctx.lineTo(...b); ctx.stroke();
        const short = ch.id === 'nerve' ? 'Nerve' : ch.id === 'sinus' ? 'Sinus' : ch.id === 'tooth' ? 'Tooth' : ch.id === 'implant' ? 'Implant' : ch.id === 'foramen' ? 'Foramen' : ch.id === 'wall-cheek' ? 'Cheek' : 'Tongue';
        // Put the label beside the line, away from the implant.
        const side = Math.sign(b[0] - a[0]) || (ch.id === 'wall-tongue' ? -1 : 1);
        const lx = (a[0] + b[0]) / 2 + side * 44 * dpr, ly = (a[1] + b[1]) / 2 + (ch.id.startsWith('wall') ? -14 * dpr : 0);
        label(ctx, lx, ly, `${short} ${ch.value.toFixed(1)}`, col, dpr);
      }
    }
  }

  // ---------- views
  const views: { draw(): void; dispose(): void; invalidate(): void }[] = [];
  const sliceViews: { kind: Hero; view: ImageCanvas; img: Img; compact: boolean }[] = [];
  const heroArea = h('div', { class: 'hero' });
  const thumbRow = h('div', { class: 'thumbs four' });
  let drag: null | { mode: 'move' | 'tilt'; last: Vec3; f: Frame } = null;

  function makeSlice(kind: Exclude<Hero, '3d'>, compact: boolean): ImageCanvas {
    const imp = sel()!;
    const entry = { kind, view: null as unknown as ImageCanvas, img: sliceImage(frameFor(kind, imp)), compact };
    const letters = (): [string, string, string, string] => kind === 'bl' ? ['Tongue', 'Cheek', '', ''] : kind === 'md' ? ['Front', 'Back', '', ''] : ['Front', 'Back', isUpper(imp.fdi) ? 'Cheek' : 'Tongue', isUpper(imp.fdi) ? 'Tongue' : 'Cheek'];
    entry.view = new ImageCanvas({
      label: `${HERO_LABEL[kind]} slice through the implant`, window: () => win, compact, letters: compact ? undefined : letters,
      draw: (ctx, map, _k, dpr) => drawSlice(ctx, map, drag?.f ?? entry.img, compact, dpr),
      onDrag: compact || kind === 'across' ? undefined : (phase, x, y) => {
        const cur = sel();
        if (!cur) return false;
        const f = drag?.f ?? entry.img;
        const p = fromImg(f, x, y);
        if (phase === 'start') {
          const apex = apexOf(cur);
          const [ax, ay] = toImg(f, apex);
          const near = Math.hypot(ax - x, ay - y) * PX;
          const t = dot(sub(p, cur.platform), cur.axis);
          const off = Math.hypot(...(sub(sub(p, cur.platform), mul(cur.axis, t)) as [number, number, number]));
          if (near < 2.2) drag = { mode: 'tilt', last: p, f: { origin: f.origin, u: f.u, v: f.v, n: f.n } };
          else if (t > -1.5 && t < cur.length + 1 && off < radiusAt(cur, Math.max(0, t)) + 1.5) drag = { mode: 'move', last: p, f: { origin: f.origin, u: f.u, v: f.v, n: f.n } };
          else return false;
          return true;
        }
        if (!drag) return false;
        if (phase === 'move') {
          if (drag.mode === 'move') { cur.platform = add(cur.platform, sub(p, drag.last)); drag.last = p; }
          else {
            const dir = norm(sub(p, cur.platform));
            if (dot(dir, cur.axis) > 0.3) { cur.axis = dir; reframe(cur); }
          }
          checks.delete(cur.id);
          for (const e of sliceViews) e.view.invalidate();
          schedule(); updatePanel();
        } else {
          drag = null; save(); refreshSlices(); updatePanel();
        }
        return true;
      },
      onScroll: undefined,
      onDoubleTap: compact ? undefined : () => { hero = '3d'; mount(); updatePanel(); },
    });
    entry.view.setImage(entry.img);
    sliceViews.push(entry);
    views.push(entry.view);
    return entry.view;
  }
  function refreshSlices() {
    const imp = sel();
    if (!imp) return;
    for (const e of sliceViews) { e.img = sliceImage(frameFor(e.kind, imp)); e.view.setImage(e.img); }
    views.forEach((x) => x.invalidate());
    schedule();
  }

  // 3D
  const meshCache = new Map<string, TriMesh>();
  const memo = (key: string, f: () => TriMesh) => () => { let m = meshCache.get(key); if (!m) { m = f(); meshCache.set(key, m); } return m; };
  function surfaces(): SceneSurface[] {
    const out: SceneSurface[] = [];
    if (showScans && c.scans?.m) for (const [arch, ms] of meshes) {
      if (arch !== c.scans.treating) continue;
      out.push({ key: `scan:${c.id}:${arch}:${ms.display.indices.length}`, color: arch === c.scans.treating ? [0.9, 0.72, 0.74] : [0.66, 0.78, 0.92], mesh: () => ms.display, model: c.scans.m });
    }
    if (showTeeth) c.anatomy.teeth.forEach((t, i) => { const key = `tooth:${t.id}:${t.mask.bits.length}`; out.push({ key, color: OVERLAY_COLORS[(i % 7) + 1].map((x) => x / 255) as [number, number, number], mesh: () => toothSurf(t) }); });
    for (const n of c.anatomy.nerves) {
      if (n.points.length < 2) continue;
      const key = `nerve:${n.id}:${n.points.map((q) => q.p.map((x) => x.toFixed(2)).join(',') + q.r).join(';')}`;
      out.push({ key, color: [0.9, 0.28, 0.3], mesh: memo(key, () => tubeMesh(nerveTube(n))) });
    }
    if (showCrowns) for (const sp of spans()) sp.units.forEach((_, i) => {
      const b = crownOf(sp, i);
      out.push({ key: `icrown:${sp.id}:${i}:${b.mesh.positions.length}:${b.mesh.positions[0].toFixed(3)}`, color: [1, 1, 1], mesh: () => b.mesh, vertexColors: true, material: 'enamel' });
    });
    const s0 = sel();
    for (const imp of imps) {
      const key = `implant:${imp.id}:${[...imp.platform, ...imp.axis, imp.cervicalD, imp.apicalD, imp.length].map((x) => x.toFixed(3)).join(',')}`;
      const lv = worst(checksOf(imp));
      const col: [number, number, number] = imp.id === s0?.id ? (lv === 'stop' ? [0.95, 0.55, 0.55] : lv === 'warn' ? [0.95, 0.8, 0.5] : [0.78, 0.82, 0.88]) : [0.62, 0.65, 0.7];
      out.push({ key, color: col, mesh: memo(key, () => implantMesh(imp)) });
    }
    // Drop GPU meshes of implants that moved.
    const keep = new Set(out.map((x) => x.key));
    for (const k of meshCache.keys()) if (k.startsWith('implant:') && !keep.has(k)) meshCache.delete(k);
    const eng = getEngine();
    eng.keepMeshes(new Set([...eng.meshKeys()].filter((k) => !k.startsWith('implant:') || keep.has(k))));
    return out;
  }
  function pick3d(ro: Vec3, rd: Vec3): number {
    let best = Infinity;
    for (const imp of imps) best = Math.min(best, rayMesh(implantMesh(imp, 16), ro, rd));
    if (c.scans?.m) { const tm = meshes.get(c.scans.treating); if (tm) best = Math.min(best, rayMesh(tm.display, ro, rd, c.scans.m)); }
    return best;
  }
  function tapped3d(p: Vec3) {
    let best: { id: string; d: number } | null = null;
    for (const imp of imps) {
      const t = Math.max(-6, Math.min(imp.length, dot(sub(p, imp.platform), imp.axis)));
      const d = Math.hypot(...(sub(p, add(imp.platform, mul(imp.axis, t))) as [number, number, number]));
      if (d < 5 && (!best || d < best.d)) best = { id: imp.id, d };
    }
    if (best) { selId = best.id; requestRoi(); mount(); updatePanel(); }
  }
  function home3d(): { center: Vec3; size: number } {
    const imp = sel();
    if (imp) return { center: add(imp.platform, mul(imp.axis, imp.length / 2 - 3)), size: 34 };
    const sp = spans()[0];
    return sp ? { center: sp.units[0].origin, size: 50 } : { center: v.origin, size: 80 };
  }

  function mount() {
    views.forEach((x) => x.dispose());
    views.length = 0; sliceViews.length = 0;
    heroArea.classList.remove('is3d');
    const imp = sel();
    if (!imp) {
      heroArea.replaceChildren(h('div', { class: 'hero-empty' }, icon('tooth', 40),
        h('h3', null, spans().length ? 'Place the implants' : 'Design the crowns first'),
        h('p', { class: 'muted' }, spans().length
          ? 'Tap "Place implants under the crowns". Each implant goes along its crown\'s long axis, just under the bone crest, sized to the bone.'
          : 'Implants are planned under the crowns. Go back to "Design crowns" and place the crowns first.')));
      thumbRow.replaceChildren(); thumbRow.className = 'thumbs none';
      return;
    }
    const host3d = { base: v, volume: () => showCt, cursor: () => null, home: home3d, surfaces, pickSurface: pick3d, setCursor: tapped3d };
    if (hero === '3d') {
      const big = new View3D(host3d, { label: 'Implants in 3D', bar: false });
      views.push(big);
      heroArea.classList.add('is3d');
      heroArea.replaceChildren(big.el, h('span', { class: 'badge' }, 'Tap an implant to choose it. Drag to turn, pinch to zoom.'));
    } else {
      const big = makeSlice(hero, false);
      heroArea.replaceChildren(big.el, h('span', { class: 'badge' }, hero === 'across' ? 'Across the implant, halfway down' : `${HERO_LABEL[hero]} through implant ${imp.fdi}: drag the implant to move it, the orange dot to tilt it`));
    }
    thumbRow.className = 'thumbs four';
    const thumbs = (['bl', 'md', 'across'] as const).map((k) => {
      const tv = makeSlice(k, true);
      return h('button', { class: `thumb${hero === k ? ' active' : ''}`, 'aria-label': `Show the ${HERO_LABEL[k]} slice`, onclick: () => { hero = k; mount(); updatePanel(); } }, tv.el, h('span', { class: 'badge small' }, HERO_LABEL[k]));
    });
    const t3 = new View3D(host3d, { compact: true });
    views.push(t3);
    thumbs.push(h('button', { class: `thumb${hero === '3d' ? ' active' : ''}`, 'aria-label': 'Show 3D view', onclick: () => { hero = '3d'; mount(); updatePanel(); } }, t3.el, h('span', { class: 'badge small' }, '3D')));
    thumbRow.replaceChildren(...thumbs);
    schedule();
  }

  let raf = 0;
  function schedule() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; views.forEach((x) => x.draw()); }); }
  function changedImplant(imp: PlannedImplant) { checks.delete(imp.id); save(); refreshSlices(); updatePanel(); }

  // ---------- panel
  const panel = h('aside', { class: 'side-card card' });
  function stepRow(label: string, value: string, minus: () => void, plus: () => void, minusLabel = '−', plusLabel = '+') {
    const imp = sel()!;
    return h('div', { class: 'tune-row' },
      h('span', { class: 'tune-label' }, label),
      showNumbers ? h('span', { class: 'tune-value' }, value) : h('span'),
      h('button', { class: 'chip', 'aria-label': `${label} ${minusLabel}`, onclick: () => { minus(); changedImplant(imp); } }, minusLabel),
      h('button', { class: 'chip', 'aria-label': `${label} ${plusLabel}`, onclick: () => { plus(); changedImplant(imp); } }, plusLabel));
  }
  const nextIn = (list: number[], x: number, dir: 1 | -1) => dir > 0 ? (list.find((d) => d > x + 1e-6) ?? x) : ([...list].reverse().find((d) => d < x - 1e-6) ?? x);
  function checkRow(imp: PlannedImplant, ch: Check): HTMLElement {
    const lv = ch.level === 'stop' && ch.accepted ? 'warn' : ch.level;
    const row = h('div', { class: `check-row ${lv}` },
      h('span', { class: `dot ${lv}`, 'aria-hidden': 'true' }),
      h('div', { class: 'check-text' },
        h('strong', null, ch.label),
        h('span', { class: 'small' }, showNumbers ? ch.text : ch.level === 'ok' || ch.level === 'info' ? 'Fine' : ch.level === 'warn' ? 'Close: the doctor checks this' : 'Too close: the doctor will adjust this'),
        ch.accepted ? h('span', { class: 'small muted' }, `Accepted: “${ch.accepted}”`) : null));
    if (!doctor && s.mode === 'patient') return row;
    if (ch.level === 'stop' && !ch.accepted) {
      if (acceptFor === ch.id) {
        const input = h('input', { type: 'text', class: 'reason', placeholder: 'Reason (e.g. sinus lift planned)', 'aria-label': `Reason to keep: ${ch.label}` }) as HTMLInputElement;
        row.append(h('div', { class: 'accept-box' }, input,
          h('div', { class: 'row-btns' },
            h('button', { class: 'btn secondary small', onclick: () => { acceptFor = null; updatePanel(); } }, 'Cancel'),
            h('button', { class: 'btn primary small', onclick: () => {
              const r = input.value.trim();
              if (r.length < 3) { input.focus(); input.classList.add('bad'); return; }
              (imp.accepted ??= []).push({ check: ch.id, reason: r, at: new Date().toISOString() });
              acceptFor = null; changedImplant(imp);
            } }, 'Keep with reason'))));
        setTimeout(() => input.focus(), 0);
      } else row.append(h('button', { class: 'chip small', onclick: () => { acceptFor = ch.id; updatePanel(); } }, 'Keep anyway…'));
    } else if (ch.accepted) {
      row.append(h('button', { class: 'chip small', onclick: () => { imp.accepted = imp.accepted?.filter((a) => a.check !== ch.id); changedImplant(imp); } }, 'Undo'));
    }
    return row;
  }
  function updatePanel() {
    const body: (HTMLElement | null)[] = [];
    body.push(h('p', { class: 'muted small' }, 'Each implant sits under its crown. Check it on the slices, adjust, and clear every red line before the guide.'));
    const sp = spans();
    if (!sp.length) {
      panel.replaceChildren(h('h2', null, 'Implants'), h('p', { class: 'muted small' }, 'Design the crowns first (step 5). The implants are placed under them.'));
      return;
    }
    const free = sp.reduce((n, x) => n + x.units.filter((u, i) => !pontics().has(u.fdi) && !imps.some((m) => m.crown?.span === x.id && m.crown.unit === i)).length, 0);
    if (free) body.push(h('button', { class: 'btn primary', onclick: placeAll }, icon('plus', 18), imps.length ? `Place ${free} more under the crowns` : 'Place implants under the crowns'));
    if (imps.length) {
      body.push(h('h3', null, 'Implants'), h('div', { class: 'pair-list' }, imps.map((imp) => {
        const lv = worst(checksOf(imp));
        return h('button', { class: `pair-row unit-row${imp.id === selId ? ' on' : ''}`, onclick: () => { selId = imp.id; acceptFor = null; requestRoi(); mount(); updatePanel(); } },
          h('span', { class: `dot ${lv}`, 'aria-label': lv === 'ok' ? 'All clear' : lv === 'warn' ? 'Check' : 'Problem' }),
          h('strong', null, String(imp.fdi)),
          h('span', null, showNumbers ? `Ø ${imp.cervicalD} × ${imp.length} mm${imp.shape === 'straight' ? ' straight' : ''}` : toothName(imp.fdi)));
      })));
    }
    const imp = sel();
    if (imp) {
      const list = checksOf(imp);
      const lv = worst(list);
      body.push(h('h3', null, `Implant ${imp.fdi}: ${toothName(imp.fdi)}`),
        h('div', { class: 'segmented small view-pick quad', role: 'group', 'aria-label': 'Main view' },
          (['bl', 'md', 'across', '3d'] as Hero[]).map((k) => h('button', { class: hero === k ? 'on' : '', onclick: () => { hero = k; mount(); updatePanel(); } }, HERO_LABEL[k]))));
      body.push(h('div', { class: `safety-card ${lv}` },
        h('div', { class: 'safety-head' }, h('span', { class: `dot ${lv}` }), h('strong', null, lv === 'ok' ? 'All checks clear' : lv === 'warn' ? 'Check the amber lines' : 'Red: fix or keep with a reason')),
        ...list.map((ch) => checkRow(imp, ch))));
      // Size
      const shapeBtn = (sh: 'tapered' | 'straight', label: string) => h('button', { class: imp.shape === sh ? 'on' : '', 'aria-pressed': String(imp.shape === sh), onclick: () => { imp.shape = sh; imp.apicalD = apicalFor(sh, imp.cervicalD); changedImplant(imp); } }, label);
      body.push(h('h3', null, 'Size'),
        h('div', { class: 'segmented small', role: 'group', 'aria-label': 'Implant shape' }, shapeBtn('tapered', 'Tapered'), shapeBtn('straight', 'Straight')),
        h('div', { class: 'tune' },
          stepRow('Diameter', `${imp.cervicalD} mm`, () => { imp.cervicalD = nextIn(DIAMETERS, imp.cervicalD, -1); imp.apicalD = apicalFor(imp.shape, imp.cervicalD); }, () => { imp.cervicalD = nextIn(DIAMETERS, imp.cervicalD, 1); imp.apicalD = apicalFor(imp.shape, imp.cervicalD); }),
          stepRow('Length', `${imp.length} mm`, () => { imp.length = nextIn(LENGTHS, imp.length, -1); }, () => { imp.length = nextIn(LENGTHS, imp.length, 1); })),
        h('details', { class: 'tech' }, h('summary', null, 'Exact size (any system)'),
          h('div', { class: 'tune' },
            stepRow('Top Ø', `${imp.cervicalD.toFixed(2)} mm`, () => { imp.cervicalD = Math.max(2.5, +(imp.cervicalD - 0.05).toFixed(2)); }, () => { imp.cervicalD = Math.min(7, +(imp.cervicalD + 0.05).toFixed(2)); }),
            stepRow('Tip Ø', `${imp.apicalD.toFixed(2)} mm`, () => { imp.apicalD = Math.max(1.8, +(imp.apicalD - 0.05).toFixed(2)); }, () => { imp.apicalD = Math.min(imp.cervicalD, +(imp.apicalD + 0.05).toFixed(2)); }),
            stepRow('Length', `${imp.length.toFixed(1)} mm`, () => { imp.length = Math.max(4, +(imp.length - 0.5).toFixed(1)); }, () => { imp.length = Math.min(20, +(imp.length + 0.5).toFixed(1)); })),
          h('label', { class: 'field' }, h('span', null, 'System / note (optional)'),
            h('input', { type: 'text', value: imp.system ?? '', placeholder: 'e.g. brand and line', onchange: (e: Event) => { imp.system = (e.target as HTMLInputElement).value.trim() || undefined; save(); } }))),
        h('button', { class: 'btn secondary', onclick: () => { suggestSize(imp); changedImplant(imp); } }, icon('reset', 16), 'Suggest a size for this bone'));
      // Position
      body.push(h('h3', null, 'Position'), h('div', { class: 'tune' },
        stepRow('Cheek / tongue', '', () => moveImplant(imp, -0.2, 0, 0), () => moveImplant(imp, 0.2, 0, 0), 'Tongue', 'Cheek'),
        stepRow('Front / back', '', () => moveImplant(imp, 0, -0.2, 0), () => moveImplant(imp, 0, 0.2, 0), 'Front', 'Back'),
        stepRow('Depth', '', () => moveImplant(imp, 0, 0, -0.2), () => moveImplant(imp, 0, 0, 0.2), 'Higher', 'Deeper'),
        stepRow('Tilt cheek / tongue', '', () => tiltImplant(imp, -2, 0), () => tiltImplant(imp, 2, 0), 'Tongue', 'Cheek'),
        stepRow('Tilt front / back', '', () => tiltImplant(imp, 0, -2), () => tiltImplant(imp, 0, 2), 'Front', 'Back')),
        h('p', { class: 'muted small' }, 'Tilt moves the tip of the implant; the top stays put.'),
        h('div', { class: 'row-btns' },
          crownFor(imp) ? h('button', { class: 'btn secondary', onclick: () => { backToCrown(imp); changedImplant(imp); } }, icon('reset', 16), 'Place again under the crown') : null,
          h('button', { class: 'btn secondary', onclick: () => { const i = imps.indexOf(imp); imps.splice(i, 1); selId = imps[Math.max(0, i - 1)]?.id ?? null; checks.delete(imp.id); message = 'Implant removed.'; save(); mount(); updatePanel(); } }, icon('trash', 16), 'Remove implant')));
    }
    body.push(h('h3', null, 'Show'), h('div', { class: 'nudge' },
      h('button', { class: `chip${showCrowns ? ' on' : ''}`, onclick: () => { showCrowns = !showCrowns; refreshAll(); } }, 'Crowns'),
      h('button', { class: `chip${showScans ? ' on' : ''}`, onclick: () => { showScans = !showScans; refreshAll(); } }, 'Scans'),
      h('button', { class: `chip${showTeeth ? ' on' : ''}`, onclick: () => { showTeeth = !showTeeth; refreshAll(); } }, 'Teeth'),
      h('button', { class: `chip${showZones ? ' on' : ''}`, onclick: () => { showZones = !showZones; refreshAll(); } }, 'Nerve zone'),
      hero === '3d' ? h('button', { class: `chip${showCt ? ' on' : ''}`, onclick: () => { showCt = !showCt; refreshAll(); } }, 'CBCT') : null));
    if (roi.status()) body.push(h('p', { class: 'muted small' }, roi.status()));
    if (doctor) body.push(rulesBox());
    body.push(h('p', { class: 'plan-notice small' }, 'Planning aid only. Distances come from the CBCT and your tracing; check every implant on the slices before surgery.'));
    panel.replaceChildren(h('h2', null, 'Implants'), ...(body.filter(Boolean) as HTMLElement[]),
      message ? h('div', { class: /removed|left without/i.test(message) ? 'warn-line' : 'ok-line small' }, message) : h('span'));
  }
  function refreshAll() { meshCache.clear(); views.forEach((x) => x.invalidate()); schedule(); updatePanel(); }
  function rulesBox(): HTMLElement {
    const row = (label: string, key: keyof SafetyRules, step: number, unit: string, min = 0) => h('div', { class: 'tune-row' },
      h('span', { class: 'tune-label' }, label), h('span', { class: 'tune-value' }, `${rules[key]}${unit}`),
      h('button', { class: 'chip', 'aria-label': `${label} less`, onclick: () => { rules = { ...rules, [key]: Math.max(min, +(rules[key] - step).toFixed(2)) }; saveRules(rules); checks.clear(); refreshAll(); } }, '−'),
      h('button', { class: 'chip', 'aria-label': `${label} more`, onclick: () => { rules = { ...rules, [key]: +(rules[key] + step).toFixed(2) }; saveRules(rules); checks.clear(); refreshAll(); } }, '+'));
    return h('details', { class: 'tech' }, h('summary', null, 'Safety distances (this tablet)'),
      h('div', { class: 'tune' },
        row('Nerve: green from', 'nerve', 0.5, ' mm'), row('Nerve: red under', 'nerveStop', 0.5, ' mm'),
        row('Mental foramen', 'foramen', 0.5, ' mm'),
        row('Tooth: green from', 'tooth', 0.5, ' mm'), row('Tooth: red under', 'toothStop', 0.25, ' mm'),
        row('Implant: green from', 'implant', 0.5, ' mm'), row('Implant: red under', 'implantStop', 0.5, ' mm'),
        row('Bone wall: green from', 'wall', 0.25, ' mm'), row('Bone wall: red under', 'wallStop', 0.25, ' mm'),
        row('Sinus floor', 'sinus', 0.5, ' mm'), row('Angle to crown', 'angle', 1, '°'),
        row('Drill past the tip', 'drillExtra', 0.1, ' mm'), row('Bone from (HU)', 'boneHU', 25, '', 100)),
      h('button', { class: 'btn secondary small', onclick: () => { rules = { ...DEFAULT_RULES }; saveRules(rules); checks.clear(); refreshAll(); } }, 'Back to defaults'),
      h('p', { class: 'muted small' }, 'The drill length past the tip depends on the drill system: set it from the maker\'s chart.'));
  }

  const el = h('div', { class: 'viewer guided' }, h('div', { class: 'viewer-main' }, heroArea, thumbRow), panel);
  const off = onScansChanged(() => { mount(); updatePanel(); });
  requestRoi();
  mount();
  updatePanel();
  return {
    el,
    refresh() { checks.clear(); refreshSlices(); updatePanel(); },
    dispose() { cancelAnimationFrame(raf); off(); views.forEach((x) => x.dispose()); },
  };
}
