import { describe, expect, it } from 'vitest';
import { fieldNets, openEdges, signedVolume, keepMainPieces } from '../../src/core/mesh/fieldNets';

function sphereGrid(r: number, cell: number, extra = false) {
  const n = Math.ceil((2 * r + 4) / cell) + 1, o = -(n - 1) * cell / 2;
  const data = new Float32Array(n * n * n);
  for (let k = 0; k < n; k++) for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const x = o + i * cell, y = o + j * cell, z = o + k * cell;
    let d = Math.hypot(x, y, z) - r;
    if (extra) d = Math.min(d, Math.hypot(x - r * 0.9 - 1, y, z) - 0.2);
    data[i + n * (j + n * k)] = d;
  }
  return { dims: [n, n, n] as [number, number, number], cell, origin: [o, o, o] as [number, number, number], X: [1, 0, 0] as [number, number, number], Y: [0, 1, 0] as [number, number, number], Z: [0, 0, 1] as [number, number, number], data };
}

describe('field surface nets', () => {
  it('makes a closed, outward-facing surface with the right volume', () => {
    const m = fieldNets(sphereGrid(5, 0.25));
    expect(openEdges(m)).toBe(0);
    const v = signedVolume(m), want = (4 / 3) * Math.PI * 125;
    expect(v).toBeGreaterThan(0);
    expect(Math.abs(v - want) / want).toBeLessThan(0.03);
    // vertices sit on the sphere within a small fraction of a cell
    let worst = 0;
    for (let i = 0; i < m.positions.length; i += 3) worst = Math.max(worst, Math.abs(Math.hypot(m.positions[i], m.positions[i + 1], m.positions[i + 2]) - 5));
    expect(worst).toBeLessThan(0.08);
  });
  it('drops small crumbs', () => {
    const m = fieldNets(sphereGrid(5, 0.25, true));
    const k = keepMainPieces(m, 0.05);
    expect(k.indices.length).toBeLessThan(m.indices.length);
    expect(openEdges(k)).toBe(0);
  });
});
