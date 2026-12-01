/**
 * Boneco procedural (sem modelos externos) + modelos das 5 armas + animações.
 *
 * Estrutura (frente = -Z, direita = +X):
 *   root (pés, yaw)
 *   ├─ shadow                      sombra falsa (blob) para "ancorar" o boneco no chão
 *   └─ body (queda ao morrer, balanço da corrida)
 *      ├─ lower (yaw das pernas)   pélvis + 2 pernas (quadril → joelho)
 *      └─ upper (cintura)          torso, cabeça, 2 braços (IK) e o "aimPivot" da arma
 *
 * Braços: IK de 2 ossos até duas âncoras da arma (empunhadura e apoio), então a mão sempre
 * encosta na arma, em qualquer animação (recuo, recarga, troca).
 */
import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import { Rarity, WEAPONS } from "@br/shared";

export const RARITY_HEX: Record<Rarity, number> = {
  common: 0xb7c0cc,
  uncommon: 0x5fd068,
  rare: 0x4aa8ff,
  epic: 0xb866ff,
  legendary: 0xffb02e,
};

type V3 = [number, number, number];
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (a: number, b: number, v: number) => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
function lerpAngle(a: number, b: number, t: number) {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

// ============================================================ modelos de arma
interface WeaponModel {
  root: THREE.Group;
  /** posições em coordenadas do modelo (frente = -Z) */
  grip: V3;
  fore: V3;
  mag: V3;
  muzzle: V3;
}

const M = {
  dark: new THREE.MeshLambertMaterial({ color: 0x1c2027 }),
  /** metal escuro (corpo): brilho suave para parecer aço e não plástico */
  gun: new THREE.MeshPhongMaterial({ color: 0x353c47, specular: 0x6a7482, shininess: 55 }),
  steel: new THREE.MeshPhongMaterial({ color: 0x9aa4b2, specular: 0xdfe6ef, shininess: 90 }),
  polymer: new THREE.MeshLambertMaterial({ color: 0x23272e }),
  wood: new THREE.MeshPhongMaterial({ color: 0x7a4a28, specular: 0x3a2412, shininess: 22 }),
  rubber: new THREE.MeshLambertMaterial({ color: 0x121418 }),
  lens: new THREE.MeshBasicMaterial({ color: 0x66e0ff }),
  glass: new THREE.MeshBasicMaterial({ color: 0x4fb8ff, transparent: true, opacity: 0.35, depthWrite: false, side: THREE.DoubleSide }),
};
const accentMats: Partial<Record<Rarity, THREE.MeshLambertMaterial>> = {};
const accent = (r: Rarity) => (accentMats[r] ??= new THREE.MeshLambertMaterial({ color: RARITY_HEX[r] }));

const rb = (w: number, h: number, d: number, r = 0.012) =>
  new RoundedBoxGeometry(w, h, d, 2, Math.min(r, w / 2 - 0.001, h / 2 - 0.001, d / 2 - 0.001));
/** cilindro deitado ao longo de Z */
const cyl = (r: number, len: number, seg = 10) => {
  const g = new THREE.CylinderGeometry(r, r, len, seg);
  g.rotateX(Math.PI / 2);
  return g;
};
function put(parent: THREE.Object3D, g: THREE.BufferGeometry, m: THREE.Material, x: number, y: number, z: number, rx = 0) {
  const mesh = new THREE.Mesh(g, m);
  mesh.position.set(x, y, z);
  mesh.rotation.x = rx;
  parent.add(mesh);
  return mesh;
}

function buildWeapon(id: string): WeaponModel {
  const def = WEAPONS[id];
  const a = accent(def.rarity);
  const g = new THREE.Group();
  const B = (w: number, h: number, d: number, m: THREE.Material, x: number, y: number, z: number, rx = 0, r = 0.01) => put(g, rb(w, h, d, r), m, x, y, z, rx);
  const C = (r: number, len: number, m: THREE.Material, x: number, y: number, z: number, seg = 12) => put(g, cyl(r, len, seg), m, x, y, z);
  /** caixa que gira em torno do TOPO (cabos e pentes encostam no corpo da arma); devolve o centro da base */
  const T = (w: number, h: number, d: number, m: THREE.Material, x: number, yTop: number, z: number, rx: number, r = 0.01): [number, number] => {
    const geo = rb(w, h, d, r);
    geo.translate(0, -h / 2, 0);
    const mesh = new THREE.Mesh(geo, m);
    mesh.position.set(x, yTop, z);
    mesh.rotation.x = rx;
    g.add(mesh);
    return [yTop - h * Math.cos(rx), z - h * Math.sin(rx)];
  };
  /** pente curvo em dois trechos */
  const curved = (w: number, d: number, m: THREE.Material, x: number, yTop: number, z: number, h1: number, r1: number, h2: number, r2: number) => {
    const [y2, z2] = T(w, h1, d, m, x, yTop, z, r1);
    T(w, h2, d, m, x, y2 + 0.004, z2, r2);
  };
  /** mira red dot: carcaça, aro escuro e lente azulada */
  const dot = (x: number, y: number, z: number, s = 1) => {
    const h = 0.05 * s;
    B(0.05 * s, 0.012, 0.085 * s, M.steel, x, y, z, 0, 0.004); // base
    B(0.008 * s, h, 0.07 * s, M.polymer, x - 0.021 * s, y + h / 2 + 0.006, z, 0, 0.003); // paredes laterais
    B(0.008 * s, h, 0.07 * s, M.polymer, x + 0.021 * s, y + h / 2 + 0.006, z, 0, 0.003);
    B(0.05 * s, 0.01 * s, 0.075 * s, M.polymer, x, y + h + 0.008, z, 0, 0.004); // teto
    // aro aberto de cada lado da lente (nada tampa a visão por dentro)
    for (const dz of [-0.036, 0.036]) {
      B(0.046 * s, 0.008 * s, 0.008 * s, M.polymer, x, y + h + 0.002, z + dz * s, 0, 0.002);
      B(0.046 * s, 0.008 * s, 0.008 * s, M.polymer, x, y + 0.01, z + dz * s, 0, 0.002);
    }
    put(g, new THREE.PlaneGeometry(0.034 * s, 0.034 * s), M.glass, x, y + h / 2 + 0.006, z - 0.03 * s);
  };
  const rail = (x: number, y: number, z0: number, z1: number, step = 0.028) => {
    B(0.03, 0.012, z1 - z0, M.steel, x, y, (z0 + z1) / 2, 0, 0.003);
    for (let z = z0 + 0.012; z < z1 - 0.006; z += step) B(0.034, 0.008, 0.009, M.dark, x, y + 0.004, z, 0, 0.002);
  };
  switch (def.kind) {
    case "pistol": {
      B(0.04, 0.052, 0.235, M.gun, 0, 0.032, -0.085, 0, 0.012); // ferrolho
      B(0.036, 0.008, 0.2, M.steel, 0, 0.06, -0.09, 0, 0.002); // topo do ferrolho
      B(0.044, 0.014, 0.1, M.dark, 0, 0.012, -0.12, 0, 0.004); // armação aparente
      B(0.01, 0.03, 0.03, M.dark, 0.021, 0.05, -0.05, 0, 0.003); // janela de ejeção
      for (let i = 0; i < 4; i++) B(0.044, 0.04, 0.006, M.dark, 0, 0.03, -0.02 + i * 0.012, 0, 0.002); // serrilha traseira
      B(0.012, 0.012, 0.012, M.dark, 0, 0.062, 0.03, 0, 0.002); // massa de mira traseira
      B(0.008, 0.012, 0.012, M.dark, 0, 0.062, -0.19, 0, 0.002); // massa de mira
      const [pgy, pgz] = T(0.038, 0.115, 0.055, M.polymer, 0, 0.012, 0.0, -0.2, 0.012); // empunhadura
      B(0.042, 0.016, 0.062, a, 0, pgy - 0.004, pgz, -0.2, 0.004); // base do carregador (cor da raridade)
      B(0.034, 0.02, 0.085, M.polymer, 0, -0.01, -0.045, 0, 0.007); // guarda-mato
      B(0.006, 0.03, 0.01, M.steel, 0, -0.018, -0.02, -0.2, 0.002); // gatilho
      C(0.011, 0.04, M.dark, 0, 0.03, -0.213);
      return { root: g, grip: [0, -0.05, 0.03], fore: [-0.03, -0.085, 0.045], mag: [0, -0.1, 0.03], muzzle: [0, 0.03, -0.24] };
    }
    case "smg": {
      B(0.058, 0.086, 0.3, M.gun, 0, 0.02, -0.08, 0, 0.014); // corpo
      B(0.05, 0.05, 0.17, M.polymer, 0, 0.03, -0.285, 0, 0.012); // guarda-mão
      for (let i = 0; i < 4; i++) B(0.052, 0.012, 0.022, M.dark, 0, 0.034, -0.23 - i * 0.034, 0, 0.003); // ventilação
      B(0.062, 0.016, 0.3, a, 0, 0.068, -0.12, 0, 0.005); // faixa de raridade
      C(0.013, 0.12, M.dark, 0, 0.026, -0.4);
      C(0.021, 0.08, M.steel, 0, 0.026, -0.46); // supressor
      curved(0.034, 0.05, M.polymer, 0, -0.02, -0.075, 0.12, 0.05, 0.1, 0.4); // pente curvo
      T(0.04, 0.1, 0.05, M.polymer, 0, -0.015, 0.075, -0.26, 0.012); // empunhadura
      B(0.012, 0.04, 0.16, M.steel, 0.02, 0.012, 0.2, 0, 0.003); // coronha dobrável (aramado)
      B(0.012, 0.04, 0.16, M.steel, -0.02, 0.012, 0.2, 0, 0.003);
      B(0.05, 0.075, 0.025, M.polymer, 0, 0.012, 0.285, 0, 0.008); // apoio do ombro
      rail(0, 0.1, -0.2, 0.06, 0.03);
      dot(0, 0.106, -0.07, 0.9);
      return { root: g, grip: [0, -0.08, 0.075], fore: [0, -0.06, -0.26], mag: [0, -0.16, -0.085], muzzle: [0, 0.026, -0.5] };
    }
    case "rifle": {
      B(0.064, 0.098, 0.3, M.gun, 0, 0.02, 0.02, 0, 0.012); // caixa da culatra
      B(0.058, 0.07, 0.36, M.polymer, 0, 0.018, -0.35, 0, 0.012); // guarda-mão
      B(0.066, 0.045, 0.2, a, 0, 0.003, -0.4, 0, 0.012); // inserção colorida (raridade)
      for (let i = 0; i < 5; i++) B(0.062, 0.014, 0.018, M.dark, 0, 0.048, -0.22 - i * 0.055, 0, 0.003); // ventilação
      C(0.013, 0.3, M.dark, 0, 0.03, -0.69);
      C(0.021, 0.075, M.steel, 0, 0.03, -0.84); // quebra-chama
      B(0.03, 0.012, 0.06, M.steel, 0, 0.1, 0.02, 0, 0.003); // alça de mira traseira
      B(0.012, 0.075, 0.012, M.dark, 0, 0.068, -0.64, 0, 0.002); // massa de mira (com poste)
      rail(0, 0.077, -0.22, 0.16, 0.03);
      dot(0, 0.083, -0.06, 1);
      B(0.012, 0.02, 0.035, M.steel, -0.04, 0.045, -0.02, 0, 0.003); // manete de carregar
      curved(0.036, 0.062, M.polymer, 0, -0.025, -0.08, 0.13, 0.05, 0.1, 0.4); // pente curvo
      T(0.04, 0.105, 0.05, M.polymer, 0, -0.02, 0.09, -0.28, 0.012); // empunhadura
      B(0.044, 0.07, 0.15, M.polymer, 0, 0.0, 0.25, 0, 0.014); // pescoço da coronha
      B(0.05, 0.115, 0.16, M.polymer, 0, -0.012, 0.39, 0.07, 0.018); // corpo da coronha
      B(0.052, 0.03, 0.12, a, 0, 0.05, 0.38, 0.07, 0.008); // apoio de bochecha (cor)
      B(0.054, 0.13, 0.03, M.rubber, 0, -0.016, 0.475, 0.07, 0.01); // soleira
      return { root: g, grip: [0, -0.09, 0.09], fore: [0, -0.04, -0.3], mag: [0, -0.17, -0.1], muzzle: [0, 0.03, -0.9] };
    }
    case "shotgun": {
      B(0.062, 0.09, 0.3, M.gun, 0, 0.02, 0.0, 0, 0.012); // receptor
      C(0.021, 0.62, M.steel, 0, 0.04, -0.5); // cano
      C(0.016, 0.45, M.dark, 0, -0.018, -0.46); // tubo do carregador
      B(0.07, 0.062, 0.17, M.wood, 0, -0.012, -0.34, 0, 0.022); // pump de madeira
      for (let i = 0; i < 4; i++) B(0.074, 0.01, 0.01, M.dark, 0, -0.012, -0.405 + i * 0.03, 0, 0.002);
      B(0.012, 0.012, 0.012, M.steel, 0, 0.068, -0.8, 0, 0.002); // massa de mira
      C(0.0125, 0.012, a, 0.032, 0.014, -0.06); // cartuchos de reserva (cor)
      C(0.0125, 0.012, a, 0.032, 0.014, -0.085);
      C(0.0125, 0.012, a, 0.032, 0.014, -0.11);
      T(0.04, 0.1, 0.05, M.polymer, 0, -0.02, 0.075, -0.25, 0.012); // empunhadura
      B(0.046, 0.075, 0.16, M.wood, 0, 0.0, 0.24, 0, 0.016); // pescoço da coronha
      B(0.052, 0.12, 0.17, M.wood, 0, -0.02, 0.385, 0.09, 0.02); // coronha de madeira
      B(0.054, 0.13, 0.03, M.rubber, 0, -0.025, 0.47, 0.09, 0.01);
      B(0.062, 0.016, 0.2, a, 0, 0.07, -0.02, 0, 0.005);
      return { root: g, grip: [0, -0.085, 0.075], fore: [0, -0.06, -0.34], mag: [0, -0.04, -0.02], muzzle: [0, 0.04, -0.82] };
    }
    case "sniper": {
      B(0.06, 0.09, 0.42, M.gun, 0, 0.02, -0.04, 0, 0.012); // receptor
      C(0.014, 0.8, M.dark, 0, 0.032, -0.76); // cano
      C(0.021, 0.16, M.steel, 0, 0.032, -1.12); // freio de boca
      for (let i = 0; i < 3; i++) B(0.052, 0.01, 0.014, M.dark, 0, 0.032, -1.07 - i * 0.045, 0, 0.002);
      B(0.052, 0.07, 0.3, M.polymer, 0, 0.01, -0.46, 0, 0.012); // guarda-mão
      C(0.03, 0.3, M.dark, 0, 0.125, -0.1); // corpo da luneta
      C(0.038, 0.07, M.dark, 0, 0.125, -0.27); // sino da objetiva
      C(0.034, 0.006, M.lens, 0, 0.125, -0.307);
      C(0.034, 0.05, a, 0, 0.125, -0.24, 14); // aro colorido
      C(0.034, 0.05, M.dark, 0, 0.125, 0.07); // ocular
      C(0.012, 0.022, M.steel, 0, 0.17, -0.1); // torre de elevação
      C(0.012, 0.022, M.steel, 0.045, 0.125, -0.1, 10).rotation.z = Math.PI / 2; // torre lateral (deriva)
      B(0.02, 0.05, 0.04, M.steel, 0, 0.078, -0.05, 0, 0.004); // anéis de montagem
      B(0.02, 0.05, 0.04, M.steel, 0, 0.078, -0.2, 0, 0.004);
      C(0.008, 0.07, M.steel, 0.07, 0.04, 0.06).rotation.z = Math.PI / 2; // cabo do ferrolho
      put(g, new THREE.SphereGeometry(0.016, 8, 6), M.rubber, 0.108, 0.04, 0.06);
      T(0.034, 0.09, 0.06, M.polymer, 0, -0.02, -0.04, 0.08, 0.01); // pente curto
      T(0.04, 0.105, 0.05, M.polymer, 0, -0.02, 0.1, -0.28, 0.012); // empunhadura
      B(0.046, 0.075, 0.16, M.polymer, 0, 0.0, 0.26, 0, 0.016); // pescoço da coronha
      B(0.054, 0.13, 0.26, M.polymer, 0, -0.02, 0.45, 0.06, 0.022); // coronha
      B(0.056, 0.04, 0.2, a, 0, 0.065, 0.45, 0.06, 0.012); // apoio de bochecha
      B(0.058, 0.14, 0.03, M.rubber, 0, -0.025, 0.585, 0.06, 0.01);
      T(0.008, 0.12, 0.008, M.steel, -0.034, -0.025, -0.5, 0.55, 0.002); // bipé dobrado
      T(0.008, 0.12, 0.008, M.steel, 0.034, -0.025, -0.5, 0.55, 0.002);
      return { root: g, grip: [0, -0.09, 0.1], fore: [0, -0.04, -0.3], mag: [0, -0.12, -0.05], muzzle: [0, 0.032, -1.2] };
    }
  }
  return { root: g, grip: [0, 0, 0], fore: [0, 0, 0], mag: [0, 0, 0], muzzle: [0, 0, 0] };
}

const modelCache = new Map<string, WeaponModel>();
function weaponModel(id: string): WeaponModel | null {
  if (!WEAPONS[id]) return null;
  let m = modelCache.get(id);
  if (!m) {
    m = buildWeapon(id);
    modelCache.set(id, m);
  }
  return m;
}

// ================================================================== boneco
const ARM_L = 0.34;
const DOWN = new THREE.Vector3(0, -1, 0);
const SKIN = [0xf2c9a0, 0xe0ac7e, 0xc68a5c, 0x9c6a43, 0x6e4a30, 0xf6d7b8];

interface Geos {
  torso: THREE.BufferGeometry;
  vest: THREE.BufferGeometry;
  pack: THREE.BufferGeometry;
  pelvis: THREE.BufferGeometry;
  head: THREE.BufferGeometry;
  neck: THREE.BufferGeometry;
  cap: THREE.BufferGeometry;
  goggles: THREE.BufferGeometry;
  strip: THREE.BufferGeometry;
  thigh: THREE.BufferGeometry;
  shin: THREE.BufferGeometry;
  shoe: THREE.BufferGeometry;
  upperArm: THREE.BufferGeometry;
  foreArm: THREE.BufferGeometry;
  hand: THREE.BufferGeometry;
  pad: THREE.BufferGeometry;
  shadow: THREE.BufferGeometry;
}
let G: Geos | null = null;
function geos(): Geos {
  if (G) return G;
  const t = <T extends THREE.BufferGeometry>(g: T, x: number, y: number, z: number) => (g.translate(x, y, z), g);
  G = {
    torso: t(new RoundedBoxGeometry(0.4, 0.52, 0.24, 3, 0.09), 0, 0.26, 0),
    vest: t(new RoundedBoxGeometry(0.44, 0.3, 0.275, 2, 0.06), 0, 0.31, 0),
    pack: t(new RoundedBoxGeometry(0.3, 0.36, 0.13, 2, 0.05), 0, 0.27, 0.19),
    pelvis: t(new RoundedBoxGeometry(0.37, 0.2, 0.235, 2, 0.07), 0, 0.86, 0),
    head: t(new RoundedBoxGeometry(0.235, 0.25, 0.235, 3, 0.095), 0, 0.13, 0),
    neck: t(new THREE.CylinderGeometry(0.05, 0.055, 0.1, 8), 0, 0.03, 0),
    cap: t(new THREE.SphereGeometry(0.136, 12, 8, 0, Math.PI * 2, 0, Math.PI / 2), 0, 0.17, 0),
    goggles: t(new RoundedBoxGeometry(0.215, 0.075, 0.05, 2, 0.02), 0, 0.15, -0.108),
    strip: t(new THREE.BoxGeometry(0.17, 0.028, 0.012), 0, 0.15, -0.136),
    thigh: t(new THREE.CapsuleGeometry(0.082, 0.3, 3, 8), 0, -0.23, 0),
    shin: t(new THREE.CapsuleGeometry(0.07, 0.26, 3, 8), 0, -0.2, 0),
    shoe: t(new RoundedBoxGeometry(0.15, 0.09, 0.28, 2, 0.035), 0, -0.42, -0.05),
    upperArm: t(new THREE.CapsuleGeometry(0.06, 0.22, 3, 8), 0, -0.17, 0),
    foreArm: t(new THREE.CapsuleGeometry(0.05, 0.24, 3, 8), 0, -0.17, 0),
    hand: t(new THREE.SphereGeometry(0.057, 8, 6), 0, -ARM_L, 0),
    pad: new THREE.SphereGeometry(0.08, 8, 6),
    shadow: (() => {
      const c = new THREE.CircleGeometry(0.5, 16);
      c.rotateX(-Math.PI / 2);
      return c;
    })(),
  };
  return G;
}

const shoeMat = new THREE.MeshLambertMaterial({ color: 0x20242c });
const gloveMat = new THREE.MeshLambertMaterial({ color: 0x1d2128 });
const goggleMat = new THREE.MeshLambertMaterial({ color: 0x10141a });
const shadowMat = new THREE.MeshBasicMaterial({
  color: 0x000000,
  transparent: true,
  opacity: 0.26,
  depthWrite: false,
  polygonOffset: true,
  polygonOffsetFactor: -3,
  polygonOffsetUnits: -3,
});

let flashTex: THREE.CanvasTexture | null = null;
function flashTexture(): THREE.CanvasTexture {
  if (flashTex) return flashTex;
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d")!;
  const grd = g.createRadialGradient(32, 32, 0, 32, 32, 30);
  grd.addColorStop(0, "rgba(255,252,235,1)");
  grd.addColorStop(0.16, "rgba(255,226,150,.95)");
  grd.addColorStop(0.42, "rgba(255,160,60,.35)");
  grd.addColorStop(1, "rgba(255,110,20,0)");
  g.fillStyle = grd;
  g.fillRect(0, 0, 64, 64);
  // dois "petalas" curtos e irregulares (clarão de boca, não estrela)
  g.globalCompositeOperation = "lighter";
  g.fillStyle = "rgba(255,214,130,.7)";
  for (const [ang, len] of [[0.3, 27], [Math.PI + 0.5, 20]] as const) {
    g.save();
    g.translate(32, 32);
    g.rotate(ang);
    g.beginPath();
    g.moveTo(-len, 0);
    g.lineTo(0, -3);
    g.lineTo(len, 0);
    g.lineTo(0, 3);
    g.fill();
    g.restore();
  }
  flashTex = new THREE.CanvasTexture(c);
  flashTex.colorSpace = THREE.SRGBColorSpace;
  return flashTex;
}

interface Leg {
  hip: THREE.Group;
  knee: THREE.Group;
}
interface Arm {
  shoulder: THREE.Group;
  elbow: THREE.Group;
  side: number;
}

export interface RigPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  fp: boolean;
  alive: boolean;
  /** 0..1: quanto o jogador está mirando (só o local) */
  ads?: number;
}

