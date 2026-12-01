// Safety checks for planned implants. All distances in world mm (LPS).
//
// The implant is sampled as points on its surface (frustum) plus the drill tip
// (the drill goes `drillExtra` mm past the apex). Each check gives a level:
// ok (green), warn (amber) or stop (red); `info` rows carry no level change.
// A red check can be accepted by the clinician with a recorded reason.
import type { Vec3, Volume } from '../volume/volume';
import { PointGrid } from '../register/icp';
import { sampleWorld } from '../../render/oblique';
import { PlannedImplant, radiusAt, apexOf, angleDeg, vec } from './implant';
import { isUpper } from '../crown/crown';
import { nerveTube, Nerve } from '../anatomy/nerve';
import { unpackMask } from '../segment/regionGrow';
import { surfaceNets } from '../segment/surfaceNets';
import type { StoredMask } from '../case/model';

const { add, sub, mul, dot, norm } = vec;

export interface SafetyRules {
  nerve: number;        // green at or above (mm); red below nerveStop
  nerveStop: number;
  foramen: number;
  tooth: number;        // to a neighbouring root
  toothStop: number;
  implant: number;      // implant to implant
  implantStop: number;
  wall: number;         // cheek / tongue bone around the implant
  wallStop: number;
  sinus: number;        // upper jaw: to the sinus or nose floor
  angle: number;        // degrees off the crown axis before amber
  drillExtra: number;   // drill length past the apex
  boneHU: number;
}
export const DEFAULT_RULES: SafetyRules = {
  nerve: 2, nerveStop: 1, foramen: 2, tooth: 1.5, toothStop: 0.5, implant: 3, implantStop: 1.5,
  wall: 1.5, wallStop: 0.5, sinus: 1, angle: 15, drillExtra: 0.5, boneHU: 350,
};
const RULES_KEY = 'sobti.safety.rules';
export function loadRules(): SafetyRules {
  try { const s = globalThis.localStorage?.getItem(RULES_KEY); if (s) return { ...DEFAULT_RULES, ...JSON.parse(s) }; } catch { /* default */ }
  return { ...DEFAULT_RULES };
}
export function saveRules(r: SafetyRules): void {
  try { globalThis.localStorage?.setItem(RULES_KEY, JSON.stringify(r)); } catch { /* ignore */ }
}

export type Level = 'ok' | 'warn' | 'stop' | 'info';
export interface Check {
  id: string;             // stable, used for accepting: 'nerve', 'tooth', 'implant', 'wall-cheek', ...
  label: string;
  level: Level;
  value: number | null;   // mm or degrees; null = not measured
  unit: 'mm' | '°' | '';
  text: string;           // plain words for the panel
  /** Where it is closest (for a marker on the slices). */
  at?: Vec3;
  to?: Vec3;
  accepted?: string;      // reason, if a red was accepted
}

/** Prepared anatomy, built once per case change (not per drag). */
export interface SafetyScene {
  vols: Volume[];
  /** Dense centreline points with radius, for every nerve. */
  nerve: { p: Vec3; r: number }[][];
  foramina: Vec3[];
  /** Surface points of the segmented teeth (world mm), with which fdi. */
  teeth: { fdi: number; grid: PointGrid }[];
}

/** Distance from q to the nearest nerve canal wall (negative = inside) and the closest centre point. */
export function nerveDistance(scene: Pick<SafetyScene, 'nerve'>, q: Vec3): { d: number; at: Vec3 | null } {
  let best = Infinity, at: Vec3 | null = null;
  for (const t of scene.nerve) for (let i = 0; i < t.length - 1; i++) {
    const a = t[i].p, b = t[i + 1].p, ab = sub(b, a);
    const l2 = dot(ab, ab) || 1e-9;
    const f = Math.max(0, Math.min(1, dot(sub(q, a), ab) / l2));
    const c = add(a, mul(ab, f));
    const r = t[i].r + (t[i + 1].r - t[i].r) * f;
    const d = Math.hypot(q[0] - c[0], q[1] - c[1], q[2] - c[2]) - r;
    if (d < best) { best = d; at = c; }
  }
  return { d: best, at };
}

