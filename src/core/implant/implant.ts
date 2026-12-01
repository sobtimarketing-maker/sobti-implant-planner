// Implants: open geometry (cervical Ø, apical Ø, length), placed crown-down.
//
// World frame is DICOM LPS mm. An implant is a frustum: the platform centre
// (top of the implant, at or just below the bone crest), `axis` pointing from
// the platform towards the apex (into the bone), `md` across the gap (mesial
// → distal) and `bl` towards the cheek, all unit and mutually perpendicular.
import type { Vec3, Volume } from '../volume/volume';
import type { TriMesh } from '../mesh/mesh';
import { CrownSpan, CrownUnit, toWorld } from '../crown/crown';
import { sampleWorld } from '../../render/oblique';

export interface ImplantSize { cervicalD: number; apicalD: number; length: number }
export type ImplantShape = 'tapered' | 'straight';

export interface PlannedImplant extends ImplantSize {
  id: string;
  fdi: number;
  /** The crown it serves (span id + unit index), if any. */
  crown?: { span: string; unit: number };
  shape: ImplantShape;
  platform: Vec3;
  axis: Vec3;
  md: Vec3;
  bl: Vec3;
  /** Free text, e.g. a system name; never required. */
  system?: string;
  /** Red checks accepted by the clinician, with the reason (spec: overrides need a recorded reason). */
  accepted?: { check: string; reason: string; at: string }[];
}

/** Generic sizes (no brand): quick picks, all editable. */
export const DIAMETERS = [3.0, 3.3, 3.75, 4.2, 4.5, 5.0, 5.5, 6.0];
export const LENGTHS = [6, 7, 8, 10, 11.5, 13, 15];
/** Apical Ø for a shape: tapered implants narrow by about 0.8 mm (never below 2.2 mm). */
export function apicalFor(shape: ImplantShape, cervicalD: number): number {
  return shape === 'straight' ? cervicalD : Math.max(2.2, +(cervicalD - 0.8).toFixed(2));
}

const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: Vec3): Vec3 => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
export const vec = { add, sub, mul, dot, cross, norm };

/** Rotate v about unit axis k by angle (radians). */
export function rot(v: Vec3, k: Vec3, a: number): Vec3 {
  const c = Math.cos(a), s = Math.sin(a), kv = cross(k, v), d = dot(k, v);
  return [v[0] * c + kv[0] * s + k[0] * d * (1 - c), v[1] * c + kv[1] * s + k[1] * d * (1 - c), v[2] * c + kv[2] * s + k[2] * d * (1 - c)];
}

export const apexOf = (imp: PlannedImplant): Vec3 => add(imp.platform, mul(imp.axis, imp.length));
/** Radius at depth t (mm below the platform). */
export const radiusAt = (imp: ImplantSize, t: number): number => {
  const f = Math.min(1, Math.max(0, t / imp.length));
  // Tapered body: parallel for the first third, then narrowing to the apex.
  const g = f < 0.35 ? 0 : (f - 0.35) / 0.65;
  return (imp.cervicalD + (imp.apicalD - imp.cervicalD) * g) / 2;
};

/** Re-square md and bl to the axis after a change (keeps md as close as it was). */
export function reframe(imp: PlannedImplant): void {
  imp.axis = norm(imp.axis);
  imp.md = norm(sub(imp.md, mul(imp.axis, dot(imp.md, imp.axis))));
  const b = cross(imp.axis, imp.md);
  imp.bl = dot(b, imp.bl) >= 0 ? b : mul(b, -1);
}

/** Move by (cheek, distal, deeper) mm in the implant's own frame. */
export function moveImplant(imp: PlannedImplant, cheek: number, distal: number, deeper: number): void {
  imp.platform = add(imp.platform, add(mul(imp.bl, cheek), add(mul(imp.md, distal), mul(imp.axis, deeper))));
}

/** Tilt about the platform: + `towardsCheek` moves the apex to the cheek; + `towardsDistal` moves it distally (degrees). */
export function tiltImplant(imp: PlannedImplant, towardsCheek: number, towardsDistal: number): void {
  const d2r = Math.PI / 180;
  if (towardsCheek) { const k = norm(cross(imp.axis, imp.bl)); imp.axis = rot(imp.axis, k, towardsCheek * d2r); imp.bl = rot(imp.bl, k, towardsCheek * d2r); }
  if (towardsDistal) { const k = norm(cross(imp.axis, imp.md)); imp.axis = rot(imp.axis, k, towardsDistal * d2r); imp.md = rot(imp.md, k, towardsDistal * d2r); }
  reframe(imp);
}