const SWAP_SEC = 0.34;

export class CharacterRig {
  readonly root = new THREE.Group();
  private body = new THREE.Group();
  private lower = new THREE.Group();
  private upper = new THREE.Group();
  private torsoG = new THREE.Group();
  private headG = new THREE.Group();
  private aimPivot = new THREE.Group();
  private holder = new THREE.Group();
  private legs: Leg[] = [];
  private arms: Arm[] = [];
  private gripA = new THREE.Object3D();
  private foreA = new THREE.Object3D();
  private magA = new THREE.Object3D();
  private muzzleA = new THREE.Object3D();
  private flash: THREE.Sprite;
  private models = new Map<string, THREE.Group>();
  private current: THREE.Group | null = null;
  private weaponId = "";
  private mats: THREE.Material[] = [];

  // estado de animação
  private time = Math.random() * 10;
  private phase = 0;
  private legYaw = 0;
  private air = 0;
  private sv = new THREE.Vector3();
  private last = new THREE.Vector3();
  private hasLast = false;
  private recoil = 0;
  private kick = 0.5;
  private flashT = 0;
  private reloadT = -1;
  private reloadDur = 1;
  private swapT = 1;
  private deathT = 0;
  private dead = false;
  private lastStepIdx = 0;
  private fp = false;
  /** chamado a cada pé que toca o chão; `speed` em m/s */
  onStep: ((speed: number) => void) | null = null;