/** Surface sample of an implant (plus the drill extension past the apex). */
export function implantSamples(imp: PlannedImplant, drillExtra: number, sides = 16): { p: Vec3; t: number }[] {
  const out: { p: Vec3; t: number }[] = [];
  const L = imp.length;
  for (let t = 0; t <= L + 1e-6; t += 0.5) {
    const r = radiusAt(imp, t);
    for (let s = 0; s < sides; s++) {
      const a = (s / sides) * Math.PI * 2;
      out.push({ p: add(add(imp.platform, mul(imp.axis, t)), add(mul(imp.md, Math.cos(a) * r), mul(imp.bl, Math.sin(a) * r))), t });
    }
  }
  // Rounded apex and drill tip.
  const apex = apexOf(imp);
  out.push({ p: apex, t: L });
  out.push({ p: add(apex, mul(imp.axis, drillExtra)), t: L + drillExtra });
  return out;
}

/**
 * Bone left on one side (dir) of the implant at depth t (mm): from the implant
 * surface out to the outer edge of the bone, i.e. the last bone sample before
 * at least 1 mm of soft tissue or air. Marrow spaces inside the ridge (below
 * the bone level for a moment) do not end the wall.
 */
export function wallAt(vols: Volume[], imp: PlannedImplant, t: number, dir: Vec3, boneHU: number, max = 8): number {
  const c = add(imp.platform, mul(imp.axis, t));
  const r = radiusAt(imp, t), step = 0.15;
  let last = -1, gap = 0;
  for (let s = 0; s <= max; s += step) {
    if (sampleWorld(vols, add(c, mul(dir, r + s))) >= boneHU) { last = s; gap = 0; }
    else if ((gap += step) >= 1 && (last >= 0 || s >= 1)) break;
  }
  return Math.max(0, last);
}

/** Distance from p along dir to air (HU < -400, the sinus or nose) within max mm, or Infinity. */
export function airAlong(vols: Volume[], p: Vec3, dir: Vec3, max: number): number {
  for (let s = 0; s <= max; s += 0.2) if (sampleWorld(vols, add(p, mul(dir, s))) < -400) return s;
  return Infinity;
}

/** Closest approach between two implant axes as capsules (surface gap, mm). */
function implantGap(a: PlannedImplant, b: PlannedImplant): { d: number; at: Vec3; to: Vec3 } {
  let best = { d: Infinity, at: a.platform, to: b.platform };
  for (let i = 0; i <= 20; i++) {
    const ta = (i / 20) * a.length, pa = add(a.platform, mul(a.axis, ta));
    // closest point on b's axis to pa
    const tb = Math.max(0, Math.min(b.length, dot(sub(pa, b.platform), b.axis)));
    const pb = add(b.platform, mul(b.axis, tb));
    const d = Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]) - radiusAt(a, ta) - radiusAt(b, tb);
    if (d < best.d) best = { d, at: pa, to: pb };
  }
  return best;
}

/** Bone density class from the mean HU around the implant (Misch D1–D4, rough CBCT guide). */
export function densityClass(hu: number): string {
  return hu > 1250 ? 'D1' : hu > 850 ? 'D2' : hu > 350 ? 'D3' : hu > 150 ? 'D4' : 'Below D4';
}

const lvl = (v: number, green: number, red: number): Level => (v >= green ? 'ok' : v >= red ? 'warn' : 'stop');
const f1 = (v: number) => v.toFixed(1);

/**
 * All checks for one implant. `crownAxis` is the crown's long axis (into the
 * bone) if the implant serves a crown. `others` are the other implants.
 */
