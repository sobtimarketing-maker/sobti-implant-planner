// Own surface extraction from a signed field (surface nets with interpolated
// edge crossings): one vertex per cell the surface passes through, at the mean
// of the linear zero crossings on its edges; one quad per voxel edge that
// changes sign. Watertight when the field is positive (outside) on the border.
//
// Grid: value (i,j,k) sits at world origin + i·cell·X + j·cell·Y + k·cell·Z,
// index i + nx·(j + ny·k). Negative = inside (material).
import type { Vec3 } from '../volume/volume';
import { F32Builder, TriMesh, U32Builder } from './mesh';

export interface FieldGrid {
  dims: [number, number, number];
  cell: number;
  origin: Vec3;
  /** Unit axes of the grid (right-handed: X × Y = Z). */
  X: Vec3; Y: Vec3; Z: Vec3;
  data: Float32Array;
}

const CORNER = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]];
const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];

export function fieldNets(g: FieldGrid): TriMesh {
  const [nx, ny, nz] = g.dims, f = g.data;
  const cx = nx - 1, cy = ny - 1, cz = nz - 1;
  const vid = new Int32Array(cx * cy * cz).fill(-1);
  const pos = new F32Builder();
  let nv = 0;
  const val = new Float32Array(8);
  const toWorld = (a: number, b: number, c: number) => {
    const x = a * g.cell, y = b * g.cell, z = c * g.cell;
    pos.push3(g.origin[0] + x * g.X[0] + y * g.Y[0] + z * g.Z[0], g.origin[1] + x * g.X[1] + y * g.Y[1] + z * g.Z[1], g.origin[2] + x * g.X[2] + y * g.Y[2] + z * g.Z[2]);
  };
  for (let k = 0; k < cz; k++) for (let j = 0; j < cy; j++) for (let i = 0; i < cx; i++) {
    let inside = 0;
    for (let c = 0; c < 8; c++) { const v = f[(i + CORNER[c][0]) + nx * ((j + CORNER[c][1]) + ny * (k + CORNER[c][2]))]; val[c] = v; if (v < 0) inside |= 1 << c; }
    if (inside === 0 || inside === 255) continue;
    let sx = 0, sy = 0, sz = 0, n = 0;
    for (const [a, b] of EDGES) {
      const va = val[a], vb = val[b];
      if ((va < 0) === (vb < 0)) continue;
      const t = va / (va - vb);
      sx += CORNER[a][0] + (CORNER[b][0] - CORNER[a][0]) * t;
      sy += CORNER[a][1] + (CORNER[b][1] - CORNER[a][1]) * t;
      sz += CORNER[a][2] + (CORNER[b][2] - CORNER[a][2]) * t;
      n++;
    }
    vid[i + cx * (j + cy * k)] = nv++;
    toWorld(i + sx / n, j + sy / n, k + sz / n);
  }
  const idx = new U32Builder();
  const cell = (i: number, j: number, k: number) => vid[i + cx * (j + cy * k)];
  const quad = (a: number, b: number, c: number, d: number, flip: boolean) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (flip) { idx.push3(a, b, c); idx.push3(a, c, d); } else { idx.push3(a, c, b); idx.push3(a, d, c); }
  };
  for (let k = 1; k < cz; k++) for (let j = 1; j < cy; j++) for (let i = 1; i < cx; i++) {
    const a = f[i + nx * (j + ny * k)] < 0;
    if (a !== f[i + 1 + nx * (j + ny * k)] < 0) quad(cell(i, j - 1, k - 1), cell(i, j, k - 1), cell(i, j, k), cell(i, j - 1, k), a);
    if (a !== f[i + nx * (j + 1 + ny * k)] < 0) quad(cell(i - 1, j, k - 1), cell(i - 1, j, k), cell(i, j, k), cell(i, j, k - 1), a);
    if (a !== f[i + nx * (j + ny * (k + 1))] < 0) quad(cell(i - 1, j - 1, k), cell(i, j - 1, k), cell(i, j, k), cell(i - 1, j, k), a);
  }
  return { positions: pos.done(), indices: idx.done() };
}

/** Signed volume (mm³): positive when the triangles face outwards. */
export function signedVolume(m: TriMesh): number {
  const p = m.positions, ix = m.indices;
  let v = 0;
  for (let t = 0; t < ix.length; t += 3) {
    const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
    v += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
  }
  return v / 6;
}

/** Edges with an odd number of triangles (open holes; 0 = watertight). Pinched edges (4 triangles) still close. */
export function openEdges(m: TriMesh): number {
  const count = new Map<number, number>();
  const nv = m.positions.length / 3;
  const ix = m.indices;
  for (let t = 0; t < ix.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = ix[t + e], b = ix[t + ((e + 1) % 3)];
    const key = Math.min(a, b) * nv + Math.max(a, b);
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  let bad = 0;
  for (const c of count.values()) if (c % 2) bad++;
  return bad;
}

/** Keep connected pieces with at least `minShare` of the largest piece's triangles (drops crumbs). */
export function keepMainPieces(m: TriMesh, minShare = 0.02): TriMesh {
  const nv = m.positions.length / 3, ix = m.indices;
  const parent = new Int32Array(nv).map((_, i) => i);
  const find = (x: number): number => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (let t = 0; t < ix.length; t += 3) { const a = find(ix[t]), b = find(ix[t + 1]), c = find(ix[t + 2]); parent[b] = a; parent[find(c)] = a; }
  const tris = new Map<number, number>();
  for (let t = 0; t < ix.length; t += 3) { const r = find(ix[t]); tris.set(r, (tris.get(r) ?? 0) + 1); }
  const most = Math.max(0, ...tris.values());
  const keep = new Set([...tris].filter(([, n]) => n >= most * minShare).map(([r]) => r));
  const remap = new Int32Array(nv).fill(-1);
  const pos = new F32Builder(), idx = new U32Builder();
  let n = 0;
  for (let t = 0; t < ix.length; t += 3) {
    if (!keep.has(find(ix[t]))) continue;
    const o = [0, 0, 0];
    for (let e = 0; e < 3; e++) {
      const v = ix[t + e];
      if (remap[v] < 0) { remap[v] = n++; pos.push3(m.positions[v * 3], m.positions[v * 3 + 1], m.positions[v * 3 + 2]); }
      o[e] = remap[v];
    }
    idx.push3(o[0], o[1], o[2]);
  }
  return { positions: pos.done(), indices: idx.done() };
}
