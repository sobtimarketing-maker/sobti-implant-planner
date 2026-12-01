/// <reference lib="webworker" />
// Guide builder worker: scan (scan mm) + fit to the CBCT + plan -> guide mesh (world mm) and checks.
import { buildGuide, GuideImplant, GuidePlan } from '../core/guide/guide';

const post = (m: unknown, t: Transferable[] = []) => (self as unknown as Worker).postMessage(m, t);

self.onmessage = (ev: MessageEvent<{ id: number; positions: Float32Array; indices: Uint32Array; m: number[]; plan: GuidePlan; implants: GuideImplant[] }>) => {
  const { id, positions, indices, m: M, plan, implants } = ev.data;
  try {
    // Scan mm -> world LPS mm (column-major 4×4 rigid fit).
    const w = new Float32Array(positions.length);
    for (let i = 0; i < positions.length; i += 3) {
      const x = positions[i], y = positions[i + 1], z = positions[i + 2];
      w[i] = M[0] * x + M[4] * y + M[8] * z + M[12];
      w[i + 1] = M[1] * x + M[5] * y + M[9] * z + M[13];
      w[i + 2] = M[2] * x + M[6] * y + M[10] * z + M[14];
    }
    const r = buildGuide({ scan: { positions: w, indices }, plan, implants });
    post({ id, type: 'done', result: r }, [r.mesh.positions.buffer, r.mesh.indices.buffer]);
  } catch (e) {
    post({ id, type: 'error', message: e instanceof Error ? e.message : String(e) });
  }
};