  private tA = new THREE.Vector3();
  private tB = new THREE.Vector3();
  private tC = new THREE.Vector3();
  private tD = new THREE.Vector3();
  private tE = new THREE.Vector3();
  private tF = new THREE.Vector3();
  private tQ = new THREE.Quaternion();

  constructor(hue: number) {
    const g = geos();
    const own = <T extends THREE.Material>(m: T): T => (this.mats.push(m), m);
    const skin = own(new THREE.MeshLambertMaterial({ color: SKIN[Math.floor(hue) % SKIN.length] }));
    const shirt = own(new THREE.MeshLambertMaterial({ color: new THREE.Color().setHSL(hue / 360, 0.68, 0.5) }));
    const pants = own(new THREE.MeshLambertMaterial({ color: new THREE.Color().setHSL(((hue + 215) % 360) / 360, 0.3, 0.27) }));
    const vestM = own(new THREE.MeshLambertMaterial({ color: new THREE.Color().setHSL(((hue + 35) % 360) / 360, 0.8, 0.6) }));
    const packM = own(new THREE.MeshLambertMaterial({ color: new THREE.Color().setHSL(hue / 360, 0.5, 0.33) }));
    const stripM = own(new THREE.MeshBasicMaterial({ color: new THREE.Color().setHSL(((hue + 35) % 360) / 360, 1, 0.65) }));

    this.root.add(this.body);
    const shadow = new THREE.Mesh(g.shadow, shadowMat);
    shadow.position.y = 0.03;
    shadow.scale.set(1, 1, 0.9);
    this.root.add(shadow);

    // ---- pernas e pélvis
    this.body.add(this.lower);
    this.lower.add(new THREE.Mesh(g.pelvis, pants));
    for (const sx of [-1, 1]) {
      const hip = new THREE.Group();
      hip.position.set(sx * 0.1, 0.9, 0);
      hip.add(new THREE.Mesh(g.thigh, pants));
      const knee = new THREE.Group();
      knee.position.y = -0.44;
      knee.add(new THREE.Mesh(g.shin, pants));
      knee.add(new THREE.Mesh(g.shoe, shoeMat));
      hip.add(knee);
      this.lower.add(hip);
      this.legs.push({ hip, knee });
    }

    // ---- tronco, cabeça
    this.body.add(this.upper);
    this.upper.position.y = 0.92;
    this.upper.add(this.torsoG);
    this.torsoG.add(new THREE.Mesh(g.torso, shirt));
    this.torsoG.add(new THREE.Mesh(g.vest, vestM));
    this.torsoG.add(new THREE.Mesh(g.pack, packM));
    for (const sx of [-1, 1]) {
      const pad = new THREE.Mesh(g.pad, vestM);
      pad.position.set(sx * 0.27, 0.46, 0);
      pad.scale.set(1, 0.8, 1);
      this.torsoG.add(pad);
    }
    this.upper.add(this.headG);
    this.headG.position.y = 0.55;
    this.headG.add(new THREE.Mesh(g.neck, skin));
    this.headG.add(new THREE.Mesh(g.head, skin));
    this.headG.add(new THREE.Mesh(g.cap, vestM));
    this.headG.add(new THREE.Mesh(g.goggles, goggleMat));
    this.headG.add(new THREE.Mesh(g.strip, stripM));

    // ---- braços (IK)
    for (const side of [-1, 1]) {
      const shoulder = new THREE.Group();
      shoulder.position.set(side * 0.27, 0.46, 0);
      shoulder.add(new THREE.Mesh(g.upperArm, shirt));
      const elbow = new THREE.Group();
      elbow.position.y = -ARM_L;
      elbow.add(new THREE.Mesh(g.foreArm, skin));
      elbow.add(new THREE.Mesh(g.hand, gloveMat));
      shoulder.add(elbow);
      this.upper.add(shoulder);
      this.arms.push({ shoulder, elbow, side });
    }

    // ---- arma: aimPivot fica na altura dos ombros e acompanha a mira; holder recebe recuo/recarga/troca
    this.upper.add(this.aimPivot);
    this.aimPivot.position.y = 0.46;
    this.aimPivot.add(this.holder);
    this.holder.position.set(0.1, -0.14, -0.17);
    for (const a of [this.gripA, this.foreA, this.magA, this.muzzleA]) this.holder.add(a);
    this.flash = new THREE.Sprite(
      own(new THREE.SpriteMaterial({ map: flashTexture(), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, fog: false })),
    );
    this.flash.scale.setScalar(0.001);
    this.muzzleA.add(this.flash);
  }