/** The crown's long axis (pointing into the bone) and its occlusal centre. */
export function crownAxis(span: CrownSpan, u: CrownUnit): { top: Vec3; base: Vec3; axis: Vec3; md: Vec3; bl: Vec3 } {
  const top = toWorld(span, u, [0, 0, u.height * 0.75]);
  const base = toWorld(span, u, [0, 0, 0]);
  const axis = norm(sub(base, top));
  const a = (u.turn * Math.PI) / 180;
  const mdRaw = add(mul(span.m, Math.cos(a)), mul(span.b, Math.sin(a)));
  const md = norm(sub(mdRaw, mul(axis, dot(mdRaw, axis))));
  let bl = cross(axis, md);
  if (dot(bl, mul(span.b, span.buccal)) < 0) bl = mul(bl, -1);
  return { top, base, axis, md, bl };
}

/** Mean HU on a small disc across the axis (radius mm) at point p. */
function discHU(vols: Volume[], p: Vec3, md: Vec3, bl: Vec3, r: number): number {
  let s = 0, n = 0;
  for (let k = 0; k < 7; k++) {
    const a = (k / 7) * Math.PI * 2, rr = k ? r : 0;
    const q = add(p, add(mul(md, Math.cos(a) * rr), mul(bl, Math.sin(a) * rr)));
    s += sampleWorld(vols, q); n++;
  }
  return s / n;
}

/** Bone crest along the axis from `start` (the gum): first point where the bone starts (within 14 mm), or null. */
export function findCrest(vols: Volume[], start: Vec3, axis: Vec3, md: Vec3, bl: Vec3, boneHU: number): Vec3 | null {
  for (let t = -1; t <= 14; t += 0.2) {
    const p = add(start, mul(axis, t));
    if (discHU(vols, p, md, bl, 1.2) >= boneHU && discHU(vols, add(p, mul(axis, 0.6)), md, bl, 1.2) >= boneHU) return p;
  }
  return null;
}

/** Bone from p out along dir (mm): to the last bone sample before 1 mm of soft tissue (marrow gaps do not stop it). */
export function boneExtent(vols: Volume[], p: Vec3, dir: Vec3, boneHU: number, max = 10): number {
  const step = 0.2;
  let last = 0, gap = 0;
  for (let s = step; s <= max; s += step) {
    if (sampleWorld(vols, add(p, mul(dir, s))) >= boneHU) { last = s; gap = 0; }
    else if ((gap += step) >= 1) break;
  }
  return last;
}
/** Bone width (mm) across `dir` through point p. */
export function boneWidth(vols: Volume[], p: Vec3, dir: Vec3, boneHU: number, max = 16): number {
  return boneExtent(vols, p, dir, boneHU, max / 2) + boneExtent(vols, p, mul(dir, -1), boneHU, max / 2);
}

export interface ProposeInput {
  vols: Volume[];
  boneHU: number;
  /** Distance (mm) from a world point to the nearest nerve canal wall, or Infinity. */
  nerveDist(p: Vec3): number;
  /** Upper jaw: distance from p along dir to the sinus or nose (air), or Infinity. */
  airAlong(p: Vec3, dir: Vec3, max: number): number;
  upper: boolean;
  nerveMargin: number;
  sinusMargin: number;
  drillExtra: number;
}

/**
 * Crown-down proposal: axis along the crown's long axis (moved up to 1.5 mm
 * cheek/tongue to sit in the middle of the ridge), platform 0.5 mm below the bone crest, the widest generic diameter that leaves 1.5 mm of bone
 * on both sides and of space to the neighbours, and the longest length that
 * keeps the nerve and sinus margins.
 */
export function proposeImplant(id: string, fdi: number, span: CrownSpan, unitIndex: number, inp: ProposeInput): PlannedImplant {
  const u = span.units[unitIndex];
  const ax = crownAxis(span, u);
  let crest = findCrest(inp.vols, ax.base, ax.axis, ax.md, ax.bl, inp.boneHU);
  let platform = crest ? add(crest, mul(ax.axis, 0.5)) : add(ax.base, mul(ax.axis, 3));
  // Centre in the ridge cheek-to-tongue (up to 1.5 mm off the crown axis), keeping the axis direction.
  let mid = add(platform, mul(ax.axis, 4));
  const eB = boneExtent(inp.vols, mid, ax.bl, inp.boneHU), eL = boneExtent(inp.vols, mid, mul(ax.bl, -1), inp.boneHU);
  const shift = eB > 0 && eL > 0 ? Math.max(-1.5, Math.min(1.5, (eB - eL) / 2)) : 0;
  if (Math.abs(shift) > 0.2) {
    const base = add(ax.base, mul(ax.bl, shift));
    crest = findCrest(inp.vols, base, ax.axis, ax.md, ax.bl, inp.boneHU);
    platform = crest ? add(crest, mul(ax.axis, 0.5)) : add(base, mul(ax.axis, 3));
    mid = add(platform, mul(ax.axis, 4));
  }
  const wBL = boneWidth(inp.vols, mid, ax.bl, inp.boneHU);
  const roomMD = u.md - 3; // 1.5 mm to each neighbour at the contact level
  const roomBL = wBL > 2 ? wBL - 3 : u.bl - 4;
  const maxD = Math.max(DIAMETERS[0], Math.min(roomMD, roomBL));
  const shape: ImplantShape = 'tapered';
  const cervicalD = [...DIAMETERS].reverse().find((d) => d <= maxD + 1e-6 && d <= (u.md >= 9 ? 5.0 : 4.2)) ?? DIAMETERS[0];
  const imp: PlannedImplant = { id, fdi, crown: { span: span.id, unit: unitIndex }, shape, platform, axis: ax.axis, md: ax.md, bl: ax.bl, cervicalD, apicalD: apicalFor(shape, cervicalD), length: 10 };
  imp.length = longestSafe(imp, inp);
  return imp;
}

