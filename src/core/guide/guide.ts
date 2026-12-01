// Surgical guide (spec section 6), built as a signed field and meshed with
// our own surface nets. Everything is in world LPS mm; the export maps the
// mesh back into the scan's own coordinates (inverse of the scan fit) so it
// lines up with the file the printer software gets.
//
// Guide frame: Z = path of insertion (from the teeth out towards where the
// guide comes from), X and Y square to it (X × Y = Z). Grid columns run along
// Z, so the "height field" H(x, y) is the highest scan surface in each column:
// anything below it can't be reached by a guide pushed along Z, which is how
// undercuts are blocked out.
//
// Field (negative = guide material):
//   shell   = max(gap − d, d − (gap + thickness)) near the support area,
//             d = signed distance to the scan (+ outside the tissue)
//   ∪ sleeve columns ∪ support bars
//   ∩ above H + gap (block-out)
//   − bores along each implant axis − inspection windows
import type { Vec3 } from '../volume/volume';
import type { TriMesh } from '../mesh/mesh';
import { fieldNets, keepMainPieces, openEdges, signedVolume } from '../mesh/fieldNets';

export interface GuideSleeve {
  implant: string;
  /** 'sleeve': metal sleeve pressed into the printed hole. 'sleeveless': the drill runs in the printed hole. */
  mode: 'sleeve' | 'sleeveless';
  /** Sleeve outer Ø (mm), the printed hole is this + clearance. */
  outerD: number;
  /** Sleeve inner Ø (drill guiding Ø); in sleeveless mode the hole is this + clearance. */
  innerD: number;
  height: number;
  /** Sleeve top to implant platform (mm), "offset"; undefined = choose automatically. */
  offset?: number;
  clearance: number;
}
export interface GuideWindow { id: string; p: Vec3; n: Vec3; d: number }
export interface GuideRod { id: string; a: Vec3; b: Vec3; d: number }
export interface AreaStamp { p: Vec3; r: number; add: boolean }

export interface GuidePlan {
  /** Which scan the guide sits on: the edited scan or the original from the scanner. */
  base: 'original' | 'edited' | 'file';
  /** How far from the implants the guide reaches over the teeth (mm, across the arch). */
  reach: number;
  /** How far down the teeth and gum the guide comes from the local top (mm). */
  edge: number;
  gap: number;
  thickness: number;
  /** Unit, from the teeth outwards; undefined = average of the implant axes. */
  insertion?: Vec3;
  stamps: AreaStamp[];
  sleeves: GuideSleeve[];
  windows: GuideWindow[];
  rods: GuideRod[];
  /** Grid cell (mm): 0.25 normal, 0.18 fine. */
  cell: number;
  approved?: { by: string; at: string; key: string };
}

export const OFFSETS = [8, 9, 10, 11, 12, 13, 14];
export const DEFAULT_GUIDE: Omit<GuidePlan, 'sleeves'> = { base: 'original', reach: 16, edge: 5, gap: 0.1, thickness: 2.2, stamps: [], windows: [], rods: [], cell: 0.25 };
export function defaultSleeve(implant: string, cervicalD: number): GuideSleeve {
  const outerD = cervicalD >= 4.5 ? 6 : 5;
  return { implant, mode: 'sleeve', outerD, innerD: +(outerD - 0.8).toFixed(1), height: 5, clearance: 0.05 };
}
export const holeD = (s: GuideSleeve) => (s.mode === 'sleeve' ? s.outerD : s.innerD) + s.clearance;
/** Material around the hole (mm). */
export const SLEEVE_WALL = 1.6;

export interface GuideImplant { id: string; fdi: number; platform: Vec3; axis: Vec3; length: number; cervicalD: number }
export interface GuideInput { scan: { positions: Float32Array; indices: Uint32Array }; plan: GuidePlan; implants: GuideImplant[] }

export type GuideLevel = 'ok' | 'warn' | 'stop' | 'info';
export interface GuideCheck { id: string; level: GuideLevel; text: string }
export interface SleeveInfo {
  implant: string; fdi: number;
  top: Vec3; bottom: Vec3;
  offset: number;
  /** Sleeve bottom to the gum along the axis (mm); negative = into the gum. */
  gumGap: number;
  /** Drill length from the stop (on the sleeve top) to the tip for full depth. */
  drillLength: number;
  hole: number;
}
export interface GuideResult {
  mesh: TriMesh;
  checks: GuideCheck[];
  sleeves: SleeveInfo[];
  volume: number;
  undercut: number;
  cell: number;
  ms: number;
}