export function checkImplant(imp: PlannedImplant, others: PlannedImplant[], scene: SafetyScene, rules: SafetyRules, crownAxis?: Vec3): Check[] {
  const out: Check[] = [];
  const upper = isUpper(imp.fdi);
  const pts = implantSamples(imp, rules.drillExtra);

  // Nerve
  if (scene.nerve.length) {
    let best = { d: Infinity, at: null as Vec3 | null, from: imp.platform };
    for (const s of pts) { const n = nerveDistance(scene, s.p); if (n.d < best.d) best = { d: n.d, at: n.at, from: s.p }; }
    const d = best.d;
    const level = d < 0 ? 'stop' : lvl(d, rules.nerve, rules.nerveStop);
    out.push({ id: 'nerve', label: 'Nerve', level, value: d, unit: 'mm', at: best.from, to: best.at ?? undefined,
      text: d < 0 ? 'Implant or drill enters the nerve canal' : `${f1(d)} mm from the nerve canal (drill tip included)` });
  } else if (!upper) {
    out.push({ id: 'nerve', label: 'Nerve', level: 'warn', value: null, unit: 'mm', text: 'Nerve not traced: trace it in Anatomy to check' });
  }
  // Mental foramen
  if (scene.foramina.length) {
    let d = Infinity, at: Vec3 = imp.platform, to: Vec3 = imp.platform;
    for (const f of scene.foramina) for (const s of pts) {
      const e = Math.hypot(s.p[0] - f[0], s.p[1] - f[1], s.p[2] - f[2]);
      if (e < d) { d = e; at = s.p; to = f; }
    }
    if (d < 8) out.push({ id: 'foramen', label: 'Mental foramen', level: lvl(d, rules.foramen, rules.nerveStop), value: d, unit: 'mm', at, to, text: `${f1(d)} mm from the mental foramen` });
  }
  // Neighbouring teeth
  if (scene.teeth.length) {
    let d = Infinity, at: Vec3 = imp.platform, to: Vec3 = imp.platform, fdi = 0;
    for (const t of scene.teeth) {
      if (t.fdi === imp.fdi) continue;
      for (const s of pts) {
        if (s.t > imp.length) continue;
        const n = t.grid.nearest(s.p, Math.min(d, 6));
        if (n.i >= 0 && n.d < d) { d = n.d; at = s.p; to = [t.grid.pts[n.i * 3], t.grid.pts[n.i * 3 + 1], t.grid.pts[n.i * 3 + 2]]; fdi = t.fdi; }
      }
    }
    if (Number.isFinite(d)) out.push({ id: 'tooth', label: 'Neighbouring tooth', level: lvl(d, rules.tooth, rules.toothStop), value: d, unit: 'mm', at, to, text: `${f1(d)} mm from tooth ${fdi}` });
    else out.push({ id: 'tooth', label: 'Neighbouring tooth', level: 'ok', value: null, unit: 'mm', text: 'No marked tooth within 6 mm' });
  }
  // Other implants
  let gap = { d: Infinity, at: imp.platform, to: imp.platform }, gapFdi = 0;
  for (const o of others) { if (o.id === imp.id) continue; const g = implantGap(imp, o); if (g.d < gap.d) { gap = g; gapFdi = o.fdi; } }
  if (Number.isFinite(gap.d) && gap.d < 10) out.push({ id: 'implant', label: 'Next implant', level: lvl(gap.d, rules.implant, rules.implantStop), value: gap.d, unit: 'mm', at: gap.at, to: gap.to, text: `${f1(gap.d)} mm to the implant at ${gapFdi}` });

  // Bone walls (cheek and tongue side) at three depths below the platform
  const depths = [1, imp.length / 2, Math.max(1, imp.length - 1.5)];
  for (const [id, label, sgn] of [['wall-cheek', 'Cheek-side bone', 1], ['wall-tongue', 'Tongue-side bone', -1]] as const) {
    let w = Infinity, wt = 0;
    for (const t of depths) { const x = wallAt(scene.vols, imp, t, mul(imp.bl, sgn), rules.boneHU); if (x < w) { w = x; wt = t; } }
    const c = add(imp.platform, mul(imp.axis, wt));
    const at = add(c, mul(imp.bl, sgn * radiusAt(imp, wt)));
    out.push({ id, label, level: lvl(w, rules.wall, rules.wallStop), value: w, unit: 'mm', at, to: add(at, mul(imp.bl, sgn * w)),
      text: w < 0.15 ? `Implant thread outside the bone on the ${sgn > 0 ? 'cheek' : 'tongue'} side` : `${f1(w)} mm of bone on the ${sgn > 0 ? 'cheek' : 'tongue'} side (thinnest)` });
  }
  // Sinus / nose floor (upper jaw)
  if (upper) {
    const tip = add(apexOf(imp), mul(imp.axis, rules.drillExtra));
    const a = airAlong(scene.vols, apexOf(imp), imp.axis, 8);
    const d = a - rules.drillExtra;
    if (Number.isFinite(a)) out.push({ id: 'sinus', label: 'Sinus floor', level: d < 0 ? 'stop' : lvl(d, rules.sinus, 0), value: d, unit: 'mm', at: tip, to: add(apexOf(imp), mul(imp.axis, a)),
      text: d < 0 ? 'Drill enters the sinus or nose: consider a shorter implant or a sinus lift' : `${f1(d)} mm below the sinus floor` });
    else out.push({ id: 'sinus', label: 'Sinus floor', level: 'ok', value: null, unit: 'mm', text: 'No sinus within 8 mm of the tip' });
  }
  // Angle to the crown axis
  if (crownAxis) {
    const a = angleDeg(imp.axis, crownAxis);
    out.push({ id: 'angle', label: 'Angle to crown', level: a > rules.angle ? 'warn' : 'ok', value: a, unit: '°',
      text: a > rules.angle ? `${a.toFixed(0)}° off the crown axis: screw access may come out on the cheek side; consider an angled abutment` : `${a.toFixed(0)}° off the crown axis` });
  }
  // Density (info)
  let s = 0, n = 0;
  for (const p of pts) { if (p.t < 0.5 || p.t > imp.length) continue; s += sampleWorld(scene.vols, add(p.p, mul(norm(sub(p.p, add(imp.platform, mul(imp.axis, p.t)))), 0.5))); n++; }
  const hu = n ? s / n : 0;
  out.push({ id: 'density', label: 'Bone density', level: 'info', value: Math.round(hu), unit: '', text: `${densityClass(hu)} (about ${Math.round(hu)} HU around the implant; CBCT values are approximate)` });

  // Accepted reds
  for (const c of out) {
    const acc = imp.accepted?.find((a) => a.check === c.id);
    if (acc && c.level === 'stop') c.accepted = acc.reason;
  }
  return out;
}

/** Worst level across checks (accepted reds count as amber). */
export function worst(checks: Check[]): 'ok' | 'warn' | 'stop' {
  let w: 'ok' | 'warn' | 'stop' = 'ok';
  for (const c of checks) {
    const l = c.level === 'stop' && c.accepted ? 'warn' : c.level;
    if (l === 'stop') return 'stop';
    if (l === 'warn') w = 'warn';
  }
  return w;
}

/** Build the scene once from the case anatomy (teeth surfaces are the slow part). */
export function buildScene(vols: Volume[], nerves: Nerve[], teeth: { fdi: number; mask: StoredMask }[]): SafetyScene {
  const tg: SafetyScene['teeth'] = [];
  for (const t of teeth) {
    try {
      const m = surfaceNets(unpackMask(t.mask));
      if (m.positions.length) tg.push({ fdi: t.fdi, grid: new PointGrid(m.positions, 1) });
    } catch { /* skip a bad mask */ }
  }
  return {
    vols,
    nerve: nerves.filter((n) => n.points.length >= 2).map((n) => nerveTube(n)),
    foramina: nerves.map((n) => n.foramen).filter((f): f is Vec3 => !!f),
    teeth: tg,
  };
}
