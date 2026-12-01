import { MAP, Box } from "./map";
import type { V3 } from "./camera";

/** Interseções raio × formas. Todas devolvem a distância t (>= 0) ao longo de `d` (unitário) ou null. */

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export interface WorldHit {
  t: number;
  normal: V3;
}

/** Raio × caixa alinhada aos eixos (método das "lajes"). */
function rayAabb(o: V3, d: V3, b: Box, maxT: number): WorldHit | null {
  let tmin = 0;
  let tmax = maxT;
  let nx = 0;
  let ny = 0;
  let nz = 0;
  const lo: V3 = [b.minX, 0, b.minZ];
  const hi: V3 = [b.maxX, b.top, b.maxZ];
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-9) {
      if (o[i] < lo[i] || o[i] > hi[i]) return null;
      continue;
    }
    let t1 = (lo[i] - o[i]) / d[i];
    let t2 = (hi[i] - o[i]) / d[i];
    let sign = -1; // entra pela face "lo"
    if (t1 > t2) {
      [t1, t2] = [t2, t1];
      sign = 1;
    }
    if (t1 > tmin) {
      tmin = t1;
      nx = ny = nz = 0;
      if (i === 0) nx = sign;
      else if (i === 1) ny = sign;
      else nz = sign;
    }
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }
  if (tmin <= 0 || tmin > maxT) return null; // origem dentro da caixa ou além do alcance
  return { t: tmin, normal: [nx, ny, nz] };
}

/** Raio × todo o cenário sólido (paredes, caixotes, pedras, troncos) e o chão. */
export function rayWorld(o: V3, d: V3, maxT: number): WorldHit | null {
  let best: WorldHit | null = null;
  for (const b of MAP.boxes) {
    const h = rayAabb(o, d, b, best ? best.t : maxT);
    if (h) best = h;
  }
  if (d[1] < -1e-9) {
    const t = -o[1] / d[1];
    if (t > 0 && t < (best ? best.t : maxT)) best = { t, normal: [0, 1, 0] };
  }
  return best;
}

export function raySphere(o: V3, d: V3, c: V3, r: number): number | null {
  const oc = sub(o, c);
  const b = dot(oc, d);
  const k = dot(oc, oc) - r * r;
  const h = b * b - k;
  if (h < 0) return null;
  const t = -b - Math.sqrt(h);
  return t >= 0 ? t : null;
}

/** Raio × cápsula (segmento a–b com raio r). */
export function rayCapsule(o: V3, d: V3, a: V3, bb: V3, r: number): number | null {
  const ba = sub(bb, a);
  const oa = sub(o, a);
  const baba = dot(ba, ba);
  const bard = dot(ba, d);
  const baoa = dot(ba, oa);
  const rdoa = dot(d, oa);
  const oaoa = dot(oa, oa);
  const A = baba - bard * bard;
  if (A < 1e-9) {
    const s0 = raySphere(o, d, a, r);
    const s1 = raySphere(o, d, bb, r);
    if (s0 === null) return s1;
    if (s1 === null) return s0;
    return Math.min(s0, s1);
  }
  let B = baba * rdoa - baoa * bard;
  let C = baba * oaoa - baoa * baoa - r * r * baba;
  let h = B * B - A * C;
  if (h < 0) return null;
  const t = (-B - Math.sqrt(h)) / A;
  const y = baoa + t * bard;
  if (y > 0 && y < baba) return t >= 0 ? t : null;
  const oc = y <= 0 ? oa : sub(o, bb);
  B = dot(d, oc);
  C = dot(oc, oc) - r * r;
  h = B * B - C;
  if (h > 0) {
    const ts = -B - Math.sqrt(h);
    return ts >= 0 ? ts : null;
  }
  return null;
}
