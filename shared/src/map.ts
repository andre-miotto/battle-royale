import { MAP_HALF, PLAYER_RADIUS } from "./constants";

/**
 * Mapa fixo e determinístico: servidor e cliente geram exatamente o mesmo mapa a partir
 * desta função (gerador pseudoaleatório com semente), então nada do mapa trafega pela rede.
 *
 * Toda colisão é feita contra caixas alinhadas aos eixos (AABB) que vão do chão (y = 0)
 * até `top`. É simples, barata e suficiente: paredes, caixotes, pedras e troncos.
 */
export type BoxKind = "wall" | "crate" | "rock" | "trunk";

export interface Box {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  /** altura do topo (o chão é y = 0) */
  top: number;
  kind: BoxKind;
  /** variação de cor usada só pelo cliente */
  tint: number;
}

export interface Rect {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export interface Tree {
  x: number;
  z: number;
  size: number;
}

export interface GameMap {
  boxes: Box[];
  /** pegada das construções (piso e minimapa) */
  buildings: Rect[];
  trees: Tree[];
  /** trechos de estrada (só visual) */
  roads: Rect[];
}

/** PRNG determinístico (mulberry32): só operações inteiras, igual em qualquer motor JS. */
function mulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function build(): GameMap {
  const rand = mulberry32(20260601);
  const boxes: Box[] = [];
  const buildings: Rect[] = [];
  const trees: Tree[] = [];
  const roads: Rect[] = [];

  const add = (minX: number, maxX: number, minZ: number, maxZ: number, top: number, kind: BoxKind, tint = 0) =>
    boxes.push({ minX, maxX, minZ, maxZ, top, kind, tint });

  /** true se o retângulo (com folga) não encosta em nenhuma caixa nem estrada. */
  const free = (r: Rect, margin: number, avoidRoads = false) => {
    for (const b of boxes) {
      if (r.maxX + margin > b.minX && r.minX - margin < b.maxX && r.maxZ + margin > b.minZ && r.minZ - margin < b.maxZ)
        return false;
    }
    if (avoidRoads) {
      for (const d of roads) {
        if (r.maxX + margin > d.minX && r.minX - margin < d.maxX && r.maxZ + margin > d.minZ && r.minZ - margin < d.maxZ)
          return false;
      }
    }
    return true;
  };

  // ---------------------------------------------------------------- estradas
  roads.push({ minX: -2, maxX: 2, minZ: -62, maxZ: 62 }); // norte-sul
  roads.push({ minX: -62, maxX: 62, minZ: -2, maxZ: 2 }); // leste-oeste
  roads.push({ minX: -7, maxX: 7, minZ: -7, maxZ: 7 }); // praça central

  // ------------------------------------------------------------- construções
  const T = 0.4; // espessura das paredes
  const H = 3; // altura das paredes
  const DOOR = 2.6; // largura das portas

  /** parede ao longo de X, em z = zc, com porta opcional centrada em `gap`. */
  const wallX = (zc: number, x0: number, x1: number, gap: number | null, tint: number) => {
    if (gap === null) add(x0, x1, zc - T / 2, zc + T / 2, H, "wall", tint);
    else {
      add(x0, gap - DOOR / 2, zc - T / 2, zc + T / 2, H, "wall", tint);
      add(gap + DOOR / 2, x1, zc - T / 2, zc + T / 2, H, "wall", tint);
    }
  };
  /** parede ao longo de Z, em x = xc. */
  const wallZ = (xc: number, z0: number, z1: number, gap: number | null, tint: number) => {
    if (gap === null) add(xc - T / 2, xc + T / 2, z0, z1, H, "wall", tint);
    else {
      add(xc - T / 2, xc + T / 2, z0, gap - DOOR / 2, H, "wall", tint);
      add(xc - T / 2, xc + T / 2, gap + DOOR / 2, z1, H, "wall", tint);
    }
  };
  /** doors: letras n/s/l/o indicam em quais lados há porta (norte = -Z, leste = +X). */
  const house = (cx: number, cz: number, w: number, d: number, doors: string, tint: number) => {
    const x0 = cx - w / 2;
    const x1 = cx + w / 2;
    const z0 = cz - d / 2;
    const z1 = cz + d / 2;
    wallX(z0, x0, x1, doors.includes("n") ? cx : null, tint);
    wallX(z1, x0, x1, doors.includes("s") ? cx : null, tint);
    wallZ(x0, z0, z1, doors.includes("o") ? cz : null, tint);
    wallZ(x1, z0, z1, doors.includes("l") ? cz : null, tint);
    buildings.push({ minX: x0 - T / 2, maxX: x1 + T / 2, minZ: z0 - T / 2, maxZ: z1 + T / 2 });
  };

  // vila central
  house(-15, -13, 10, 8, "ns", 0);
  house(15, -13, 10, 8, "ns", 1);
  house(-15, 13, 10, 8, "ns", 2);
  house(15, 13, 10, 8, "nsl", 3);
  // galpão grande ao norte
  house(0, -36, 20, 12, "nsl", 4);
  // postos nos cantos e cabanas nas bordas
  house(-52, -52, 8, 8, "lo", 1);
  house(52, -52, 8, 8, "ns", 2);
  house(-52, 52, 8, 8, "ns", 3);
  house(52, 52, 8, 8, "lo", 0);
  house(-62, 0, 7, 7, "lo", 4);
  house(62, 0, 7, 7, "lo", 1);
  house(0, 58, 9, 7, "ns", 2);

  // muros baixos (1 m: dá para pular em cima)
  add(-30, -24, -28.2, -27.8, 1, "wall", 5);
  add(24, 30, 27.8, 28.2, 1, "wall", 5);
  add(-40.2, -39.8, 20, 28, 1, "wall", 5);
  add(39.8, 40.2, -28, -20, 1, "wall", 5);

  // --------------------------------------------------------------- caixotes
  // degrau de 1 m + caixote de 2 m: dá para escalar pulando duas vezes
  const crates = (x: number, z: number) => {
    const area: Rect = { minX: x - 0.5, maxX: x + 2, minZ: z - 0.5, maxZ: z + 3 };
    if (!free(area, 0.5)) return;
    add(x - 0.5, x + 0.5, z - 0.5, z + 0.5, 1, "crate", 0);
    add(x + 0.5, x + 1.5, z - 0.5, z + 0.5, 1, "crate", 1);
    add(x - 0.1, x + 1.9, z + 0.9, z + 2.9, 2, "crate", 2);
  };
  const crateSpots: [number, number][] = [
    [-6, -4], [8, 6], [-26, 30], [28, -24], [-36, -8], [38, 12], [-8, 40], [12, -54],
    [-46, -30], [48, 30], [4, 24], [-28, -46], [30, -40], [-34, 44], [22, 46], [-20, -24],
  ];
  for (const [x, z] of crateSpots) crates(x, z);

  // ----------------------------------------------------------------- pedras
  const rocks = (x: number, z: number, w: number, d: number, h: number) => {
    const area: Rect = { minX: x - w / 2, maxX: x + w / 2, minZ: z - d / 2, maxZ: z + d / 2 };
    if (!free(area, 1.5, true)) return;
    add(area.minX, area.maxX, area.minZ, area.maxZ, h, "rock", 0);
    // pedra menor em cima, para o contorno não parecer uma caixa
    add(x - w * 0.28, x + w * 0.28, z - d * 0.28, z + d * 0.28, h + h * 0.55, "rock", 1);
  };
  const rockSpots: [number, number, number, number, number][] = [
    [-30, 10, 4, 3.4, 1.8], [34, -6, 3.6, 4, 1.6], [20, 34, 4.4, 3.6, 2], [-22, -36, 3.4, 3.4, 1.7],
    [-44, 24, 4, 4, 2.2], [46, -42, 4.6, 3.6, 1.8], [8, 46, 3.6, 3, 1.6], [-8, -56, 4, 3.6, 2],
    [58, 24, 3.4, 3.4, 1.8], [-58, -26, 4, 3.4, 2.2], [26, -60, 3.8, 3.4, 1.7], [-14, 62, 3.6, 4, 2],
  ];
  for (const [x, z, w, d, h] of rockSpots) rocks(x, z, w, d, h);

  // ---------------------------------------------------------------- árvores
  let tries = 0;
  while (trees.length < 80 && tries < 1500) {
    tries++;
    const x = (rand() * 2 - 1) * (MAP_HALF - 4);
    const z = (rand() * 2 - 1) * (MAP_HALF - 4);
    const size = 0.85 + rand() * 0.55;
    if (Math.abs(x) < 9 && Math.abs(z) < 9) continue; // praça central livre
    const half = 0.3 * size;
    const r: Rect = { minX: x - half, maxX: x + half, minZ: z - half, maxZ: z + half };
    if (!free(r, 2.2, true)) continue;
    if (trees.some((t) => Math.hypot(t.x - x, t.z - z) < 4)) continue;
    trees.push({ x, z, size });
    add(r.minX, r.maxX, r.minZ, r.maxZ, 6, "trunk", 0);
  }

  return { boxes, buildings, trees, roads };
}

export const MAP: GameMap = build();

// ------------------------------------------------------- grade espacial simples
// Cada célula guarda as caixas que chegam perto dela, então a colisão só testa vizinhas.
const CELL = 8;
const GN = Math.ceil((MAP_HALF * 2) / CELL);
const cells: number[][] = Array.from({ length: GN * GN }, () => []);
const cellOf = (v: number) => Math.min(GN - 1, Math.max(0, Math.floor((v + MAP_HALF) / CELL)));
{
  const m = PLAYER_RADIUS + 0.6; // folga para raio do jogador + margem da câmera
  MAP.boxes.forEach((b, i) => {
    for (let iz = cellOf(b.minZ - m); iz <= cellOf(b.maxZ + m); iz++) {
      for (let ix = cellOf(b.minX - m); ix <= cellOf(b.maxX + m); ix++) cells[ix + iz * GN].push(i);
    }
  });
}

/** Índices (em MAP.boxes) das caixas que podem tocar um jogador em (x, z). */
export function nearbyBoxes(x: number, z: number): readonly number[] {
  return cells[cellOf(x) + cellOf(z) * GN];
}

/** true se o ponto (com margem) está dentro de algum sólido. Usado pela câmera. */
export function solidAt(x: number, y: number, z: number, margin = 0): boolean {
  for (const i of nearbyBoxes(x, z)) {
    const b = MAP.boxes[i];
    if (
      x > b.minX - margin &&
      x < b.maxX + margin &&
      z > b.minZ - margin &&
      z < b.maxZ + margin &&
      y < b.top + margin
    )
      return true;
  }
  return false;
}

/** Escolhe um ponto de nascimento livre perto do centro. */
export function findSpawn(rand: () => number, range = 26): { x: number; z: number } {
  for (let i = 0; i < 60; i++) {
    const x = (rand() * 2 - 1) * range;
    const z = (rand() * 2 - 1) * range;
    let ok = true;
    for (const j of nearbyBoxes(x, z)) {
      const b = MAP.boxes[j];
      if (x > b.minX - 1.5 && x < b.maxX + 1.5 && z > b.minZ - 1.5 && z < b.maxZ + 1.5) {
        ok = false;
        break;
      }
    }
    if (ok) return { x, z };
  }
  return { x: 0, z: 0 }; // praça central: sempre livre
}
