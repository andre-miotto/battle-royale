import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { Room, getStateCallbacks } from "colyseus.js";
import {
  CombatState,
  GameState,
  INTERP_DELAY_MS,
  INVENTORY_SLOTS,
  MAP,
  MAP_HALF,
  Player,
  PlayerInput,
  SimState,
  Target,
  TICK_DT,
  WEAPONS,
  applyInput,
  cameraPosition,
  cloneCombat,
  fireShot,
  makeCombatState,
  sameCombat,
  stepCombat,
  viewDir,
} from "@br/shared";
import { CharacterRig } from "./character";
import { Fx, ImpactKind } from "./fx";
import { AudioEngine, Surface } from "./audio";

const MAX_PENDING = 120;
const LOG_SIZE = 240;
const MOUSE_SENS = 0.0022;
const FOV = 70;
const TAN_BASE = Math.tan((FOV * Math.PI) / 360);
const ADS_FOV = 54;
const SCOPE_FOV = 14;
const easeIO = (t: number) => t * t * (3 - 2 * t);

interface Snap {
  t: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
}

interface Avatar {
  rig: CharacterRig;
  label: THREE.Sprite;
  hue: number;
  name: string;
  alive: boolean;
  weapon: string;
  kills: number;
  buf: Snap[];
}

export interface RosterEntry {
  id: string;
  name: string;
  hue: number;
  me: boolean;
  alive: boolean;
  kills: number;
}

export interface KillEvent {
  killer: string | null;
  victim: string;
  weapon: string | null;
  head: boolean;
  /** eu matei */
  byMe: boolean;
  /** eu morri */
  meDied: boolean;
}

const copy = (s: SimState): SimState => ({ x: s.x, y: s.y, z: s.z, vy: s.vy, yaw: s.yaw });
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
function lerpAngle(a: number, b: number, t: number) {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

function makeLabel(text: string): THREE.Sprite {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 64;
  const g = c.getContext("2d")!;
  let size = 34;
  g.font = `bold ${size}px system-ui, sans-serif`;
  while (g.measureText(text).width > 236 && size > 12) {
    size -= 2;
    g.font = `bold ${size}px system-ui, sans-serif`;
  }
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.lineWidth = 6;
  g.lineJoin = "round"; // sem pontas "espetadas" nas letras (M, W…)
  g.strokeStyle = "rgba(0,0,0,.75)";
  g.strokeText(text, 128, 32);
  g.fillStyle = "#fff";
  g.fillText(text, 128, 32);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  // com depthTest ligado, a parede esconde o nome (sem "wallhack")
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true }));
  sprite.scale.set(3, 0.75, 1);
  return sprite;
}

function makeAvatar(name: string, hue: number): Avatar {
  const rig = new CharacterRig(hue);
  const label = makeLabel(name);
  label.position.y = 2.3;
  rig.root.add(label);
  return { rig, label, hue, name, alive: true, weapon: "", kills: 0, buf: [] };
}

function disposeAvatar(a: Avatar) {
  a.rig.dispose();
  a.label.material.map?.dispose();
  a.label.material.dispose();
}

/** Tipo de chão: muda o som dos passos. */
function surfaceAt(x: number, y: number, z: number): Surface {
  if (y > 0.3) return "wood"; // em cima de caixotes
  for (const r of MAP.buildings) if (x > r.minX && x < r.maxX && z > r.minZ && z < r.maxZ) return "wood";
  for (const r of MAP.roads) if (x > r.minX && x < r.maxX && z > r.minZ && z < r.maxZ) return "dirt";
  return "grass";
}

export interface GameHooks {
  onPing(ms: number): void;
  onRoster(list: RosterEntry[]): void;
  onLock(locked: boolean): void;
  onVitals(hp: number, shield: number): void;
  onHit(amount: number): void;
  onInventory(c: CombatState): void;
  onAlive(alive: boolean): void;
  onFrame(me: { x: number; z: number; yaw: number }): void;
  onScoreboard(show: boolean): void;
  /** progresso da recarga 0..1, ou -1 quando não está recarregando */
  onReload(progress: number): void;
  onReticle(gap: number, scoped: number): void;
  onHitmarker(head: boolean, kill: boolean): void;
  onKillfeed(e: KillEvent): void;
  /** ângulo do atacante em relação à frente (0 = à frente, +π/2 = à direita) */
  onDamageDir(angle: number): void;
  onMute(muted: boolean): void;
  onKills(n: number): void;
}

export class Game {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(FOV, 1, 0.06, 800);
  private fov = FOV;
  private adsHeld = false;
  private adsT = 0;
  private scopeT = 0;
  private bloom = 0;
  private scopeWas = false;
  private spd = 0;
  private avatars = new Map<string, Avatar>();
  private fx = new Fx();
  private audio = new AudioEngine();

  // --- jogador local (prediction) ---
  private pred: SimState = { x: 0, y: 0, z: 0, vy: 0, yaw: 0 };
  private prev: SimState = copy(this.pred);
  private pending: PlayerInput[] = [];
  private seq = 0;
  private spawned = false;
  private alive = true;
  private lastTotal = -1;
  private lastKills = 0;

  // --- combate: previsto aqui com a MESMA stepCombat do servidor; o servidor corrige se divergir ---
  private combat: CombatState = makeCombatState();
  private gotCombat = false;
  private combatHist = new Map<number, CombatState>();
  private inputLog: PlayerInput[] = [];
  private hudCombat: CombatState | null = null;
  private lastReloadHud = -2;
  private wasFiring = false;