const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: Vec3): Vec3 => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

export function insertionOf(plan: GuidePlan, implants: GuideImplant[]): Vec3 {
  if (plan.insertion) return norm(plan.insertion);
  let s: Vec3 = [0, 0, 0];
  for (const i of implants) s = sub(s, norm(i.axis));
  return implants.length ? norm(s) : [0, 0, 1];
}
export function guideFrame(Z: Vec3): { X: Vec3; Y: Vec3; Z: Vec3 } {
  const ref: Vec3 = Math.abs(Z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const Y = norm(cross(Z, ref));
  const X = norm(cross(Y, Z));
  return { X, Y, Z };
}

export function buildGuide(inp: GuideInput): GuideResult {
  const t0 = Date.now();
  const { plan, implants } = inp;
  const { X, Y, Z } = guideFrame(insertionOf(plan, implants));
  const F = (p: Vec3): Vec3 => [dot(p, X), dot(p, Y), dot(p, Z)];
  const W = (f: Vec3): Vec3 => add(add(mul(X, f[0]), mul(Y, f[1])), mul(Z, f[2]));
  const g = plan.gap, T = plan.thickness;
  const P = inp.scan.positions, I = inp.scan.indices, nv = P.length / 3;

  // Implant tops in the frame; sleeves (auto offset chosen below).
  const imps = implants.map((im) => ({ im, s: plan.sleeves.find((x) => x.implant === im.id) ?? defaultSleeve(im.id, im.cervicalD), axisF: F(norm(im.axis)), platF: F(im.platform) }));
  const centres = imps.map((x) => x.platF);
  const stampsF = plan.stamps.map((s) => ({ p: F(s.p), r: s.r, add: s.add }));
  const reachSq = (plan.reach + 2) ** 2;

  // Frame coords of every vertex, and which are near enough to matter.
  const FP = new Float32Array(P.length);
  const near = new Uint8Array(nv);
  for (let v = 0; v < nv; v++) {
    const x = P[v * 3], y = P[v * 3 + 1], z = P[v * 3 + 2];
    const fx = x * X[0] + y * X[1] + z * X[2], fy = x * Y[0] + y * Y[1] + z * Y[2], fz = x * Z[0] + y * Z[1] + z * Z[2];
    FP[v * 3] = fx; FP[v * 3 + 1] = fy; FP[v * 3 + 2] = fz;
    let ok = false;
    for (const c of centres) if ((fx - c[0]) ** 2 + (fy - c[1]) ** 2 < reachSq) { ok = true; break; }
    if (!ok) for (const s of stampsF) if (s.add && (fx - s.p[0]) ** 2 + (fy - s.p[1]) ** 2 + (fz - s.p[2]) ** 2 < (s.r + 2) ** 2) { ok = true; break; }
    near[v] = ok ? 1 : 0;
  }
  // Box: near vertices, sleeve tops, bars.
  const lo: Vec3 = [Infinity, Infinity, Infinity], hi: Vec3 = [-Infinity, -Infinity, -Infinity];
  const grow = (f: Vec3, r = 0) => { for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], f[a] - r); hi[a] = Math.max(hi[a], f[a] + r); } };
  for (let v = 0; v < nv; v++) if (near[v]) grow([FP[v * 3], FP[v * 3 + 1], FP[v * 3 + 2]]);
  if (!Number.isFinite(lo[0])) throw new Error('No scan surface near the implants: check that the scan is lined up.');
  for (const x of imps) { grow(F(sub(x.im.platform, mul(norm(x.im.axis), 16))), 4); }
  for (const r of plan.rods) { grow(F(r.a), r.d + 1); grow(F(r.b), r.d + 1); }
  const pad = g + T + 1.5;
  for (let a = 0; a < 3; a++) { lo[a] -= pad; hi[a] += pad; }
  let cell = plan.cell;
  const count = (c: number) => Math.ceil((hi[0] - lo[0]) / c + 1) * Math.ceil((hi[1] - lo[1]) / c + 1) * Math.ceil((hi[2] - lo[2]) / c + 1);
  while (count(cell) > 14e6) cell *= 1.15;
  const nx = Math.ceil((hi[0] - lo[0]) / cell) + 1, ny = Math.ceil((hi[1] - lo[1]) / cell) + 1, nz = Math.ceil((hi[2] - lo[2]) / cell) + 1;
  const col = (fx: number, fy: number) => { const i = Math.round((fx - lo[0]) / cell), j = Math.round((fy - lo[1]) / cell); return i < 0 || j < 0 || i >= nx || j >= ny ? -1 : i + nx * j; };

  // Height field: top of the scan in each column (all triangles in the box).
  const H = new Float32Array(nx * ny).fill(-Infinity);
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
    const ax = FP[a], ay = FP[a + 1], bx = FP[b], by = FP[b + 1], cx = FP[c], cy = FP[c + 1];
    const minx = Math.min(ax, bx, cx), maxx = Math.max(ax, bx, cx), miny = Math.min(ay, by, cy), maxy = Math.max(ay, by, cy);
    if (maxx < lo[0] || minx > hi[0] || maxy < lo[1] || miny > hi[1]) continue;
    const i0 = Math.max(0, Math.ceil((minx - lo[0]) / cell)), i1 = Math.min(nx - 1, Math.floor((maxx - lo[0]) / cell));
    const j0 = Math.max(0, Math.ceil((miny - lo[1]) / cell)), j1 = Math.min(ny - 1, Math.floor((maxy - lo[1]) / cell));
    const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(den) < 1e-12) {
      // Edge-on triangle: its vertices still count.
      for (const q of [a, b, c]) { const k = col(FP[q], FP[q + 1]); if (k >= 0 && FP[q + 2] > H[k]) H[k] = FP[q + 2]; }
      continue;
    }
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const px = lo[0] + i * cell, py = lo[1] + j * cell;
      const w1 = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / den, w2 = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / den, w3 = 1 - w1 - w2;
      if (w1 < -1e-6 || w2 < -1e-6 || w3 < -1e-6) continue;
      const z = w1 * FP[a + 2] + w2 * FP[b + 2] + w3 * FP[c + 2];
      const k = i + nx * j;
      if (z > H[k]) H[k] = z;
    }
    for (const q of [a, b, c]) { const k = col(FP[q], FP[q + 1]); if (k >= 0 && FP[q + 2] > H[k]) H[k] = FP[q + 2]; }
  }
  // Local top (max over about 4 mm), for how far down the guide comes.
  const R = Math.round(4 / cell);
  const tmp = new Float32Array(nx * ny), top = new Float32Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { let m = -Infinity; for (let d = -R; d <= R; d++) { const ii = i + d; if (ii >= 0 && ii < nx) m = Math.max(m, H[ii + nx * j]); } tmp[i + nx * j] = m; }
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { let m = -Infinity; for (let d = -R; d <= R; d++) { const jj = j + d; if (jj >= 0 && jj < ny) m = Math.max(m, tmp[i + nx * jj]); } top[i + nx * j] = m; }

  // Vertex normals (frame), facing out of the tissue.
  const N = new Float32Array(P.length);
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t], b = I[t + 1], c = I[t + 2];
    if (!near[a] && !near[b] && !near[c]) continue;
    const ux = FP[b * 3] - FP[a * 3], uy = FP[b * 3 + 1] - FP[a * 3 + 1], uz = FP[b * 3 + 2] - FP[a * 3 + 2];
    const vx = FP[c * 3] - FP[a * 3], vy = FP[c * 3 + 1] - FP[a * 3 + 1], vz = FP[c * 3 + 2] - FP[a * 3 + 2];
    const n0 = uy * vz - uz * vy, n1 = uz * vx - ux * vz, n2 = ux * vy - uy * vx;
    for (const q of [a, b, c]) { N[q * 3] += n0; N[q * 3 + 1] += n1; N[q * 3 + 2] += n2; }
  }
  let up = 0;
  for (let v = 0; v < nv; v++) {
    if (!near[v]) continue;
    const l = Math.hypot(N[v * 3], N[v * 3 + 1], N[v * 3 + 2]) || 1;
    N[v * 3] /= l; N[v * 3 + 1] /= l; N[v * 3 + 2] /= l;
    const k = col(FP[v * 3], FP[v * 3 + 1]);
    if (k >= 0 && FP[v * 3 + 2] >= H[k] - 0.05) up += N[v * 3 + 2];
  }
  const flip = up < 0 ? -1 : 1;

  // Support area per vertex.
  const area = new Uint8Array(nv);
  let areaN = 0, under = 0;
  for (let v = 0; v < nv; v++) {
    if (!near[v]) continue;
    const fx = FP[v * 3], fy = FP[v * 3 + 1], fz = FP[v * 3 + 2];
    let inReach = false;
    for (const c of centres) if ((fx - c[0]) ** 2 + (fy - c[1]) ** 2 < plan.reach ** 2) { inReach = true; break; }
    const k = col(fx, fy);
    let a = inReach && k >= 0 && fz >= top[k] - plan.edge;
    for (const s of stampsF) if ((fx - s.p[0]) ** 2 + (fy - s.p[1]) ** 2 + (fz - s.p[2]) ** 2 < s.r * s.r) a = s.add;
    if (a) { area[v] = 1; areaN++; if (k >= 0 && fz < H[k] - 0.2) under++; }
  }
  if (!areaN) throw new Error('The guide area is empty: make it larger.');

  // Signed distance near the surface: splat thinned samples (one per 0.4 mm cell).
  const Rb = g + T + 0.6, Rb2 = Rb * Rb;
  const nvox = nx * ny * nz;
  const d2 = new Float32Array(nvox).fill(Infinity), sd = new Float32Array(nvox);
  const seen = new Set<number>();
  const kr = Math.ceil(Rb / cell);
  for (let v = 0; v < nv; v++) {
    if (!near[v]) continue;
    const fx = FP[v * 3], fy = FP[v * 3 + 1], fz = FP[v * 3 + 2];
    const key = (Math.floor(fx / 0.4) + 4096) + (Math.floor(fy / 0.4) + 4096) * 8192 + (Math.floor(fz / 0.4) + 4096) * 67108864;
    if (seen.has(key)) continue;
    seen.add(key);
    const n0 = N[v * 3] * flip, n1 = N[v * 3 + 1] * flip, n2 = N[v * 3 + 2] * flip;
    const ci = Math.round((fx - lo[0]) / cell), cj = Math.round((fy - lo[1]) / cell), ck = Math.round((fz - lo[2]) / cell);
    for (let k = Math.max(0, ck - kr); k <= Math.min(nz - 1, ck + kr); k++) {
      const dz = lo[2] + k * cell - fz;
      for (let j = Math.max(0, cj - kr); j <= Math.min(ny - 1, cj + kr); j++) {
        const dy = lo[1] + j * cell - fy;
        const dyz = dy * dy + dz * dz;
        if (dyz > Rb2) continue;
        let o = Math.max(0, ci - kr) + nx * (j + ny * k);
        for (let i = Math.max(0, ci - kr); i <= Math.min(nx - 1, ci + kr); i++, o++) {
          const dx = lo[0] + i * cell - fx;
          const q = dx * dx + dyz;
          if (q < d2[o]) { d2[o] = q; sd[o] = dx * n0 + dy * n1 + dz * n2; }
        }
      }
    }
  }

  // Sleeves: auto offset from the gum along each axis.
  const Hat = (f: Vec3) => { const k = col(f[0], f[1]); return k < 0 ? -Infinity : H[k]; };
  const gumT = (im: GuideImplant) => {
    // Distance from the platform back up the axis to where it leaves the scan surface.
    const ax = norm(im.axis);
    for (let t = 0; t <= 20; t += 0.1) { const p = F(sub(im.platform, mul(ax, t))); if (p[2] > Hat(p)) return t; }
    return 20;
  };
  const sleeves: SleeveInfo[] = [];
  const cols: { top: Vec3; a: Vec3; len: number; R: number; hole: number }[] = [];
  for (const x of imps) {
    const ax = norm(x.im.axis);
    const gt = gumT(x.im);
    const need = gt + g + 0.5 + x.s.height;
    const offset = x.s.offset ?? (OFFSETS.find((o) => o >= need) ?? Math.ceil(need));
    const topW = sub(x.im.platform, mul(ax, offset));
    const bottomW = add(topW, mul(ax, x.s.height));
    const hole = holeD(x.s);
    sleeves.push({ implant: x.im.id, fdi: x.im.fdi, top: topW, bottom: bottomW, offset, gumGap: offset - x.s.height - gt, drillLength: +(offset + x.im.length).toFixed(1), hole });
    cols.push({ top: F(topW), a: x.axisF, len: offset - 0.2, R: hole / 2 + SLEEVE_WALL, hole: hole / 2 });
  }
  const rods = plan.rods.map((r) => ({ a: F(r.a), b: F(r.b), r: r.d / 2 }));
  const wins = plan.windows.map((w) => ({ p: F(w.p), n: F(norm(w.n)), r: w.d / 2 }));

  // Guide region per column: inside the reach around the implants and not
  // lower than `edge` below the (smoothed) local top. Smooth, so the guide
  // edge is a clean line rather than following single scan points.
  const reachCol = new Float32Array(nx * ny), floorCol = new Float32Array(nx * ny);
  const B = Math.max(1, Math.round(1.5 / cell));
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const x = lo[0] + i * cell, y = lo[1] + j * cell;
    let d = Infinity;
    for (const c of centres) d = Math.min(d, Math.hypot(x - c[0], y - c[1]));
    reachCol[i + nx * j] = d - plan.reach;
    let sum = 0, n = 0;
    for (let dj = -B; dj <= B; dj += B) for (let di = -B; di <= B; di += B) {
      const ii = Math.min(nx - 1, Math.max(0, i + di)), jj = Math.min(ny - 1, Math.max(0, j + dj));
      const t = top[ii + nx * jj];
      if (t > -Infinity) { sum += t; n++; }
    }
    floorCol[i + nx * j] = n ? sum / n - plan.edge : Infinity;
  }

  // Field.
  const field = new Float32Array(nvox);
  for (let k = 0; k < nz; k++) {
    const z = lo[2] + k * cell;
    for (let j = 0; j < ny; j++) {
      const y = lo[1] + j * cell;
      for (let i = 0; i < nx; i++) {
        const o = i + nx * (j + ny * k);
        if (i === 0 || j === 0 || k === 0 || i === nx - 1 || j === ny - 1 || k === nz - 1) { field[o] = 1; continue; }
        const x = lo[0] + i * cell;
        let m = d2[o] < Rb2 ? Math.max(g - sd[o], sd[o] - (g + T)) : Rb;
        let region = Math.max(reachCol[i + nx * j], floorCol[i + nx * j] - z);
        for (const st of stampsF) {
          const e = Math.hypot(x - st.p[0], y - st.p[1], z - st.p[2]) - st.r;
          region = st.add ? Math.min(region, e) : Math.max(region, -e);
        }
        m = Math.max(m, region);
        for (const c of cols) {
          const px = x - c.top[0], py = y - c.top[1], pz = z - c.top[2];
          const t = px * c.a[0] + py * c.a[1] + pz * c.a[2];
          const rx = px - c.a[0] * t, ry = py - c.a[1] * t, rz = pz - c.a[2] * t;
          const rad = Math.sqrt(rx * rx + ry * ry + rz * rz);
          m = Math.min(m, Math.max(rad - c.R, -t, t - c.len));
        }
        for (const r of rods) {
          const ab0 = r.b[0] - r.a[0], ab1 = r.b[1] - r.a[1], ab2 = r.b[2] - r.a[2];
          const l2 = ab0 * ab0 + ab1 * ab1 + ab2 * ab2 || 1e-9;
          const f = Math.max(0, Math.min(1, ((x - r.a[0]) * ab0 + (y - r.a[1]) * ab1 + (z - r.a[2]) * ab2) / l2));
          m = Math.min(m, Math.hypot(x - r.a[0] - ab0 * f, y - r.a[1] - ab1 * f, z - r.a[2] - ab2 * f) - r.r);
        }
        const h = H[i + nx * j];
        if (h > -Infinity) m = Math.max(m, h + g - z);
        for (const c of cols) {
          const px = x - c.top[0], py = y - c.top[1], pz = z - c.top[2];
          const t = px * c.a[0] + py * c.a[1] + pz * c.a[2];
          const rad = Math.hypot(px - c.a[0] * t, py - c.a[1] * t, pz - c.a[2] * t);
          m = Math.max(m, c.hole - rad);
        }
        for (const w of wins) {
          const px = x - w.p[0], py = y - w.p[1], pz = z - w.p[2];
          const t = px * w.n[0] + py * w.n[1] + pz * w.n[2];
          const rad = Math.hypot(px - w.n[0] * t, py - w.n[1] * t, pz - w.n[2] * t);
          m = Math.max(m, -Math.max(rad - w.r, Math.abs(t) - 6));
        }
        field[o] = m;
      }
    }
  }
  const origin = W(lo);
  let mesh = keepMainPieces(fieldNets({ dims: [nx, ny, nz], cell, origin, X, Y, Z, data: field }), 0.1);
  // Smooth the outside a little (Taubin), but not near the holes.
  mesh = smooth(mesh, (p) => {
    const f = F(p);
    for (const c of cols) {
      const px = f[0] - c.top[0], py = f[1] - c.top[1], pz = f[2] - c.top[2];
      const t = px * c.a[0] + py * c.a[1] + pz * c.a[2];
      if (Math.hypot(px - c.a[0] * t, py - c.a[1] * t, pz - c.a[2] * t) < c.hole + 0.4) return false;
    }
    return true;
  }, 4);

  // Checks.
  const checks: GuideCheck[] = [];
  const open = openEdges(mesh);
  const volume = signedVolume(mesh);
  checks.push({ id: 'closed', level: open === 0 && mesh.indices.length > 0 ? 'ok' : 'stop', text: open === 0 ? 'Closed, printable surface' : `${open} open edges: make the guide again` });
  checks.push({ id: 'thickness', level: T >= 2 ? 'ok' : T >= 1.5 ? 'warn' : 'stop', text: `Guide wall ${T.toFixed(1)} mm${T < 2 ? ' (2 mm or more is stiffer)' : ''}` });
  for (const s of sleeves) {
    const sl = plan.sleeves.find((x) => x.implant === s.implant);
    checks.push({ id: `gum-${s.implant}`, level: s.gumGap < 0 ? 'stop' : s.gumGap > 6 ? 'warn' : 'ok',
      text: s.gumGap < 0 ? `${s.fdi}: sleeve goes ${(-s.gumGap).toFixed(1)} mm into the gum: raise the offset` : s.gumGap > 6 ? `${s.fdi}: sleeve is ${s.gumGap.toFixed(1)} mm above the gum: the drill is long unguided, lower the offset` : `${s.fdi}: sleeve ${s.gumGap.toFixed(1)} mm above the gum` });
    if (sl?.offset !== undefined) void 0;
  }
  for (let a = 0; a < sleeves.length; a++) for (let b = a + 1; b < sleeves.length; b++) {
    const d = Math.hypot(...(sub(sleeves[a].top, sleeves[b].top) as [number, number, number])) - (sleeves[a].hole + sleeves[b].hole) / 2;
    if (d < 2 * SLEEVE_WALL) checks.push({ id: `pair-${a}-${b}`, level: d < 1 ? 'stop' : 'warn', text: `Sleeves ${sleeves[a].fdi} and ${sleeves[b].fdi} are ${Math.max(0, d).toFixed(1)} mm apart at the top: little material between them` });
  }
  plan.windows.forEach((w, n) => {
    const p = F(w.p);
    for (const c of cols) {
      const px = p[0] - c.top[0], py = p[1] - c.top[1], pz = p[2] - c.top[2];
      const t = px * c.a[0] + py * c.a[1] + pz * c.a[2];
      const rad = Math.hypot(px - c.a[0] * t, py - c.a[1] * t, pz - c.a[2] * t);
      if (rad < c.R + w.d / 2 + 0.5) { checks.push({ id: `win-${w.id}`, level: 'stop', text: `Window ${n + 1} cuts into a sleeve: move it` }); return; }
    }
  });
  if (!plan.windows.length) checks.push({ id: 'windows', level: 'warn', text: 'No inspection window: add one or two on the teeth to see the guide is fully seated' });
  plan.rods.forEach((r, n) => {
    const a = F(r.a), b = F(r.b);
    let worst = Infinity;
    for (let s = 0; s <= 1.0001; s += 0.02) {
      const p: Vec3 = [a[0] + (b[0] - a[0]) * s, a[1] + (b[1] - a[1]) * s, a[2] + (b[2] - a[2]) * s];
      const h = Hat(p);
      if (h > -Infinity) worst = Math.min(worst, p[2] - r.d / 2 - h);
    }
    checks.push({ id: `rod-${r.id}`, level: worst < g ? 'warn' : 'ok', text: worst < g ? `Bar ${n + 1} touches the teeth or gum: it is cut back there; move its ends up` : `Bar ${n + 1} clear of the teeth and gum` });
  });
  const share = under / areaN;
  checks.push({ id: 'undercut', level: 'info', text: `${Math.round(share * 100)}% of the guide area was in undercuts on this path and is blocked out` });
  checks.push({ id: 'print', level: 'info', text: 'Print with the sleeve holes facing up; supports on the outer surface only. Check the fit on a printed model first.' });
  return { mesh, checks, sleeves, volume, undercut: share, cell, ms: Date.now() - t0 };
}

