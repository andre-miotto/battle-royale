import { cameraPosition, eyePosition, viewDir, V3 } from "./camera";
import { rayCapsule, rayWorld, raySphere } from "./ray";
import type { WeaponDef } from "./combat";

/** Hitboxes do corpo (coerentes com o desenho do personagem no cliente). */
export const HEAD_R = 0.23;
export const HEAD_Y = 1.62;
export const BODY_R = 0.38;
export const BODY_Y0 = 0.35;
export const BODY_Y1 = 1.12;

export interface Target {
  id: string;
  x: number;
  y: number;
  z: number;
}

export type HitKind = "none" | "world" | "body" | "head";

export interface TraceResult {
  kind: HitKind;
  id: string | null;
  t: number;
  point: V3;
  normal: V3;
}

const add = (a: V3, b: V3, k: number): V3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const norm = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/**
 * Traça um raio contra o mapa e contra os jogadores. `minT` ignora o que está antes dessa distância
 * (usado para a mira da câmera não "acertar" o que está atrás do atirador).
 */
export function traceRay(o: V3, d: V3, maxT: number, targets: readonly Target[], excludeId: string | null, minT = 0): TraceResult {
  let kind: HitKind = "none";
  let id: string | null = null;
  let best = maxT;
  let normal: V3 = [0, 1, 0];

  const w = rayWorld(o, d, maxT);
  if (w && w.t >= minT) {
    kind = "world";
    best = w.t;
    normal = w.normal;
  }

  for (const t of targets) {
    if (t.id === excludeId) continue;
    const th = raySphere(o, d, [t.x, t.y + HEAD_Y, t.z], HEAD_R);
    if (th !== null && th >= minT && th < best) {
      best = th;
      kind = "head";
      id = t.id;
    }
    const tb = rayCapsule(o, d, [t.x, t.y + BODY_Y0, t.z], [t.x, t.y + BODY_Y1, t.z], BODY_R);
    if (tb !== null && tb >= minT && tb < best) {
      best = tb;
      kind = "body";
      id = t.id;
    }
  }

  const point = add(o, d, kind === "none" ? maxT : best);
  if (kind === "head" || kind === "body") {
    // normal aproximada: do centro do alvo para o ponto de impacto
    const tg = targets.find((x) => x.id === id)!;
    normal = norm([point[0] - tg.x, point[1] - (tg.y + (kind === "head" ? HEAD_Y : 0.75)), point[2] - tg.z]);
  }
  return { kind, id, t: kind === "none" ? maxT : best, point, normal };
}

/** Desvio aleatório dentro de um cone de meio-ângulo `spread` (radianos). */
function spreadDir(base: V3, spread: number, rand: () => number): V3 {
  if (spread <= 0) return base;
  const up: V3 = Math.abs(base[1]) > 0.99 ? [1, 0, 0] : [0, 1, 0];
  const u = norm(cross(base, up));
  const v = cross(base, u);
  const r = Math.tan(spread * Math.sqrt(rand()));
  const a = rand() * Math.PI * 2;
  return norm(add(add(base, u, Math.cos(a) * r), v, Math.sin(a) * r));
}

export interface ShooterPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  fp: boolean;
  ads?: boolean;
}

export interface ShotResult {
  origin: V3;
  pellets: TraceResult[];
}

/**
 * Resolve UM disparo: acha o ponto que a mira (centro da tela) está apontando e dispara de lá
 * a partir dos olhos, uma vez por projétil (a escopeta tem vários). Retorna onde cada um caiu.
 */
export function fireShot(s: ShooterPose, def: WeaponDef, targets: readonly Target[], shooterId: string, rand: () => number): ShotResult {
  const dir = viewDir(s.yaw, s.pitch);
  const eye = eyePosition(s.x, s.y, s.z);
  const cam = cameraPosition(s.x, s.y, s.z, s.yaw, s.pitch, s.fp);

  // 1) onde a mira aponta: raio da câmera, ignorando o que está antes do atirador
  const tEye = Math.max(0, dot([eye[0] - cam[0], eye[1] - cam[1], eye[2] - cam[2]], dir));
  const aim = traceRay(cam, dir, def.range + tEye, targets, shooterId, tEye);
  let base = norm([aim.point[0] - eye[0], aim.point[1] - eye[1], aim.point[2] - eye[2]]);
  if (dot(base, dir) < 0.5) base = dir; // alvo colado/atrás: usa a direção da câmera

  // 2) projéteis saem dos olhos em direção ao ponto de mira
  const pellets: TraceResult[] = [];
  for (let i = 0; i < def.pellets; i++) {
    const d = spreadDir(base, s.ads ? def.spread * def.adsMult : def.spread, rand);
    pellets.push(traceRay(eye, d, def.range, targets, shooterId));
  }
  return { origin: eye, pellets };
}