  // ------------------------------------------------------------------ arma
  setWeapon(id: string, animate = true) {
    if (id === this.weaponId) return;
    this.weaponId = id;
    if (this.current) this.current.visible = false;
    const model = weaponModel(id);
    if (!model) {
      this.current = null;
      return;
    }
    let inst = this.models.get(id);
    if (!inst) {
      inst = model.root.clone();
      inst.position.set(-model.grip[0], -model.grip[1], -model.grip[2]);
      this.holder.add(inst);
      this.models.set(id, inst);
    }
    inst.visible = true;
    this.current = inst;
    const rel = (p: V3): V3 => [p[0] - model.grip[0], p[1] - model.grip[1], p[2] - model.grip[2]];
    this.foreA.position.set(...rel(model.fore));
    this.magA.position.set(...rel(model.mag));
    this.muzzleA.position.set(...rel(model.muzzle));
    this.kick = WEAPONS[id].kick;
    this.reloadT = -1;
    this.swapT = animate ? 0 : 1;
  }

  /** clarão, recuo. `strength` ~ 1 para o disparo normal. */
  fire() {
    this.recoil = Math.min(1, this.recoil + 0.55 + this.kick * 0.45);
    this.flashT = 0.04;
    const s = 0.08 + this.kick * 0.09;
    this.flash.scale.setScalar(s * (0.85 + Math.random() * 0.3));
    (this.flash.material as THREE.SpriteMaterial).rotation = Math.random() * Math.PI * 2;
  }