/** Taubin smoothing (λ/μ), only vertices where `free` says so. */
export function smooth(m: TriMesh, free: (p: Vec3) => boolean, rounds: number): TriMesh {
  const n = m.positions.length / 3, ix = m.indices;
  const start = new Int32Array(n + 1);
  for (let t = 0; t < ix.length; t++) start[ix[t] + 1] += 2;
  for (let v = 0; v < n; v++) start[v + 1] += start[v];
  const nb = new Int32Array(start[n]), fill = start.slice(0, n);
  for (let t = 0; t < ix.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = ix[t + e], b = ix[t + ((e + 1) % 3)], c = ix[t + ((e + 2) % 3)];
    nb[fill[a]++] = b; nb[fill[a]++] = c;
  }
  const p = m.positions.slice();
  const can = new Uint8Array(n);
  for (let v = 0; v < n; v++) can[v] = free([p[v * 3], p[v * 3 + 1], p[v * 3 + 2]]) ? 1 : 0;
  const q = new Float32Array(p.length);
  for (let r = 0; r < rounds * 2; r++) {
    const f = r % 2 === 0 ? 0.5 : -0.53;
    for (let v = 0; v < n; v++) {
      if (!can[v] || start[v + 1] === start[v]) { q[v * 3] = p[v * 3]; q[v * 3 + 1] = p[v * 3 + 1]; q[v * 3 + 2] = p[v * 3 + 2]; continue; }
      let sx = 0, sy = 0, sz = 0;
      const k = start[v + 1] - start[v];
      for (let e = start[v]; e < start[v + 1]; e++) { const u = nb[e]; sx += p[u * 3]; sy += p[u * 3 + 1]; sz += p[u * 3 + 2]; }
      q[v * 3] = p[v * 3] + f * (sx / k - p[v * 3]); q[v * 3 + 1] = p[v * 3 + 1] + f * (sy / k - p[v * 3 + 1]); q[v * 3 + 2] = p[v * 3 + 2] + f * (sz / k - p[v * 3 + 2]);
    }
    p.set(q);
  }
  return { positions: p, indices: m.indices };
}

/** World mesh → scan coordinates (inverse of the column-major rigid fit), for export. */
export function toScanCoords(m: TriMesh, fit: ArrayLike<number>): TriMesh {
  const M = fit, p = m.positions, out = new Float32Array(p.length);
  for (let i = 0; i < p.length; i += 3) {
    const x = p[i] - M[12], y = p[i + 1] - M[13], z = p[i + 2] - M[14];
    // R^T (x, y, z): columns of R are (M0,M1,M2), (M4,M5,M6), (M8,M9,M10).
    out[i] = M[0] * x + M[1] * y + M[2] * z;
    out[i + 1] = M[4] * x + M[5] * y + M[6] * z;
    out[i + 2] = M[8] * x + M[9] * y + M[10] * z;
  }
  return { positions: out, indices: m.indices };
}

/** A short fingerprint of what the guide was made from, so an approval goes stale when anything changes. */
export function planKey(plan: GuidePlan, implants: GuideImplant[]): string {
  const { approved: _a, ...rest } = plan; void _a;
  const s = JSON.stringify([rest, implants.map((i) => [i.id, i.platform, i.axis, i.length, i.cervicalD])], (_k, v) => (typeof v === 'number' ? +v.toFixed(3) : v));
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16);
}