  // --- input ---
  private keys = new Set<string>();
  private yaw = 0;
  private pitch = 0;
  private firstPerson = false;
  private locked = false;
  private mouseDown = false;
  private wantReload = false;
  private wantSlot = -1;
  private camKick = 0;

  private acc = 0;
  private last = performance.now();
  private raf = 0;
  private pingTimer = 0;
  private disposed = false;
  private tmp = new THREE.Vector3();
  private tmp2 = new THREE.Vector3();
  private timers = new Set<number>();

  constructor(private canvas: HTMLCanvasElement, private room: Room<GameState>, private hooks: GameHooks) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.buildWorld();
    this.scene.add(this.fx.group);
    this.bindRoom();
    this.bindInput();
    this.resize();
    window.addEventListener("resize", this.resize);
    const ping = () => this.room.send("ping", performance.now());
    this.pingTimer = window.setInterval(ping, 1500);
    ping();
    this.raf = requestAnimationFrame(this.frame);
  }

  // ------------------------------------------------------------------ mundo
  private buildWorld() {
    const horizon = new THREE.Color(0xcfe8ff);
    this.scene.background = horizon;
    this.scene.fog = new THREE.Fog(horizon, 70, 230);

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x7d9060, 0.8));
    const sun = new THREE.DirectionalLight(0xfff3d6, 1.05);
    sun.position.set(40, 70, 25);
    this.scene.add(sun);

    this.buildSky();

    const size = MAP_HALF * 2;

    // água em volta da ilha e faixa de areia
    const water = new THREE.Mesh(new THREE.PlaneGeometry(1600, 1600), new THREE.MeshLambertMaterial({ color: 0x2c9bd6 }));
    water.rotation.x = -Math.PI / 2;
    water.position.y = -0.6;
    this.scene.add(water);
    const sand = new THREE.Mesh(
      new THREE.PlaneGeometry(size + 30, size + 30),
      new THREE.MeshLambertMaterial({ color: 0xe9d49b }),
    );
    sand.rotation.x = -Math.PI / 2;
    sand.position.y = -0.08;
    this.scene.add(sand);

    // grama com manchas de duas cores (só cor por vértice: o chão continua plano)
    const g = new THREE.PlaneGeometry(size, size, 48, 48);
    g.rotateX(-Math.PI / 2);
    const pos = g.attributes.position;
    const col = new Float32Array(pos.count * 3);
    const c1 = new THREE.Color(0x79b956);
    const c2 = new THREE.Color(0x5c9c43);
    const tmp = new THREE.Color();
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      const n = 0.5 + 0.28 * Math.sin(x * 0.11 + 1.3) * Math.cos(z * 0.09) + 0.22 * Math.sin((x + z) * 0.23);
      tmp.lerpColors(c2, c1, Math.min(1, Math.max(0, n)));
      col[i * 3] = tmp.r;
      col[i * 3 + 1] = tmp.g;
      col[i * 3 + 2] = tmp.b;
    }
    g.setAttribute("color", new THREE.BufferAttribute(col, 3));
    this.scene.add(new THREE.Mesh(g, new THREE.MeshLambertMaterial({ vertexColors: true })));

    // estradas e pisos: planos logo acima do chão
    const flat = new THREE.MeshLambertMaterial({
      color: 0xcdb98a,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const floorMat = new THREE.MeshLambertMaterial({
      color: 0xb48a5a,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    });
    const slab = (r: { minX: number; maxX: number; minZ: number; maxZ: number }, mat: THREE.Material, y: number) => {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(r.maxX - r.minX, r.maxZ - r.minZ), mat);
      m.rotation.x = -Math.PI / 2;
      m.position.set((r.minX + r.maxX) / 2, y, (r.minZ + r.maxZ) / 2);
      this.scene.add(m);
    };
    for (const r of MAP.roads) slab(r, flat, 0.02);
    for (const r of MAP.buildings) slab(r, floorMat, 0.03);

    this.buildStatic();
    this.buildBorder();
  }

  /** Céu em degradê e algumas nuvens (só decoração, sem névoa e sem profundidade). */
  private buildSky() {
    const sky = new THREE.SphereGeometry(500, 24, 12);
    const p = sky.attributes.position;
    const arr = new Float32Array(p.count * 3);
    const top = new THREE.Color(0x4f9fe8);
    const hor = new THREE.Color(0xd4ebff);
    const c = new THREE.Color();
    for (let i = 0; i < p.count; i++) {
      const t = Math.min(1, Math.max(0, p.getY(i) / 300));
      c.lerpColors(hor, top, Math.pow(t, 0.7));
      arr[i * 3] = c.r;
      arr[i * 3 + 1] = c.g;
      arr[i * 3 + 2] = c.b;
    }
    sky.setAttribute("color", new THREE.BufferAttribute(arr, 3));
    this.scene.add(
      new THREE.Mesh(
        sky,
        new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, fog: false, depthWrite: false }),
      ),
    );

    const cloudMat = new THREE.MeshBasicMaterial({ color: 0xffffff, fog: false, transparent: true, opacity: 0.92 });
    const puff = new THREE.SphereGeometry(1, 10, 8);
    const spots: [number, number, number][] = [
      [-120, 95, -160], [60, 110, -220], [180, 90, -40], [-200, 105, 60], [140, 100, 170], [-60, 120, 230], [10, 85, -90],
    ];
    for (const [x, y, z] of spots) {
      for (let k = 0; k < 4; k++) {
        const m = new THREE.Mesh(puff, cloudMat);
        m.scale.set(16 + k * 4, 6 + (k % 2) * 2, 10 + k * 2);
        m.position.set(x + k * 14 - 22, y + (k % 2) * 2, z + (k % 3) * 5);
        this.scene.add(m);
      }
    }
  }

  /** Funde todo o cenário estático (paredes, caixotes, pedras, árvores) em UMA malha. */
  private buildStatic() {
    const parts: THREE.BufferGeometry[] = [];
    const paint = (g: THREE.BufferGeometry, hex: number) => {
      const c = new THREE.Color(hex);
      const n = g.attributes.position.count;
      const arr = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        arr[i * 3] = c.r;
        arr[i * 3 + 1] = c.g;
        arr[i * 3 + 2] = c.b;
      }
      g.setAttribute("color", new THREE.BufferAttribute(arr, 3));
      g.deleteAttribute("uv");
      parts.push(g);
    };
    const box = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, hex: number) => {
      const g = new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0);
      g.translate((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
      paint(g, hex);
    };

    const wallColors = [0xe9dcc0, 0xd8c3a0, 0xcfd7df, 0xb9c7d8, 0xe6c9c0, 0xa9b0b8];
    const trimColors = [0xb89b6e, 0xa6865a, 0x8a98a6, 0x7d8fa8, 0xb07a6c, 0x7d838b];
    const crateColors = [0xc08a4f, 0xb07a40, 0xd09a5c];
    const rockColors = [0x8d949c, 0xa0a7ae];

    for (const b of MAP.boxes) {
      if (b.kind === "trunk") continue; // árvores são desenhadas abaixo
      if (b.kind === "wall") {
        const ci = b.tint % wallColors.length;
        box(b.minX, b.maxX, 0, b.top, b.minZ, b.maxZ, wallColors[ci]);
        // rodapé escuro e capa clara no topo: dá volume sem textura
        box(b.minX - 0.04, b.maxX + 0.04, 0, 0.45, b.minZ - 0.04, b.maxZ + 0.04, trimColors[ci]);
        box(b.minX - 0.06, b.maxX + 0.06, b.top - 0.14, b.top + 0.04, b.minZ - 0.06, b.maxZ + 0.06, trimColors[ci]);
      } else if (b.kind === "crate") {
        const col = crateColors[b.tint % crateColors.length];
        box(b.minX, b.maxX, 0, b.top, b.minZ, b.maxZ, col);
        // cantoneiras escuras nas bordas do topo e da base
        const e = 0.07;
        box(b.minX - 0.02, b.maxX + 0.02, b.top - e, b.top + 0.01, b.minZ - 0.02, b.maxZ + 0.02, 0x7a4f26);
        box(b.minX - 0.02, b.maxX + 0.02, 0, e, b.minZ - 0.02, b.maxZ + 0.02, 0x7a4f26);
      } else {
        box(b.minX, b.maxX, 0, b.top, b.minZ, b.maxZ, rockColors[b.tint % rockColors.length]);
      }
    }

    // árvores: tronco + 3 cones sobrepostos (formato "pinheiro" de poucos polígonos)
    for (const t of MAP.trees) {
      const s = t.size;
      const trunk = new THREE.CylinderGeometry(0.28 * s, 0.34 * s, 2.2 * s, 6);
      trunk.translate(t.x, 1.1 * s, t.z);
      paint(trunk, 0x7a5232);
      const layers: [number, number, number, number][] = [
        [2.2, 2.0, 2.2, 0x2f8a3e],
        [3.5, 1.6, 1.9, 0x37a047],
        [4.7, 1.2, 1.6, 0x43b552],
      ];
      for (const [y, r, h, hex] of layers) {
        const cone = new THREE.ConeGeometry(r * s, h * s, 7);
        cone.translate(t.x, (y + h / 2 - 0.2) * s, t.z);
        paint(cone, hex);
      }
    }

    const merged = mergeGeometries(parts, false);
    for (const p of parts) p.dispose();
    if (!merged) return;
    this.scene.add(new THREE.Mesh(merged, new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true })));
  }

  /** Muretas marcando o limite (o corte real é o clamp da simulação). */
  private buildBorder() {
    const t = 1;
    const h = 1.2;
    const size = MAP_HALF * 2;
    const mat = new THREE.MeshLambertMaterial({ color: 0x9aa3ad });
    const walls: [number, number, number, number][] = [
      [0, -MAP_HALF - t / 2, size + 2 * t, t],
      [0, MAP_HALF + t / 2, size + 2 * t, t],
      [-MAP_HALF - t / 2, 0, t, size],
      [MAP_HALF + t / 2, 0, t, size],
    ];
    for (const [x, z, w, d] of walls) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
      m.position.set(x, h / 2, z);
      this.scene.add(m);
    }
  }

  // ------------------------------------------------------------------- rede
  private bindRoom() {
    const $ = getStateCallbacks(this.room);
    const me = this.room.sessionId;

    $(this.room.state).players.onAdd((player: Player, id: string) => {
      const isMe = id === me;
      const av = makeAvatar(player.name, player.hue);
      av.alive = player.alive;
      av.kills = player.kills;
      av.weapon = player.weapon;
      if (!isMe) av.rig.setWeapon(player.weapon, false);
      av.rig.onStep = (speed) => this.footstep(av, isMe, speed);
      this.avatars.set(id, av);
      this.scene.add(av.rig.root);

      if (isMe) {
        // primeiro estado vindo do servidor = posição de spawn
        this.pred = { x: player.x, y: player.y, z: player.z, vy: player.vy, yaw: player.yaw };
        this.prev = copy(this.pred);
        this.yaw = player.yaw;
        this.alive = player.alive;
        this.spawned = true;
        this.syncVitals(player);
      } else {
        av.buf.push({ t: performance.now(), x: player.x, y: player.y, z: player.z, yaw: player.yaw, pitch: player.pitch });
        av.rig.root.position.set(player.x, player.y, player.z);
      }

      $(player).onChange(() => {
        let roster = false;
        if (player.alive !== av.alive) {
          av.alive = player.alive;
          roster = true;
        }
        if (player.kills !== av.kills) {
          av.kills = player.kills;
          roster = true;
        }
        if (roster) this.emitRoster();
        if (isMe) {
          this.syncVitals(player);
          this.reconcile(player);
        } else {
          if (player.weapon !== av.weapon) {
            av.weapon = player.weapon;
            av.rig.setWeapon(player.weapon, true);
            const p = av.rig.root.position;
            this.audio.play("swap", { pos: [p.x, p.y + 1.2, p.z], gain: 0.5, ref: 4 });
          }
          this.pushSnap(av, { t: performance.now(), x: player.x, y: player.y, z: player.z, yaw: player.yaw, pitch: player.pitch });
        }
      });
      this.emitRoster();
    });

    $(this.room.state).players.onRemove((_p: Player, id: string) => {
      const av = this.avatars.get(id);
      if (av) {
        this.scene.remove(av.rig.root);
        disposeAvatar(av);
        this.avatars.delete(id);
      }
      this.emitRoster();
    });

    this.room.onMessage("pong", (t: number) => {
      const ms = Math.round(performance.now() - t);
      this.hooks.onPing(ms);
      this.room.send("rtt", ms); // o servidor usa isto para "voltar no tempo" ao validar tiros
    });
    this.room.onMessage("combat", (m: { c: CombatState; seq: number }) => this.onCombatMsg(m));
    this.room.onMessage("shot", (m: ShotMsg) => this.onShot(m));
    this.room.onMessage("hit", (m: { v: string; d: number; h: boolean; k: boolean }) => {
      this.hooks.onHitmarker(m.h, m.k);
      this.audio.play(m.k ? "kill" : m.h ? "marker_head" : "marker", { gain: m.k ? 0.55 : 0.4 });
    });
    this.room.onMessage("hurt", (m: { d: number; x: number; z: number; f: number }) => {
      this.audio.play("hurt", { gain: 0.8 });
      if (m.f) {
        const dx = m.x - this.pred.x;
        const dz = m.z - this.pred.z;
        const fx = -Math.sin(this.yaw);
        const fz = -Math.cos(this.yaw);
        const rx = Math.cos(this.yaw);
        const rz = -Math.sin(this.yaw);
        this.hooks.onDamageDir(Math.atan2(dx * rx + dz * rz, dx * fx + dz * fz));
      }
    });
    this.room.onMessage("kill", (m: { k: string | null; v: string; w: string | null; h: boolean }) => {
      const killer = m.k ? this.avatars.get(m.k)?.name ?? "?" : null;
      const victim = this.avatars.get(m.v)?.name ?? "?";
      this.hooks.onKillfeed({ killer, victim, weapon: m.w, head: m.h, byMe: m.k === me, meDied: m.v === me });
      if (m.v === me) this.audio.play("death", { gain: 0.9 });
    });
    this.room.onMessage("reload", (m: { s: string; w: string; t: number }) => {
      if (m.s === me) return; // o meu já foi previsto
      const av = this.avatars.get(m.s);
      if (!av) return;
      av.rig.reloadStart(m.t / 30);
      const p = av.rig.root.position;
      const pos: [number, number, number] = [p.x, p.y + 1.1, p.z];
      this.audio.reloadSeq(m.s, WEAPONS[m.w]?.kind ?? "", m.t / 30, pos);
    });
    // handlers registrados: agora o servidor pode mandar o estado de combate
    this.room.send("ready");
  }

  private later(ms: number, fn: () => void) {
    const id = window.setTimeout(() => {
      this.timers.delete(id);
      if (!this.disposed) fn();
    }, ms);
    this.timers.add(id);
  }

  /** Snapshot de jogador remoto; se ele "teletransportou" (respawn), descarta o histórico. */
  private pushSnap(av: Avatar, s: Snap) {
    const last = av.buf[av.buf.length - 1];
    if (last && Math.hypot(s.x - last.x, s.z - last.z) > 6) av.buf.length = 0;
    av.buf.push(s);
    if (av.buf.length > 24) av.buf.shift();
  }

  private emitRoster() {
    const me = this.room.sessionId;
    this.hooks.onRoster(
      [...this.avatars.entries()].map(([id, a]) => ({ id, name: a.name, hue: a.hue, me: id === me, alive: a.alive, kills: a.kills })),
    );
  }

  /** Vida/escudo/vivo do jogador local → HUD. */
  private syncVitals(p: Player) {
    const total = p.hp + p.shield;
    if (this.lastTotal >= 0 && total < this.lastTotal) this.hooks.onHit(this.lastTotal - total);
    this.lastTotal = total;
    this.hooks.onVitals(p.hp, p.shield);
    if (p.kills !== this.lastKills) {
      this.lastKills = p.kills;
      this.hooks.onKills(p.kills);
    }
    if (p.alive !== this.alive) {
      this.alive = p.alive;
      if (!p.alive) {
        this.keys.clear();
        this.mouseDown = false;
        this.hooks.onReload(-1);
      }
      this.hooks.onAlive(p.alive);
    }
  }

  /** Reconciliação do movimento: parte do estado do servidor e reaplica os inputs ainda não confirmados. */
  private reconcile(s: Player) {
    while (this.pending.length && this.pending[0].seq <= s.lastSeq) this.pending.shift();
    const st: SimState = { x: s.x, y: s.y, z: s.z, vy: s.vy, yaw: s.yaw };
    for (const inp of this.pending) applyInput(st, inp, TICK_DT);
    const err = Math.hypot(st.x - this.pred.x, st.y - this.pred.y, st.z - this.pred.z);
    this.pred = st;
    if (err > 3) this.prev = copy(st); // correção grande: teleporta em vez de deslizar
  }

  /**
   * Reconciliação do combate: o servidor manda o estado (munição, recarga, arma) no `seq` em que mudou.
   * Se bater com o que prevemos naquele seq, nada a fazer; se não, adotamos o dele e reaplicamos os inputs seguintes.
   */
  private onCombatMsg(m: { c: CombatState; seq: number }) {
    const mine = this.combatHist.get(m.seq);
    if (this.gotCombat && mine && sameCombat(mine, m.c)) return;
    const st = cloneCombat(m.c);
    this.combatHist.set(m.seq, cloneCombat(st));
    for (const inp of this.inputLog) {
      if (inp.seq <= m.seq) continue;
      stepCombat(st, inp);
      this.combatHist.set(inp.seq, cloneCombat(st));
    }
    this.combat = st;
    if (!this.gotCombat) {
      this.gotCombat = true;
      this.syncLocalWeapon(false);
    } else this.syncLocalWeapon(true);
    this.pushCombatHud();
  }

  private syncLocalWeapon(animate: boolean) {
    const id = this.combat.slots[this.combat.selected]?.id ?? "";
    const me = this.avatars.get(this.room.sessionId);
    if (me && me.rig.weaponName !== id) me.rig.setWeapon(id, animate);
  }

  private pushCombatHud() {
    if (this.hudCombat && sameCombat(this.hudCombat, this.combat)) return;
    this.hudCombat = cloneCombat(this.combat);
    this.hooks.onInventory(this.combat);
  }

  // ----------------------------------------------------- tiros (efeitos)
  private onShot(m: ShotMsg) {
    const mine = m.s === this.room.sessionId;
    const av = this.avatars.get(m.s);
    if (av && !mine) {
      // outro jogador atirou: clarão, recuo e som 3D (o meu foi previsto na hora do clique)
      av.rig.fire();
      const p = av.rig.root.position;
      this.audio.shot(m.w, [p.x, p.y + 1.4, p.z]);
    }
    const mp = this.tmp;
    if (av) av.rig.muzzleWorld(mp);
    else mp.set(m.o[0], m.o[1], m.o[2]);
    for (const p of m.p) {
      // o meu rastro foi desenhado na hora do clique (previsão); aqui só o que é autoritativo
      if (!mine) this.fx.tracer(mp.x, mp.y, mp.z, p[0], p[1], p[2]);
      const kind = p[3] as ImpactKind;
      if (kind >= 1) {
        this.fx.impact(kind, p[0], p[1], p[2], p[4], p[5], p[6]);
        const name = kind === 1 ? "hit_world" : kind === 2 ? "hit_body" : "hit_head";
        this.audio.play(name, { pos: [p[0], p[1], p[2]], gain: kind === 1 ? 0.55 : 0.8, ref: 6 });
      }
    }
  }

  private footstep(av: Avatar, isMe: boolean, speed: number) {
    const p = av.rig.root.position;
    const name = `step_${surfaceAt(p.x, p.y, p.z)}` as const;
    if (isMe) this.audio.play(name, { gain: 0.22 + 0.1 * Math.min(1, speed / 8) });
    else this.audio.play(name, { pos: [p.x, p.y + 0.1, p.z], gain: 0.9, ref: 3 });
  }

  /** Efeitos imediatos do meu disparo (previsão): clarão, recuo, som, chute da câmera e rastro. */
  private localShot(weaponId: string) {
    const def = WEAPONS[weaponId];
    const me = this.avatars.get(this.room.sessionId);
    if (!def || !me) return;
    me.rig.fire();
    this.audio.shot(weaponId);
    const adsNow = this.adsT > 0.5 || this.scopeT > 0.5;
    this.camKick = Math.min(0.05, this.camKick + (0.006 + def.kick * 0.014) * (adsNow ? 0.65 : 1));
    this.bloom = Math.min(14, this.bloom + 2 + def.kick * 5 * (adsNow ? 0.5 : 1));

    // rastro previsto: mesma função do servidor, sobre as posições que estou VENDO (as mesmas que o servidor "rebobina")
    const targets: Target[] = [];
    for (const [id, a] of this.avatars) {
      if (id === this.room.sessionId || !a.alive) continue;
      const p = a.rig.root.position;
      targets.push({ id, x: p.x, y: p.y, z: p.z });
    }
    const res = fireShot(
      { x: this.pred.x, y: this.pred.y, z: this.pred.z, yaw: this.yaw, pitch: this.pitch, fp: this.firstPerson || (this.adsWanted() && def.kind === "sniper"), ads: this.adsWanted() },
      def,
      targets,
      this.room.sessionId,
      Math.random,
    );
    me.rig.root.updateMatrixWorld(true);
    const mp = me.rig.muzzleWorld(this.tmp);
    for (const p of res.pellets) this.fx.tracer(mp.x, mp.y, mp.z, p.point[0], p.point[1], p.point[2]);
  }

  // ------------------------------------------------------------------ input
  private bindInput() {
    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    window.addEventListener("blur", this.onBlur);
    window.addEventListener("mousedown", this.onMouseDown);
    window.addEventListener("mouseup", this.onMouseUp);
    window.addEventListener("contextmenu", this.onContextMenu);
    document.addEventListener("mousemove", this.onMouseMove);
    document.addEventListener("pointerlockchange", this.onLockChange);
    this.canvas.addEventListener("click", this.onCanvasClick);
    window.addEventListener("wheel", this.onWheel, { passive: true });
  }

  private selectSlot(slot: number) {
    if (slot < 0 || slot >= INVENTORY_SLOTS || !this.combat.slots[slot]) return;
    if (this.combat.selected === slot || !this.alive) return;
    this.wantSlot = slot;
    this.audio.play("select", { gain: 0.35 });
  }

  private onKeyDown = (e: KeyboardEvent) => {
    this.audio.unlock();
    if (e.code === "Tab") {
      e.preventDefault();
      this.hooks.onScoreboard(true);
    }
    if (e.repeat) return;
    this.keys.add(e.code);
    if (e.code === "KeyV") this.firstPerson = !this.firstPerson;
    if (e.code === "KeyR") this.wantReload = true;
    if (e.code === "KeyM") this.hooks.onMute(this.audio.toggleMute());
    if (e.code === "Space") e.preventDefault();
    const m = /^Digit([1-9])$/.exec(e.code);
    if (m) this.selectSlot(Number(m[1]) - 1);
  };
  private onKeyUp = (e: KeyboardEvent) => {
    this.keys.delete(e.code);
    if (e.code === "Tab") this.hooks.onScoreboard(false);
  };
  private onBlur = () => {
    this.keys.clear();
    this.mouseDown = false;
    this.adsHeld = false;
    this.hooks.onScoreboard(false);
  };
  private onMouseDown = (e: MouseEvent) => {
    if (e.button === 0 && this.locked) this.mouseDown = true;
    if (e.button === 2 && this.locked) this.adsHeld = true;
  };
  private onContextMenu = (e: Event) => e.preventDefault();
  private onMouseUp = (e: MouseEvent) => {
    if (e.button === 0) this.mouseDown = false;
    if (e.button === 2) this.adsHeld = false;
  };
  private onWheel = (e: WheelEvent) => {
    if (!this.locked || e.deltaY === 0) return;
    const dir = e.deltaY > 0 ? 1 : -1;
    const sel = this.wantSlot >= 0 ? this.wantSlot : this.combat.selected;
    for (let k = 1; k <= INVENTORY_SLOTS; k++) {
      const slot = (sel + dir * k + INVENTORY_SLOTS * 2) % INVENTORY_SLOTS;
      if (this.combat.slots[slot]) {
        this.selectSlot(slot);
        return;
      }
    }
  };
  private onCanvasClick = () => {
    this.audio.unlock();
    if (!this.locked) void this.canvas.requestPointerLock();
  };
  private onLockChange = () => {
    this.locked = document.pointerLockElement === this.canvas;
    if (!this.locked) {
      this.mouseDown = false;
      this.adsHeld = false;
    }
    this.hooks.onLock(this.locked);
  };
  private onMouseMove = (e: MouseEvent) => {
    if (!this.locked) return;
    const sens = MOUSE_SENS * Math.pow(Math.tan((this.fov * Math.PI) / 360) / TAN_BASE, 0.85);
    this.yaw -= e.movementX * sens;
    this.pitch = Math.max(-1.35, Math.min(1.35, this.pitch - e.movementY * sens));
  };

  private curKind(): string {
    const cur = this.combat.slots[this.combat.selected];
    return cur ? WEAPONS[cur.id]?.kind ?? "" : "";
  }

  /** quer mirar? (botão direito, vivo, com arma, sem correr) */
  private adsWanted(): boolean {
    const k = this.keys;
    const sprinting = (k.has("ShiftLeft") || k.has("ShiftRight")) && (k.has("KeyW") || k.has("ArrowUp"));
    return this.adsHeld && this.locked && this.alive && this.gotCombat && !sprinting && this.curKind() !== "";
  }

  private readInput(): PlayerInput {
    const k = this.keys;
    const fwd = (k.has("KeyW") || k.has("ArrowUp") ? 1 : 0) - (k.has("KeyS") || k.has("ArrowDown") ? 1 : 0);
    const right = (k.has("KeyD") || k.has("ArrowRight") ? 1 : 0) - (k.has("KeyA") || k.has("ArrowLeft") ? 1 : 0);
    const ads = this.adsWanted();
    const input: PlayerInput = {
      seq: ++this.seq,
      fwd,
      right,
      yaw: this.yaw,
      pitch: this.pitch,
      jump: k.has("Space"),
      sprint: k.has("ShiftLeft") || k.has("ShiftRight"),
      fire: this.mouseDown && this.locked && this.gotCombat,
      reload: this.wantReload,
      slot: this.wantSlot,
      fp: this.firstPerson || (ads && this.curKind() === "sniper"),
      ads,
    };
    this.wantReload = false;
    this.wantSlot = -1;
    return input;
  }

  // ------------------------------------------------------------------- loop
  private step() {
    if (!this.spawned || !this.alive) return; // eliminado: não simula nem envia input
    const input = this.readInput();
    this.prev = copy(this.pred);
    applyInput(this.pred, input, TICK_DT);
    this.pending.push(input);
    if (this.pending.length > MAX_PENDING) this.pending.shift();

    // combate previsto (mesma função do servidor)
    if (this.gotCombat) {
      const before = this.combat.slots[this.combat.selected];
      const ev = stepCombat(this.combat, input);
      const me = this.avatars.get(this.room.sessionId);
      if (ev.switched) {
        this.syncLocalWeapon(true);
        this.audio.play("swap", { gain: 0.5 });
      }
      if (ev.reloadStart && me) {
        const def = WEAPONS[before?.id ?? ""] ?? WEAPONS[this.combat.slots[this.combat.selected]?.id ?? ""];
        if (def) {
          me.rig.reloadStart(def.reloadTicks / 30);
          this.audio.reloadSeq("me", def.kind, def.reloadTicks / 30);
        }
      }
      if (ev.switched) this.audio.cancelReload("me");
      if (ev.switched && me) me.rig.reloadCancel();
      if (ev.fired) this.localShot(ev.fired.id);
      else if (input.fire && !this.wasFiring) {
        const cur = this.combat.slots[this.combat.selected];
        if (cur && cur.mag === 0 && cur.reserve === 0) this.audio.play("empty", { gain: 0.5 });
      }
      this.wasFiring = input.fire;
      this.inputLog.push(input);
      if (this.inputLog.length > LOG_SIZE) this.combatHist.delete(this.inputLog.shift()!.seq);
      this.combatHist.set(input.seq, cloneCombat(this.combat));
      this.pushCombatHud();

      const cur = this.combat.slots[this.combat.selected];
      const def = cur ? WEAPONS[cur.id] : undefined;
      const p = this.combat.reload > 0 && def ? 1 - this.combat.reload / def.reloadTicks : -1;
      if (p !== this.lastReloadHud) {
        this.lastReloadHud = p;
        this.hooks.onReload(p);
      }
    }
    this.room.send("input", input);
  }

  private frame = (now: number) => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.frame);

    const dt = Math.min(0.25, (now - this.last) / 1000);
    this.last = now;
    this.acc += dt;
    while (this.acc >= TICK_DT) {
      this.step();
      this.acc -= TICK_DT;
    }
    const alpha = this.acc / TICK_DT;

    const px = lerp(this.prev.x, this.pred.x, alpha);
    const py = lerp(this.prev.y, this.pred.y, alpha);
    const pz = lerp(this.prev.z, this.pred.z, alpha);

    const meId = this.room.sessionId;
    const cdt = Math.min(dt, 0.05);
    this.camKick *= Math.exp(-cdt * 11);
    this.bloom *= Math.exp(-cdt * 9);
    const wantAds = this.adsWanted();
    const kind = this.curKind();
    const tgtConv = wantAds && kind !== "sniper" ? 1 : 0;
    const tgtScope = wantAds && kind === "sniper" ? 1 : 0;
    this.adsT += (tgtConv - this.adsT) * (1 - Math.exp(-cdt * 14));
    this.scopeT += (tgtScope - this.scopeT) * (1 - Math.exp(-cdt * 9));
    if (Math.abs(this.adsT - tgtConv) < 0.002) this.adsT = tgtConv;
    if (Math.abs(this.scopeT - tgtScope) < 0.002) this.scopeT = tgtScope;
    const scopeIntent = wantAds && kind === "sniper";
    if (scopeIntent !== this.scopeWas) {
      this.scopeWas = scopeIntent;
      this.audio.play("scope_tic", { gain: scopeIntent ? 0.4 : 0.28 });
    }
    const fp = (this.firstPerson && this.alive) || (this.scopeT > 0.55 && this.alive);
    this.spd += (Math.hypot(this.pred.x - this.prev.x, this.pred.z - this.prev.z) / TICK_DT - this.spd) * (1 - Math.exp(-cdt * 10));

    const me = this.avatars.get(meId);
    if (me && this.spawned) {
      me.rig.update(cdt, { x: px, y: py, z: pz, yaw: this.yaw, pitch: this.pitch, fp, alive: this.alive, ads: easeIO(this.adsT) });
      me.label.visible = false; // não precisa ver o próprio nome
    }

    // remotos: interpolação entre snapshots recebidos
    const rt = now - INTERP_DELAY_MS;
    for (const [id, av] of this.avatars) {
      if (id === meId || av.buf.length === 0) continue;
      const b = av.buf;
      let a = b[0];
      let c = b[0];
      if (rt >= b[b.length - 1].t) {
        a = c = b[b.length - 1];
      } else if (rt > b[0].t) {
        for (let i = b.length - 1; i > 0; i--) {
          if (b[i - 1].t <= rt) {
            a = b[i - 1];
            c = b[i];
            break;
          }
        }
      }
      const f = c.t === a.t ? 1 : Math.min(1, Math.max(0, (rt - a.t) / (c.t - a.t)));
      av.rig.update(cdt, {
        x: lerp(a.x, c.x, f),
        y: lerp(a.y, c.y, f),
        z: lerp(a.z, c.z, f),
        yaw: lerpAngle(a.yaw, c.yaw, f),
        pitch: lerp(a.pitch, c.pitch, f),
        fp: false,
        alive: av.alive,
      });
      av.label.visible = av.alive;
    }

    this.fx.update(cdt);
    this.updateCamera(px, py, pz);
    const adsE = easeIO(this.adsT);
    this.hooks.onReticle(lerp(8, 3.5, adsE) + (this.spd / 8.5) * 5 * (1 - 0.6 * adsE) + this.bloom, easeIO(this.scopeT));
    this.renderer.render(this.scene, this.camera);
    if (this.spawned) this.hooks.onFrame({ x: px, z: pz, yaw: this.yaw });
  };

  private updateCamera(px: number, py: number, pz: number) {
    // a câmera lógica (a que o servidor usa para a mira) não muda; aqui só aproximamos AO LONGO do mesmo raio
    // (mira normal) ou vamos para os olhos (luneta, que o servidor também trata como 1ª pessoa)
    const d = viewDir(this.yaw, Math.min(1.5, this.pitch + this.camKick));
    const base = cameraPosition(px, py, pz, this.yaw, this.pitch, this.firstPerson && this.alive);
    const pos: [number, number, number] = [base[0], base[1], base[2]];
    const ca = easeIO(this.adsT);
    if (ca > 0 && !this.firstPerson) {
      const pvx = px + Math.cos(this.yaw) * 0.55;
      const pvy = py + 1.65;
      const pvz = pz - Math.sin(this.yaw) * 0.55;
      const dist = Math.hypot(base[0] - pvx, base[1] - pvy, base[2] - pvz);
      const shift = Math.min(1.45, Math.max(0, dist - 1.4)) * ca;
      pos[0] += d[0] * shift;
      pos[1] += d[1] * shift;
      pos[2] += d[2] * shift;
    }
    const sc = easeIO(this.scopeT);
    if (sc > 0) {
      const eye = cameraPosition(px, py, pz, this.yaw, this.pitch, true);
      pos[0] += (eye[0] - pos[0]) * sc;
      pos[1] += (eye[1] - pos[1]) * sc;
      pos[2] += (eye[2] - pos[2]) * sc;
    }
    const fovConv = FOV + (ADS_FOV - FOV) * ca;
    const fov = fovConv * Math.pow(SCOPE_FOV / fovConv, sc);
    if (Math.abs(fov - this.fov) > 0.01) {
      this.fov = fov;
      this.camera.fov = fov;
      this.camera.updateProjectionMatrix();
      const buf = this.renderer.getDrawingBufferSize(this.tmp2 as unknown as THREE.Vector2);
      this.fx.setViewport(buf.y || window.innerHeight, fov);
    }
    this.camera.position.set(pos[0], pos[1], pos[2]);
    this.camera.lookAt(pos[0] + d[0], pos[1] + d[1], pos[2] + d[2]);
    this.audio.listener(pos[0], pos[1], pos[2], d[0], d[1], d[2]);
  }

  private resize = () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    const buf = this.renderer.getDrawingBufferSize(this.tmp2 as unknown as THREE.Vector2);
    this.fx.setViewport(buf.y || h, this.fov);
  };

  /** só para testes automáticos (dev): aponta a câmera sem usar o mouse */
  debugSetView(yaw: number, pitch: number) {
    this.yaw = yaw;
    this.pitch = pitch;
  }

  /** só para testes automáticos (dev): segura/solta o botão de mira */
  debugAds(on: boolean) {
    this.adsHeld = on;
  }

  /** só para testes automáticos (dev): simula o mouse travado (o pointer lock do Chromium headless é lento) */
  debugLock() {
    this.locked = true;
    this.audio.unlock();
    this.hooks.onLock(true);
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    clearInterval(this.pingTimer);
    for (const t of this.timers) clearTimeout(t);
    window.removeEventListener("resize", this.resize);
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    window.removeEventListener("blur", this.onBlur);
    window.removeEventListener("mousedown", this.onMouseDown);
    window.removeEventListener("mouseup", this.onMouseUp);
    window.removeEventListener("contextmenu", this.onContextMenu);
    window.removeEventListener("wheel", this.onWheel);
    document.removeEventListener("mousemove", this.onMouseMove);
    document.removeEventListener("pointerlockchange", this.onLockChange);
    this.canvas.removeEventListener("click", this.onCanvasClick);
    if (document.pointerLockElement === this.canvas) document.exitPointerLock();
    for (const av of this.avatars.values()) disposeAvatar(av);
    this.fx.dispose();
    this.renderer.dispose();
  }
}

interface ShotMsg {
  s: string;
  w: string;
  o: number[];
  p: number[][];
}