  reloadStart(seconds: number) {
    this.reloadT = 0;
    this.reloadDur = Math.max(0.3, seconds);
  }
  reloadCancel() {
    this.reloadT = -1;
  }

  /** posição do cano no mundo (para o rastro da bala) */
  muzzleWorld(out: THREE.Vector3): THREE.Vector3 {
    return this.muzzleA.getWorldPosition(out);
  }

  setFirstPerson(fp: boolean) {
    this.fp = fp;
    this.lower.visible = !fp;
    this.torsoG.visible = !fp;
    this.headG.visible = !fp;
  }

  get weaponName() {
    return this.weaponId;
  }

  // -------------------------------------------------------------- animação
  update(dt: number, p: RigPose) {
    this.time += dt;
    this.root.position.set(p.x, p.y, p.z);
    this.root.rotation.y = p.yaw;

    // alterna morto/vivo
    if (!p.alive && !this.dead) this.dead = true;
    if (p.alive && this.dead) {
      this.dead = false;
      this.deathT = 0;
      this.hasLast = false;
      this.reloadT = -1;
      this.swapT = 1;
    }
    if (this.fp !== p.fp && p.alive) this.setFirstPerson(p.fp);
    if (!p.alive && this.fp) this.setFirstPerson(false);

    // velocidade local (suavizada), a partir do deslocamento entre quadros
    const vel = this.tA.set(0, 0, 0);
    if (this.hasLast && dt > 0) {
      const dx = p.x - this.last.x;
      const dz = p.z - this.last.z;
      if (Math.hypot(dx, dz) < 3) vel.set(dx / dt, (p.y - this.last.y) / dt, dz / dt);
    }
    this.last.set(p.x, p.y, p.z);
    this.hasLast = true;
    this.sv.lerp(vel, 1 - Math.exp(-dt * 12));
    const sin = Math.sin(p.yaw);
    const cos = Math.cos(p.yaw);
    const vf = -sin * this.sv.x - cos * this.sv.z; // para frente
    const vr = cos * this.sv.x - sin * this.sv.z; // para a direita
    const speed = Math.hypot(vf, vr);
    const airborne = Math.abs(this.sv.y) > 1.3 && p.y > 0.05 ? 1 : 0;
    this.air = lerp(this.air, airborne, 1 - Math.exp(-dt * 14));

    // ---- pernas: viram para a direção do movimento (strafe/ré sem "moonwalk")
    let theta = speed > 0.5 ? Math.atan2(vr, vf) : 0;
    let dir = 1;
    if (Math.abs(theta) > Math.PI / 2) {
      theta -= Math.sign(theta) * Math.PI;
      dir = -1;
    }
    this.legYaw = lerpAngle(this.legYaw, speed > 0.5 ? -theta : 0, 1 - Math.exp(-dt * 10));
    this.lower.rotation.y = this.legYaw;

    const moveW = smooth(0.3, 1.6, speed) * (1 - this.air);
    const amp = 0.5 + 0.15 * clamp(speed / 8.5, 0, 1);
    const stride = speed / (0.9 * amp); // rad/s: o pé de apoio acompanha o chão, sem escorregar
    if (this.air < 0.5 || speed < 0.3) this.phase += dt * stride * dir;
    const K = 0.55 + 0.75 * clamp(speed / 8.5, 0, 1);
    const sp = Math.sin(this.phase);
    const cp = Math.cos(this.phase);
    const stepIdx = Math.floor(this.phase / Math.PI);
    if (moveW > 0.5 && stepIdx !== this.lastStepIdx) this.onStep?.(speed);
    this.lastStepIdx = stepIdx;

    const legPose = (i: number, s: number, c: number) => {
      const leg = this.legs[i];
      let hip = amp * s * moveW;
      let knee = -K * Math.max(0, c) * moveW - 0.05 * moveW;
      const a = this.air;
      hip = lerp(hip, i === 0 ? 0.65 : -0.18, a);
      knee = lerp(knee, i === 0 ? -1.05 : -0.5, a);
      leg.hip.rotation.x = hip;
      leg.knee.rotation.x = knee;
    };
    legPose(0, sp, cp);
    legPose(1, -sp, -cp);
    // o corpo desce quando as pernas se abrem (o pé de apoio fica no chão)
    const bob = 0.9 * (1 - Math.cos(amp * Math.abs(sp))) * moveW;
    this.body.position.y = -bob;

    // ---- tronco: respiração, inclinação, mira
    this.upper.position.y = 0.92 + Math.sin(this.time * 1.9) * 0.004 * (1 - moveW);
    const lean = 0.1 * moveW * (vf >= 0 ? 1 : 0.3);
    const bodyPitch = clamp(p.pitch, -0.8, 0.8) * 0.35;
    this.upper.rotation.x = -lean + bodyPitch;
    this.upper.rotation.y = this.legYaw * 0.3;
    this.upper.rotation.z = Math.sin(this.phase) * 0.025 * moveW;
    this.headG.rotation.x = clamp(p.pitch * 0.65, -0.9, 0.9);
    this.headG.rotation.y = -this.upper.rotation.y * 0.6;
    this.aimPivot.rotation.set(p.pitch - this.upper.rotation.x, -this.upper.rotation.y, -this.upper.rotation.z);

    // ---- arma: recuo, recarga, troca
    this.recoil *= Math.exp(-dt * 13);
    this.flashT = Math.max(0, this.flashT - dt);
    this.flash.visible = this.flashT > 0;
    const h = this.holder;
    h.position.set(0.1, -0.14, -0.17);
    h.rotation.set(0, 0, 0);
    h.position.z += this.recoil * 0.075 * (0.5 + this.kick * 0.5);
    h.position.y += this.recoil * 0.012;
    h.rotation.x += this.recoil * 0.17 * (0.5 + this.kick * 0.5);
    // postura de mira: arma sobe e vem para perto do rosto, recuo menor
    const adsK = p.ads ?? 0;
    if (adsK > 0) {
      h.position.x = lerp(h.position.x, 0.035, adsK);
      h.position.y += 0.05 * adsK;
      h.position.z += 0.035 * adsK;
      h.rotation.x *= 1 - 0.4 * adsK;
    }
    // balanço do andar
    h.position.y += Math.abs(Math.sin(this.phase)) * 0.012 * moveW * (1 - 0.7 * adsK);
    h.position.x += Math.cos(this.phase) * 0.006 * moveW;
    let reloadBlend = 0;
    let dip = 0;
    if (this.reloadT >= 0) {
      this.reloadT += dt / this.reloadDur;
      const t = this.reloadT;
      if (t >= 1) this.reloadT = -1;
      else {
        reloadBlend = smooth(0, 0.14, t) - smooth(0.86, 1, t);
        h.rotation.x -= 0.35 * reloadBlend;
        h.rotation.z += 0.55 * reloadBlend;
        h.position.y -= 0.04 * reloadBlend;
        // mão de apoio desce com o pente velho e sobe com o novo
        dip = 0.2 * Math.sin(clamp((t - 0.18) / 0.3, 0, 1) * Math.PI) + 0.06 * Math.sin(clamp((t - 0.5) / 0.3, 0, 1) * Math.PI);
      }
    }
    if (this.swapT < 1) {
      this.swapT = Math.min(1, this.swapT + dt / SWAP_SEC);
      const e = 1 - Math.pow(1 - this.swapT, 3);
      h.position.y -= 0.34 * (1 - e);
      h.position.z += 0.1 * (1 - e);
      h.rotation.x -= 0.9 * (1 - e);
    }

    // ---- morte: cai para trás
    if (this.dead) this.deathT = Math.min(1, this.deathT + dt / 0.75);
    else this.deathT = 0;
    const de = 1 - Math.pow(1 - this.deathT, 3);
    this.body.rotation.x = de * 1.5;
    this.body.position.z = de * 0.45;
    this.body.position.y += de * 0.16;
    this.holder.visible = !this.dead || this.deathT < 0.35;

    // ---- braços
    this.root.updateMatrixWorld(true);
    if (this.dead || !this.current) {
      for (const arm of this.arms) {
        const swing = this.dead ? 0 : -(arm.side < 0 ? sp : -sp) * 0.9 * moveW;
        arm.shoulder.rotation.set(this.dead ? -0.2 * de : swing, 0, arm.side * (this.dead ? 0.7 * de : 0.06));
        arm.elbow.rotation.set(-0.25 - 0.5 * moveW, 0, 0);
      }
    } else {
      const grip = this.gripA.getWorldPosition(this.tB);
      const fore = this.foreA.getWorldPosition(this.tC);
      if (reloadBlend > 0) {
        const mag = this.magA.getWorldPosition(this.tD);
        fore.lerp(mag, reloadBlend);
        fore.y -= dip * reloadBlend;
      }
      for (const arm of this.arms) this.solveArm(arm, arm.side > 0 ? grip : fore);
    }
  }

