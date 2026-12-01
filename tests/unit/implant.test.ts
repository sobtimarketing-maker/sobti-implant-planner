import { describe, expect, it } from 'vitest';
import type { Vec3, Volume } from '../../src/core/volume/volume';
import type { CrownSpan } from '../../src/core/crown/crown';
import { proposeImplant, apicalFor, tiltImplant, moveImplant, implantMesh, apexOf, findCrest, vec, PlannedImplant, angleDeg } from '../../src/core/implant/implant';
import { checkImplant, buildScene, nerveDistance, DEFAULT_RULES, worst, airAlong, densityClass } from '../../src/core/implant/safety';

// Synthetic lower jaw: bone ridge 8 mm wide (|y| < 4) below z = 0, nerve canal
// along x at z = -14 (radius 1.2, dark), air above the crest.
function jaw(): Volume {
  const nx = 100, ny = 60, nz = 120, sp = 0.3;
  const data = new Int16Array(nx * ny * nz).fill(-1000);
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const x = -15 + i * sp, y = -9 + j * sp, z = -28 + k * sp;
    let v = -1000;
    if (z < 0 && z > -26 && Math.abs(y) < 4) v = 800;
    if (Math.hypot(y, z + 14) < 1.2) v = 50;
    void x;
    data[i + nx * (j + ny * k)] = v;
  }
  return { dims: [nx, ny, nz], spacing: [sp, sp, sp], origin: [-15, -9, -28], rowDir: [1, 0, 0], colDir: [0, 1, 0], normal: [0, 0, 1], data, factor: 1 } as unknown as Volume;
}
const span = (): CrownSpan => ({
  id: 's1', mesial: [-5.5, 0, 2], distal: [5.5, 0, 2], m: [1, 0, 0], o: [0, 0, 1], b: [0, 1, 0], buccal: 1, bite: 0, adapt: true,
  units: [{ fdi: 46, md: 11, bl: 10, height: 7, turn: 0, shiftM: 0, shiftB: 0, origin: [0, 0, 2] }],
});
const nerve = { id: 'n', side: 'R' as const, points: [{ p: [-15, 0, -14] as Vec3, r: 1.2 }, { p: [0, 0, -14] as Vec3, r: 1.2 }, { p: [15, 0, -14] as Vec3, r: 1.2 }] };

describe('implant planning', () => {
  const vol = jaw();
  const scene = buildScene([vol], [nerve], []);
  const inp = {
    vols: [vol], boneHU: 350, upper: false, nerveMargin: 2, sinusMargin: 1, drillExtra: 0.5,
    nerveDist: (p: Vec3) => nerveDistance(scene, p).d, airAlong: (p: Vec3, d: Vec3, m: number) => airAlong([vol], p, d, m),
  };

  it('finds the bone crest along the crown axis', () => {
    const c = findCrest([vol], [0, 0, 2], [0, 0, -1], [1, 0, 0], [0, 1, 0], 350)!;
    expect(c).not.toBeNull();
    expect(Math.abs(c[2])).toBeLessThan(0.5);
  });

  it('places the implant crown-down: on the crown axis, under the crest, sized to bone and nerve', () => {
    const imp = proposeImplant('i1', 46, span(), 0, inp);
    expect(angleDeg(imp.axis, [0, 0, -1])).toBeLessThan(0.1);
    expect(imp.platform[2]).toBeCloseTo(-0.5, 0);
    expect(imp.cervicalD).toBeLessThanOrEqual(5);          // 8 mm ridge leaves 1.5 mm each side
    expect(imp.apicalD).toBe(apicalFor('tapered', imp.cervicalD));
    // Nerve roof at -12.8: tip + 0.5 mm drill must stay 2 mm above it.
    const tip = apexOf(imp)[2] - 0.5;
    expect(tip - -12.8).toBeGreaterThanOrEqual(2 - 1e-6);
    expect(imp.length).toBeGreaterThanOrEqual(8);
  });

  it('centres the implant in the ridge when the crown sits off to one side', () => {
    const sp = span(); sp.units[0].origin = [0, 1.2, 2];
    const imp = proposeImplant('i1', 46, sp, 0, inp);
    expect(Math.abs(imp.platform[1])).toBeLessThan(0.35);
    expect(angleDeg(imp.axis, [0, 0, -1])).toBeLessThan(0.1);
  });

  it('flags a nerve hit red, a near miss amber, and an accepted red as amber overall', () => {
    const imp = proposeImplant('i1', 46, span(), 0, inp);
    let c = checkImplant(imp, [imp], scene, DEFAULT_RULES, [0, 0, -1]);
    expect(c.find((x) => x.id === 'nerve')!.level).toBe('ok');
    imp.length = 13;
    c = checkImplant(imp, [imp], scene, DEFAULT_RULES, [0, 0, -1]);
    expect(c.find((x) => x.id === 'nerve')!.level).toBe('stop');
    expect(worst(c)).toBe('stop');
    imp.accepted = [{ check: 'nerve', reason: 'test', at: '2026-12-01' }];
    c = checkImplant(imp, [imp], scene, DEFAULT_RULES, [0, 0, -1]);
    const n = c.find((x) => x.id === 'nerve')!;
    expect(n.accepted).toBe('test');
    expect(worst(c.filter((x) => x.id === 'nerve'))).toBe('warn');
  });

  it('measures the cheek and tongue bone and flags a thread out of the bone', () => {
    const imp = proposeImplant('i1', 46, span(), 0, inp);
    let c = checkImplant(imp, [imp], scene, DEFAULT_RULES);
    const cheek = c.find((x) => x.id === 'wall-cheek')!;
    expect(cheek.value!).toBeGreaterThan(0.8);
    moveImplant(imp, 2.5, 0, 0);
    c = checkImplant(imp, [imp], scene, DEFAULT_RULES);
    expect(c.find((x) => x.id === 'wall-cheek')!.level).toBe('stop');
    expect(c.find((x) => x.id === 'wall-tongue')!.level).toBe('ok');
  });

  it('tilting keeps the frame square and the angle check follows', () => {
    const imp = proposeImplant('i1', 46, span(), 0, inp);
    tiltImplant(imp, 20, 5);
    expect(Math.abs(vec.dot(imp.axis, imp.md))).toBeLessThan(1e-9);
    expect(Math.abs(vec.dot(imp.axis, imp.bl))).toBeLessThan(1e-9);
    expect(Math.abs(vec.dot(imp.md, imp.bl))).toBeLessThan(1e-9);
    const c = checkImplant(imp, [imp], scene, DEFAULT_RULES, [0, 0, -1]);
    expect(c.find((x) => x.id === 'angle')!.level).toBe('warn');
  });

  it('checks implant-to-implant spacing', () => {
    const a = proposeImplant('a', 46, span(), 0, inp);
    const b: PlannedImplant = { ...a, id: 'b', fdi: 47, platform: vec.add(a.platform, [a.cervicalD + 1, 0, 0]) };
    const c = checkImplant(a, [a, b], scene, DEFAULT_RULES);
    expect(c.find((x) => x.id === 'implant')!.level).not.toBe('ok');
  });

  it('builds a closed mesh and names density classes', () => {
    const imp = proposeImplant('i1', 46, span(), 0, inp);
    const m = implantMesh(imp);
    expect(m.indices.length % 3).toBe(0);
    for (const v of m.positions) expect(Number.isFinite(v)).toBe(true);
    expect(densityClass(1400)).toBe('D1'); expect(densityClass(500)).toBe('D3');
  });
});
