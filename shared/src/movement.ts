import { GRAVITY, JUMP_SPEED, MAP_HALF, SPRINT_SPEED, WALK_SPEED } from "./constants";

/** Estado físico mínimo de um jogador (posição dos pés). */
export interface SimState {
  x: number;
  y: number;
  z: number;
  vy: number;
  yaw: number;
}

/** O que o cliente envia por tick. O cliente NUNCA envia posição. */
export interface PlayerInput {
  seq: number;
  /** -1..1 (frente/trás) */
  fwd: number;
  /** -1..1 (direita/esquerda) */
  right: number;
  /** radianos; 0 = olhando para -Z */
  yaw: number;
  jump: boolean;
  sprint: boolean;
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/** Garante que um input vindo da rede é seguro de usar. Retorna null se inválido. */
export function sanitizeInput(raw: unknown): PlayerInput | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const seq = r.seq;
  const fwd = r.fwd;
  const right = r.right;
  const yaw = r.yaw;
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) return null;
  if (typeof fwd !== "number" || !Number.isFinite(fwd)) return null;
  if (typeof right !== "number" || !Number.isFinite(right)) return null;
  if (typeof yaw !== "number" || !Number.isFinite(yaw)) return null;
  return {
    seq,
    fwd: clamp(fwd, -1, 1),
    right: clamp(right, -1, 1),
    yaw,
    jump: r.jump === true,
    sprint: r.sprint === true,
  };
}

/**
 * Aplica UM input ao estado por `dt` segundos.
 * Função pura e determinística: cliente (prediction) e servidor (autoridade)
 * usam exatamente esta função.
 */
export function applyInput(s: SimState, input: PlayerInput, dt: number): void {
  s.yaw = input.yaw;

  // Direção relativa ao yaw. Yaw 0 olha para -Z (convenção do three.js).
  const fx = -Math.sin(input.yaw);
  const fz = -Math.cos(input.yaw);
  const rx = Math.cos(input.yaw);
  const rz = -Math.sin(input.yaw);

  let mx = fx * input.fwd + rx * input.right;
  let mz = fz * input.fwd + rz * input.right;
  const len = Math.hypot(mx, mz);
  if (len > 1) {
    mx /= len;
    mz /= len;
  }

  const speed = input.sprint ? SPRINT_SPEED : WALK_SPEED;
  s.x = clamp(s.x + mx * speed * dt, -MAP_HALF, MAP_HALF);
  s.z = clamp(s.z + mz * speed * dt, -MAP_HALF, MAP_HALF);

  const onGround = s.y <= 0 && s.vy <= 0;
  if (onGround && input.jump) s.vy = JUMP_SPEED;

  s.vy -= GRAVITY * dt;
  s.y += s.vy * dt;
  if (s.y <= 0) {
    s.y = 0;
    s.vy = 0;
  }
}
