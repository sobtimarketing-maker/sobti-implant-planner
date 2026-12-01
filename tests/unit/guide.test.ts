import { describe, expect, it } from 'vitest';
import type { Vec3 } from '../../src/core/volume/volume';
import { buildGuide, DEFAULT_GUIDE, defaultSleeve, GuidePlan, toScanCoords, planKey } from '../../src/core/guide/guide';
import { openEdges } from '../../src/core/mesh/fieldNets';
import { teethFacing } from '../../src/core/mesh/mesh';

// Open "scan" surface z = f(x, y): gum at 0 with a gap at x ≈ 0 and two teeth
// (8 mm high bumps) either side, like an intraoral scan of a lower jaw.
const f = (x: number, y: number) => {
  const ridge = -Math.max(0, Math.abs(y) - 5) * 0.8;               // gum slopes down cheek/tongue side
  const tooth = (cx: number) => { const d = Math.max(Math.abs(x - cx) - 3.5, 0), e = Math.max(Math.abs(y) - 4.5, 0); return d === 0 && e === 0 ? 7 : Math.max(0, 7 - 6 * Math.hypot(d, e)); };
  return ridge + Math.max(tooth(-9), tooth(9));
};
function scan() {
  const n = 121, s = 0.3, o = -18;
  const pos = new Float32Array(n * n * 3), idx: number[] = [];
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const x = o + i * s, y = o + j * s; pos.set([x, y, f(x, y)], (i + n * j) * 3); }
  for (let j = 0; j + 1 < n; j++) for (let i = 0; i + 1 < n; i++) { const a = i + n * j; idx.push(a, a + 1, a + n + 1, a, a + n + 1, a + n); }
  return { positions: pos, indices: new Uint32Array(idx) };
}
const implant = { id: 'i1', fdi: 46, platform: [0, 0, -3] as Vec3, axis: [0, 0, -1] as Vec3, length: 10, cervicalD: 4.2 };
const plan = (): GuidePlan => ({ ...DEFAULT_GUIDE, reach: 14, sleeves: [defaultSleeve('i1', 4.2)], windows: [], rods: [], stamps: [] });

describe('surgical guide', () => {
  const sc = scan();
  it('builds a closed guide on the scan with a hole along the implant axis', () => {
    const r = buildGuide({ scan: sc, plan: plan(), implants: [implant] });
    expect(r.mesh.indices.length).toBeGreaterThan(1000);
    expect(openEdges(r.mesh)).toBe(0);
    expect(r.volume).toBeGreaterThan(100);
    const hole = r.sleeves[0].hole / 2;
    let inHole = 0, belowScan = 0;
    const P = r.mesh.positions;
    for (let i = 0; i < P.length; i += 3) {
      const x = P[i], y = P[i + 1], z = P[i + 2];
      if (Math.hypot(x, y) < hole - 0.08) inHole++;
      if (z < f(x, y) + 0.1 - 0.12) belowScan++;
    }
    expect(inHole).toBe(0);
    expect(belowScan / (P.length / 3)).toBeLessThan(0.01);
    expect(r.checks.find((c) => c.id === 'closed')!.level).toBe('ok');
  });
  it('picks the sleeve offset from the gum and gives the drill length', () => {
    const r = buildGuide({ scan: sc, plan: plan(), implants: [implant] });
    const s = r.sleeves[0];
    // Gum at z = 0, platform at -3: sleeve bottom must clear the gum.
    expect(s.gumGap).toBeGreaterThanOrEqual(0.5);
    expect(s.offset).toBeGreaterThanOrEqual(3 + 0.6 + 5);
    expect(s.drillLength).toBeCloseTo(s.offset + 10, 5);
    const p = plan(); p.sleeves[0].offset = 6;
    const r2 = buildGuide({ scan: sc, plan: p, implants: [implant] });
    expect(r2.checks.find((c) => c.id === 'gum-i1')!.level).toBe('stop');
  });
  it('cuts inspection windows and adds bars', () => {
    const p = plan();
    p.windows.push({ id: 'w', p: [-9, 0, 7], n: [0, 0, 1], d: 3 });
    p.rods.push({ id: 'r', a: [-9, 0, 9.5], b: [9, 0, 9.5], d: 2.5 });
    const r = buildGuide({ scan: sc, plan: p, implants: [implant] });
    expect(openEdges(r.mesh)).toBe(0);
    const P = r.mesh.positions;
    let inWin = 0;
    for (let i = 0; i < P.length; i += 3) if (Math.hypot(P[i] + 9, P[i + 1]) < 1.3 && P[i + 2] > 6 && P[i + 2] < 8.5) inWin++;
    expect(inWin).toBe(0);
    expect(r.checks.find((c) => c.id === 'rod-r')!.level).toBe('ok');
  });
  it('tells which way the teeth face, also when the file is saved upside down', () => {
    expect(teethFacing(sc)[2]).toBeGreaterThan(0.9);
    const flipped = { positions: sc.positions.map((v, i) => (i % 3 === 0 ? v : -v)), indices: sc.indices }; // 180° about x
    expect(teethFacing(flipped)[2]).toBeLessThan(-0.9);
  });
  it('maps back to scan coordinates and the approval key follows the plan', () => {
    const m = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 5, 6, 7, 1]; // 90° about z, then shift
    const back = toScanCoords({ positions: new Float32Array([5, 7, 8]), indices: new Uint32Array() }, m);
    // world (5,7,8) - t = (0,1,1); R^T: x' = R00*0 + R10*1 + ... -> scan (1, 0, 1)
    expect([...back.positions].map((v) => +v.toFixed(6))).toEqual([1, 0, 1]);
    const a = planKey(plan(), [implant]); const p = plan(); p.thickness = 3;
    expect(planKey(p, [implant])).not.toBe(a);
  });
});
