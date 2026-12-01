import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { Room, getStateCallbacks } from "colyseus.js";
import {
  GameState,
  INVENTORY_SLOTS,
  InvState,
  MAP,
  MAP_HALF,
  Player,
  PlayerInput,
  SimState,
  TICK_DT,
  WEAPONS,
  WeaponKind,
  applyInput,
  solidAt,
} from "@br/shared";

/** Outros jogadores são desenhados ~100 ms no passado para ficarem suaves. */
const INTERP_DELAY_MS = 100;
const MAX_PENDING = 120;
const MOUSE_SENS = 0.0022;

interface Snap {
  t: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
}

interface Avatar {
  group: THREE.Group;
  label: THREE.Sprite;
  gun: THREE.Mesh;
  hue: number;
  name: string;
  alive: boolean;
  weapon: string;
  buf: Snap[];
}

export interface RosterEntry {
  id: string;
  name: string;
  hue: number;
  me: boolean;
  alive: boolean;
}

const copy = (s: SimState): SimState => ({ x: s.x, y: s.y, z: s.z, vy: s.vy, yaw: s.yaw });
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
function lerpAngle(a: number, b: number, t: number) {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

// Geometrias/materiais compartilhados entre todos os bonecos
const bodyGeo = new THREE.CapsuleGeometry(0.35, 0.9, 4, 12);
const visorGeo = new THREE.BoxGeometry(0.5, 0.16, 0.2);
const visorMat = new THREE.MeshLambertMaterial({ color: 0x10141a });
const gunGeo = new THREE.BoxGeometry(0.1, 0.14, 1);
const gunMat = new THREE.MeshLambertMaterial({ color: 0x20252d });
const GUN_LEN: Record<WeaponKind, number> = { pistol: 0.35, smg: 0.55, shotgun: 0.8, rifle: 0.9, sniper: 1.15 };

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

function setWeapon(av: Avatar, id: string) {
  av.weapon = id;
  const def = WEAPONS[id];
  if (!def) {
    av.gun.visible = false;
    return;
  }
  const len = GUN_LEN[def.kind];
  av.gun.visible = true;
  av.gun.scale.set(1, 1, len);
  av.gun.position.set(0.32, 1.0, -0.2 - len / 2);
}

function makeAvatar(name: string, hue: number): Avatar {
  const color = new THREE.Color().setHSL(hue / 360, 0.7, 0.5);
  const group = new THREE.Group();
  const body = new THREE.Mesh(bodyGeo, new THREE.MeshLambertMaterial({ color }));
  body.position.y = 0.8; // capsula: 0.9 + 2*0.35 = 1.6 de altura
  group.add(body);
  // "viseira" mostra para onde o boneco está olhando (frente = -Z local)
  const visor = new THREE.Mesh(visorGeo, visorMat);
  visor.position.set(0, 1.28, -0.28);
  group.add(visor);
  const gun = new THREE.Mesh(gunGeo, gunMat);
  gun.visible = false;
  group.add(gun);
  const label = makeLabel(name);
  label.position.y = 2.3;
  group.add(label);
  return { group, label, gun, hue, name, alive: true, weapon: "", buf: [] };
}

function disposeAvatar(a: Avatar) {
  ((a.group.children[0] as THREE.Mesh).material as THREE.Material).dispose();
  a.label.material.map?.dispose();
  a.label.material.dispose();
}

export interface GameHooks {
  onPing(ms: number): void;
  onRoster(list: RosterEntry[]): void;
  onLock(locked: boolean): void;
  onVitals(hp: number, shield: number): void;
  onHit(amount: number): void;
  onInventory(inv: InvState): void;
  onAlive(alive: boolean): void;
  onFrame(me: { x: number; z: number; yaw: number }): void;
  onScoreboard(show: boolean): void;
}

export class Game {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(70, 1, 0.2, 800);
  private avatars = new Map<string, Avatar>();

  // --- jogador local (prediction) ---
  private pred: SimState = { x: 0, y: 0, z: 0, vy: 0, yaw: 0 };
  private prev: SimState = copy(this.pred);
  private pending: PlayerInput[] = [];
  private seq = 0;
  private spawned = false;
  private alive = true;
  private lastTotal = -1;

  // --- inventário (cópia local; o servidor é quem manda) ---
  private inv: InvState | null = null;

  // --- input ---
  private keys = new Set<string>();
  private yaw = 0;
  private pitch = -0.25;
  private firstPerson = false;
  private locked = false;

  private acc = 0;
  private last = performance.now();
  private raf = 0;
  private pingTimer = 0;
  private disposed = false;

  constructor(private canvas: HTMLCanvasElement, private room: Room<GameState>, private hooks: GameHooks) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.buildWorld();
    this.bindRoom();
    this.bindInput();
    this.resize();
    window.addEventListener("resize", this.resize);
    this.pingTimer = window.setInterval(() => this.room.send("ping", performance.now()), 2000);
    this.room.send("ping", performance.now());
    this.raf = requestAnimationFrame(this.frame);
  }

  // ------------------------------------------------------------------ mundo
  private buildWorld() {
    const horizon = new THREE.Color(0xcfe8ff);
    this.scene.background = horizon;
    this.scene.fog = new THREE.Fog(horizon, 70, 230);

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x7d9060, 1.05));
    const sun = new THREE.DirectionalLight(0xfff3d6, 1.5);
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
      setWeapon(av, player.weapon);
      av.group.visible = player.alive;
      this.avatars.set(id, av);
      this.scene.add(av.group);

      if (isMe) {
        // primeiro estado vindo do servidor = posição de spawn
        this.pred = { x: player.x, y: player.y, z: player.z, vy: player.vy, yaw: player.yaw };
        this.prev = copy(this.pred);
        this.yaw = player.yaw;
        this.alive = player.alive;
        this.spawned = true;
        this.syncVitals(player);
      } else {
        av.buf.push({ t: performance.now(), x: player.x, y: player.y, z: player.z, yaw: player.yaw });
        av.group.position.set(player.x, player.y, player.z);
        av.group.rotation.y = player.yaw;
      }

      $(player).onChange(() => {
        if (player.alive !== av.alive) {
          av.alive = player.alive;
          this.emitRoster();
        }
        if (player.weapon !== av.weapon) setWeapon(av, player.weapon);
        if (isMe) {
          this.syncVitals(player);
          this.reconcile(player);
        } else {
          this.pushSnap(av, { t: performance.now(), x: player.x, y: player.y, z: player.z, yaw: player.yaw });
        }
      });
      this.emitRoster();
    });

    $(this.room.state).players.onRemove((_p: Player, id: string) => {
      const av = this.avatars.get(id);
      if (av) {
        this.scene.remove(av.group);
        disposeAvatar(av);
        this.avatars.delete(id);
      }
      this.emitRoster();
    });

    this.room.onMessage("pong", (t: number) => this.hooks.onPing(Math.round(performance.now() - t)));
    this.room.onMessage("inv", (inv: InvState) => {
      this.inv = inv;
      this.hooks.onInventory(inv);
    });
    // handlers registrados: agora o servidor pode mandar o inventário
    this.room.send("ready");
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
      [...this.avatars.entries()].map(([id, a]) => ({ id, name: a.name, hue: a.hue, me: id === me, alive: a.alive })),
    );
  }

  /** Vida/escudo/vivo do jogador local → HUD. */
  private syncVitals(p: Player) {
    const total = p.hp + p.shield;
    if (this.lastTotal >= 0 && total < this.lastTotal) this.hooks.onHit(this.lastTotal - total);
    this.lastTotal = total;
    this.hooks.onVitals(p.hp, p.shield);
    if (p.alive !== this.alive) {
      this.alive = p.alive;
      if (!p.alive) this.keys.clear();
      this.hooks.onAlive(p.alive);
    }
  }

  /** Reconciliação: parte do estado do servidor e reaplica os inputs ainda não confirmados. */
  private reconcile(s: Player) {
    while (this.pending.length && this.pending[0].seq <= s.lastSeq) this.pending.shift();
    const st: SimState = { x: s.x, y: s.y, z: s.z, vy: s.vy, yaw: s.yaw };
    for (const inp of this.pending) applyInput(st, inp, TICK_DT);
    const err = Math.hypot(st.x - this.pred.x, st.y - this.pred.y, st.z - this.pred.z);
    this.pred = st;
    if (err > 3) this.prev = copy(st); // correção grande: teleporta em vez de deslizar
  }

  // ------------------------------------------------------------------ input
  private bindInput() {
    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    window.addEventListener("blur", this.onBlur);
    document.addEventListener("mousemove", this.onMouseMove);
    document.addEventListener("pointerlockchange", this.onLockChange);
    this.canvas.addEventListener("click", this.onCanvasClick);
    window.addEventListener("wheel", this.onWheel, { passive: true });
  }

  private selectSlot(slot: number) {
    if (!this.inv || slot < 0 || slot >= INVENTORY_SLOTS || !this.inv.slots[slot]) return;
    if (this.inv.selected === slot || !this.alive) return;
    this.inv = { ...this.inv, selected: slot }; // otimista; o servidor confirma com "inv"
    this.hooks.onInventory(this.inv);
    this.room.send("select", slot);
  }

  private onKeyDown = (e: KeyboardEvent) => {
    if (e.code === "Tab") {
      e.preventDefault();
      this.hooks.onScoreboard(true);
    }
    if (e.repeat) return;
    this.keys.add(e.code);
    if (e.code === "KeyV") this.firstPerson = !this.firstPerson;
    if (e.code === "KeyK") this.room.send("testdmg"); // provisório: testar barras de vida/escudo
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
    this.hooks.onScoreboard(false);
  };
  private onWheel = (e: WheelEvent) => {
    if (!this.inv || !this.locked || e.deltaY === 0) return;
    const dir = e.deltaY > 0 ? 1 : -1;
    for (let k = 1; k <= INVENTORY_SLOTS; k++) {
      const slot = (this.inv.selected + dir * k + INVENTORY_SLOTS * 2) % INVENTORY_SLOTS;
      if (this.inv.slots[slot]) {
        this.selectSlot(slot);
        return;
      }
    }
  };
  private onCanvasClick = () => {
    if (!this.locked) void this.canvas.requestPointerLock();
  };
  private onLockChange = () => {
    this.locked = document.pointerLockElement === this.canvas;
    this.hooks.onLock(this.locked);
  };
  private onMouseMove = (e: MouseEvent) => {
    if (!this.locked) return;
    this.yaw -= e.movementX * MOUSE_SENS;
    this.pitch = Math.max(-1.35, Math.min(1.35, this.pitch - e.movementY * MOUSE_SENS));
  };

  private readInput(): PlayerInput {
    const k = this.keys;
    const fwd = (k.has("KeyW") || k.has("ArrowUp") ? 1 : 0) - (k.has("KeyS") || k.has("ArrowDown") ? 1 : 0);
    const right = (k.has("KeyD") || k.has("ArrowRight") ? 1 : 0) - (k.has("KeyA") || k.has("ArrowLeft") ? 1 : 0);
    return {
      seq: ++this.seq,
      fwd,
      right,
      yaw: this.yaw,
      jump: k.has("Space"),
      sprint: k.has("ShiftLeft") || k.has("ShiftRight"),
    };
  }

  // ------------------------------------------------------------------- loop
  private step() {
    if (!this.spawned || !this.alive) return; // eliminado: não simula nem envia input
    const input = this.readInput();
    this.prev = copy(this.pred);
    applyInput(this.pred, input, TICK_DT);
    this.pending.push(input);
    if (this.pending.length > MAX_PENDING) this.pending.shift();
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

    const me = this.avatars.get(this.room.sessionId);
    if (me && this.spawned) {
      me.group.position.set(px, py, pz);
      me.group.rotation.y = this.yaw;
      me.group.visible = !this.firstPerson && this.alive;
      me.label.visible = false; // não precisa ver o próprio nome
    }

    // remotos: interpolação entre snapshots recebidos
    const rt = now - INTERP_DELAY_MS;
    for (const [id, av] of this.avatars) {
      if (id === this.room.sessionId || av.buf.length === 0) continue;
      av.group.visible = av.alive;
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
      av.group.position.set(lerp(a.x, c.x, f), lerp(a.y, c.y, f), lerp(a.z, c.z, f));
      av.group.rotation.y = lerpAngle(a.yaw, c.yaw, f);
    }

    this.updateCamera(px, py, pz);
    this.renderer.render(this.scene, this.camera);
    if (this.spawned) this.hooks.onFrame({ x: px, z: pz, yaw: this.yaw });
  };

  private updateCamera(px: number, py: number, pz: number) {
    const cp = Math.cos(this.pitch);
    // direção para onde se olha
    const dx = -Math.sin(this.yaw) * cp;
    const dy = Math.sin(this.pitch);
    const dz = -Math.cos(this.yaw) * cp;

    if (this.firstPerson) {
      this.camera.position.set(px, py + 1.55, pz);
      this.camera.lookAt(px + dx, py + 1.55 + dy, pz + dz);
    } else {
      const tx = px;
      const ty = py + 1.4;
      const tz = pz;
      // câmera em 3ª pessoa não atravessa paredes: anda ao longo do raio e para antes do sólido
      let dist = 5.5;
      for (let t = 0.6; t <= 5.5; t += 0.3) {
        const x = tx - dx * t;
        const y = ty - dy * t;
        const z = tz - dz * t;
        if (y < 0.2 || solidAt(x, y, z, 0.25)) {
          dist = Math.max(0.9, t - 0.3);
          break;
        }
      }
      this.camera.position.set(tx - dx * dist, Math.max(0.25, ty - dy * dist), tz - dz * dist);
      this.camera.lookAt(tx, ty, tz);
    }
  }

  private resize = () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  };

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    clearInterval(this.pingTimer);
    window.removeEventListener("resize", this.resize);
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    window.removeEventListener("blur", this.onBlur);
    window.removeEventListener("wheel", this.onWheel);
    document.removeEventListener("mousemove", this.onMouseMove);
    document.removeEventListener("pointerlockchange", this.onLockChange);
    this.canvas.removeEventListener("click", this.onCanvasClick);
    if (document.pointerLockElement === this.canvas) document.exitPointerLock();
    for (const av of this.avatars.values()) disposeAvatar(av);
    this.renderer.dispose();
  }
}