  /** IK de 2 ossos (mesmo comprimento) no espaço local do tronco. */
  private solveArm(arm: Arm, targetWorld: THREE.Vector3) {
    const S = arm.shoulder.position;
    const T = this.tE.copy(targetWorld);
    this.upper.worldToLocal(T);
    const d = T.sub(S);
    const max = 2 * ARM_L * 0.995;
    const dist = clamp(d.length(), 0.1, max);
    d.normalize();
    const a = dist / 2;
    const h = Math.sqrt(Math.max(0, ARM_L * ARM_L - a * a));
    // cotovelo aponta para baixo e um pouco para fora
    const pole = this.tA.set(arm.side * 0.6, -1, 0.25);
    pole.addScaledVector(d, -pole.dot(d)).normalize();
    const elbow = this.tD.copy(S).addScaledVector(d, a).addScaledVector(pole, h);
    const up = this.tA.copy(elbow).sub(S).normalize();
    arm.shoulder.quaternion.setFromUnitVectors(DOWN, up);
    const hand = this.tF.copy(S).addScaledVector(d, dist);
    const fa = this.tA.copy(hand).sub(elbow).normalize();
    fa.applyQuaternion(this.tQ.copy(arm.shoulder.quaternion).invert());
    arm.elbow.quaternion.setFromUnitVectors(DOWN, fa);
  }

  dispose() {
    for (const m of this.mats) m.dispose();
  }
}
