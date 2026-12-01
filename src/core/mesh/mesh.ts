// Triangle mesh in millimetres (scan coordinates until registered).
export interface TriMesh {
  positions: Float32Array;   // xyz per vertex
  indices: Uint32Array;      // 3 per triangle
  colors?: Uint8Array;       // rgb per vertex, if the file had them
}

export function bounds(p: Float32Array): { min: [number, number, number]; max: [number, number, number] } {
  const min: [number, number, number] = [Infinity, Infinity, Infinity], max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) for (let a = 0; a < 3; a++) { const v = p[i + a]; if (v < min[a]) min[a] = v; if (v > max[a]) max[a] = v; }
  return { min, max };
}

/** Grow-only typed array builders (avoid huge JS number arrays). */
export class F32Builder {
  a = new Float32Array(1 << 16); n = 0;
  push3(x: number, y: number, z: number) { if (this.n + 3 > this.a.length) this.grow(); this.a[this.n++] = x; this.a[this.n++] = y; this.a[this.n++] = z; }
  private grow() { const b = new Float32Array(this.a.length * 2); b.set(this.a); this.a = b; }
  done() { return this.a.slice(0, this.n); }
}
export class U32Builder {
  a = new Uint32Array(1 << 16); n = 0;
  push3(x: number, y: number, z: number) { if (this.n + 3 > this.a.length) this.grow(); this.a[this.n++] = x; this.a[this.n++] = y; this.a[this.n++] = z; }
  private grow() { const b = new Uint32Array(this.a.length * 2); b.set(this.a); this.a = b; }
  done() { return this.a.slice(0, this.n); }
}
export class U8Builder {
  a = new Uint8Array(1 << 16); n = 0;
  push3(x: number, y: number, z: number) { if (this.n + 3 > this.a.length) this.grow(); this.a[this.n++] = x; this.a[this.n++] = y; this.a[this.n++] = z; }
  private grow() { const b = new Uint8Array(this.a.length * 2); b.set(this.a); this.a = b; }
  done() { return this.a.slice(0, this.n); }
}

/**
 * Which way the teeth face in a jaw scan, in the scan's own coordinates:
 * the thinnest direction of the scan, pointing away from the open gum edge
 * (an intraoral scan is open where the scanning stopped, on the root side).
 * Scanners do not agree on axes, so this is read from the shape, not assumed.
 */
export function teethFacing(m: TriMesh): [number, number, number] {
  const p = m.positions, n = p.length / 3, stride = Math.max(1, Math.floor(n / 6000));
  let k = 0; const c = [0, 0, 0];
  for (let i = 0; i < n; i += stride) { c[0] += p[i * 3]; c[1] += p[i * 3 + 1]; c[2] += p[i * 3 + 2]; k++; }
  c[0] /= k; c[1] /= k; c[2] /= k;
  const C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < n; i += stride) {
    const d = [p[i * 3] - c[0], p[i * 3 + 1] - c[1], p[i * 3 + 2] - c[2]];
    for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) C[a][b] += (d[a] * d[b]) / k;
  }
  const t = C[0][0] + C[1][1] + C[2][2];
  let v = [0.3, 0.5, 0.8];
  for (let it = 0; it < 80; it++) {
    const w = [0, 1, 2].map((a) => t * v[a] - (C[a][0] * v[0] + C[a][1] * v[1] + C[a][2] * v[2]));
    const l = Math.hypot(w[0], w[1], w[2]) || 1;
    v = [w[0] / l, w[1] / l, w[2] / l];
  }
  // Open edges: used by one triangle only.
  const ix = m.indices, count = new Map<number, number>();
  for (let tI = 0; tI < ix.length; tI += 3) for (let e = 0; e < 3; e++) {
    const a = ix[tI + e], b = ix[tI + ((e + 1) % 3)];
    const key = Math.min(a, b) * n + Math.max(a, b);
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  const b = [0, 0, 0]; let nb = 0;
  for (const [key, cnt] of count) {
    if (cnt !== 1) continue;
    const a = Math.floor(key / n);
    b[0] += p[a * 3]; b[1] += p[a * 3 + 1]; b[2] += p[a * 3 + 2]; nb++;
  }
  if (nb > 10) {
    const s = (c[0] - b[0] / nb) * v[0] + (c[1] - b[1] / nb) * v[1] + (c[2] - b[2] / nb) * v[2];
    if (s < 0) v = [-v[0], -v[1], -v[2]];
  }
  return [v[0], v[1], v[2]];
}