/** Longest generic length (≥ 6 mm) that keeps the nerve and sinus margins at the tip, including the drill extra. */
export function longestSafe(imp: PlannedImplant, inp: ProposeInput): number {
  let best = LENGTHS[0];
  for (const L of LENGTHS) {
    const tip = add(imp.platform, mul(imp.axis, L + inp.drillExtra));
    const r = radiusAt({ ...imp, length: L }, L);
    if (inp.nerveDist(tip) < inp.nerveMargin) break;
    // Side of the body near the tip too (a tilted implant can pass the canal sideways).
    let sideOk = true;
    for (let k = 0; k < 8 && sideOk; k++) {
      const a = (k / 8) * Math.PI * 2;
      const q = add(add(imp.platform, mul(imp.axis, L * 0.8)), add(mul(imp.md, Math.cos(a) * r), mul(imp.bl, Math.sin(a) * r)));
      if (inp.nerveDist(q) < inp.nerveMargin) sideOk = false;
    }
    if (!sideOk) break;
    if (inp.upper && inp.airAlong(add(imp.platform, mul(imp.axis, L)), imp.axis, inp.sinusMargin + inp.drillExtra) < inp.sinusMargin + inp.drillExtra) break;
    best = L;
    if (L >= (imp.cervicalD >= 4.5 ? 11.5 : 13)) break;
  }
  return best;
}

/** Implant mesh (world mm): threaded-looking body, flat platform, rounded apex. */
export function implantMesh(imp: PlannedImplant, sides = 28): TriMesh {
  const pos: number[] = [], idx: number[] = [];
  const rings: { t: number; r: number }[] = [];
  const L = imp.length, pitch = 0.8;
  rings.push({ t: 0, r: 0 });
  rings.push({ t: 0, r: radiusAt(imp, 0) * 0.92 });
  for (let t = 0.05; t <= L - 0.6; t += pitch / 4) {
    const k = Math.round(t / (pitch / 4)) % 4;
    const thread = t < 0.8 ? 0 : k === 1 ? 0.18 : k === 3 ? -0.06 : 0.05;
    rings.push({ t, r: Math.max(0.3, radiusAt(imp, t) + thread - 0.12) });
  }
  for (let i = 1; i <= 4; i++) { const t = L - 0.6 + (0.6 * i) / 4; rings.push({ t, r: radiusAt(imp, L) * Math.cos(((i / 4) * Math.PI) / 2.4) * 0.9 }); }
  rings.push({ t: L, r: 0 });
  for (const ring of rings) for (let s = 0; s < sides; s++) {
    const a = (s / sides) * Math.PI * 2;
    const p = add(add(imp.platform, mul(imp.axis, ring.t)), add(mul(imp.md, Math.cos(a) * ring.r), mul(imp.bl, Math.sin(a) * ring.r)));
    pos.push(p[0], p[1], p[2]);
  }
  for (let k = 0; k + 1 < rings.length; k++) for (let s = 0; s < sides; s++) {
    const a = k * sides + s, b = k * sides + ((s + 1) % sides), c = (k + 1) * sides + s, d = (k + 1) * sides + ((s + 1) % sides);
    idx.push(a, c, b, b, c, d);
  }
  return { positions: new Float32Array(pos), indices: new Uint32Array(idx) };
}

/** Screw-access / insertion line: from 3 mm into the implant up through the crown (12 mm above the platform). */
export function accessLine(imp: PlannedImplant, above = 12): [Vec3, Vec3] {
  return [add(imp.platform, mul(imp.axis, 3)), add(imp.platform, mul(imp.axis, -above))];
}

/** Angle (degrees) between two axes. */
export const angleDeg = (a: Vec3, b: Vec3) => (Math.acos(Math.max(-1, Math.min(1, dot(norm(a), norm(b))))) * 180) / Math.PI;
