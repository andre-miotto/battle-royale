import { GRAVITY, INVENTORY_SLOTS, JUMP_SPEED, MAP_HALF, PLAYER_RADIUS, SPRINT_SPEED, WALK_SPEED } from "./constants";
import { MAP, nearbyBoxes } from "./map";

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
  /** radianos; > 0 = olhando para cima */
  pitch: number;
  jump: boolean;
  sprint: boolean;
  /** gatilho apertado neste tick */
  fire: boolean;
  /** pedido de recarga (um input só, na hora em que a tecla é apertada) */
  reload: boolean;
  /** slot de arma desejado (0..4) ou -1 para manter o atual */
  slot: number;
  /** câmera em 1ª pessoa (o servidor precisa saber para calcular a mira) */
  fp: boolean;
  /** botão de mira (ADS) apertado: reduz a dispersão do disparo */
  ads: boolean;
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
    pitch: typeof r.pitch === "number" && Number.isFinite(r.pitch) ? clamp(r.pitch, -1.5, 1.5) : 0,
    jump: r.jump === true,
    sprint: r.sprint === true,
    fire: r.fire === true,
    reload: r.reload === true,
    slot: typeof r.slot === "number" && Number.isInteger(r.slot) && r.slot >= 0 && r.slot < INVENTORY_SLOTS ? r.slot : -1,
    fp: r.fp === true,
    ads: r.ads === true,
  };
}

/** Folga para "colar" no topo de uma caixa e para o chão ser reconhecido. */
const EPS = 0.01;
const STEP = 0.05;
/** Quanto do círculo pode ficar para fora da borda de uma caixa e ainda contar como apoio. */
const EDGE = 0.2;

/**
 * Empurra o jogador (círculo no plano XZ) para fora das caixas que o atingem.
 * Só bloqueia caixas cujo topo está acima dos pés: quem está em cima de uma caixa passa por ela.
 * Empurrar em vez de cancelar o movimento faz o jogador deslizar pelas paredes.
 */
function pushOut(s: SimState): void {
  const R = PLAYER_RADIUS;
  for (let iter = 0; iter < 3; iter++) {
    let moved = false;
    for (const i of nearbyBoxes(s.x, s.z)) {
      const b = MAP.boxes[i];
      if (s.y >= b.top - EPS) continue;
      const cx = clamp(s.x, b.minX, b.maxX);
      const cz = clamp(s.z, b.minZ, b.maxZ);
      const dx = s.x - cx;
      const dz = s.z - cz;
      const d2 = dx * dx + dz * dz;
      if (d2 >= R * R) continue;
      if (d2 > 1e-9) {
        const k = (R - Math.sqrt(d2)) / Math.sqrt(d2);
        s.x += dx * k;
        s.z += dz * k;
      } else {
        // centro dentro da caixa: sai pelo lado mais próximo
        const l = s.x - b.minX;
        const r = b.maxX - s.x;
        const u = s.z - b.minZ;
        const d = b.maxZ - s.z;
        const m = Math.min(l, r, u, d);
        if (m === l) s.x = b.minX - R;
        else if (m === r) s.x = b.maxX + R;
        else if (m === u) s.z = b.minZ - R;
        else s.z = b.maxZ + R;
      }
      moved = true;
    }
    if (!moved) break;
  }
}

/** Altura do chão sob o jogador: 0, ou o topo da caixa mais alta em que ele pode estar apoiado. */
function groundAt(s: SimState): number {
  let g = 0;
  for (const i of nearbyBoxes(s.x, s.z)) {
    const b = MAP.boxes[i];
    if (
      b.top > g &&
      b.top <= s.y + STEP &&
      s.x >= b.minX - EDGE &&
      s.x <= b.maxX + EDGE &&
      s.z >= b.minZ - EDGE &&
      s.z <= b.maxZ + EDGE
    )
      g = b.top;
  }
  return g;
}

/**
 * Aplica UM input ao estado por `dt` segundos.
 * Função pura e determinística: cliente (prediction) e servidor (autoridade)
 * usam exatamente esta função, inclusive a colisão com o mapa.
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
  const lim = MAP_HALF - PLAYER_RADIUS;
  s.x = clamp(s.x + mx * speed * dt, -lim, lim);
  s.z = clamp(s.z + mz * speed * dt, -lim, lim);
  pushOut(s);

  const ground = groundAt(s);
  if (s.y <= ground + 1e-4 && s.vy <= 0 && input.jump) s.vy = JUMP_SPEED;

  s.vy -= GRAVITY * dt;
  s.y += s.vy * dt;
  if (s.y <= ground && s.vy <= 0) {
    s.y = ground;
    s.vy = 0;
  }
}
