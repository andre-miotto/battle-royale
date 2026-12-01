import * as THREE from "three";
import { Room, getStateCallbacks } from "colyseus.js";
import {
  GameState,
  MAP_HALF,
  Player,
  PlayerInput,
  SimState,
  TICK_DT,
  applyInput,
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
  hue: number;
  name: string;
  buf: Snap[];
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
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
  sprite.scale.set(3, 0.75, 1);
  sprite.renderOrder = 10;
  return sprite;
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
  const label = makeLabel(name);
  label.position.y = 2.3;
  group.add(label);
  return { group, label, hue, name, buf: [] };
}

function disposeAvatar(a: Avatar) {
  ((a.group.children[0] as THREE.Mesh).material as THREE.Material).dispose();
  a.label.material.map?.dispose();
  a.label.material.dispose();
}

export interface GameHooks {
  onPing(ms: number): void;
  onPlayers(list: { id: string; name: string; hue: number; me: boolean }[]): void;
  onLock(locked: boolean): void;
}

export class Game {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(70, 1, 0.1, 400);
  private avatars = new Map<string, Avatar>();

  // --- jogador local (prediction) ---
  private pred: SimState = { x: 0, y: 0, z: 0, vy: 0, yaw: 0 };
  private prev: SimState = copy(this.pred);
  private pending: PlayerInput[] = [];
  private seq = 0;
  private spawned = false;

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
    const sky = new THREE.Color(0x9ec9f0);
    this.scene.background = sky;
    this.scene.fog = new THREE.Fog(sky, 60, 190);

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x6b7b5a, 1.0));
    const sun = new THREE.DirectionalLight(0xffffff, 1.4);
    sun.position.set(30, 60, 20);
    this.scene.add(sun);

    const size = MAP_HALF * 2;
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(size, size),
      new THREE.MeshLambertMaterial({ color: 0x6f8f5a }),
    );
    ground.rotation.x = -Math.PI / 2;
    this.scene.add(ground);

    const grid = new THREE.GridHelper(size, size / 5, 0xd9f0c8, 0x9cc283);
    grid.position.y = 0.02;
    this.scene.add(grid);

    // paredes baixas marcando o limite do mapa
    const wallMat = new THREE.MeshLambertMaterial({ color: 0x8a8f98 });
    const t = 1;
    const h = 1.5;
    const walls: [number, number, number, number][] = [
      [0, -MAP_HALF - t / 2, size + 2 * t, t],
      [0, MAP_HALF + t / 2, size + 2 * t, t],
      [-MAP_HALF - t / 2, 0, t, size],
      [MAP_HALF + t / 2, 0, t, size],
    ];
    for (const [x, z, w, d] of walls) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), wallMat);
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
      this.avatars.set(id, av);
      this.scene.add(av.group);

      if (isMe) {
        // primeiro estado vindo do servidor = posição de spawn
        this.pred = { x: player.x, y: player.y, z: player.z, vy: player.vy, yaw: player.yaw };
        this.prev = copy(this.pred);
        this.yaw = player.yaw;
        this.spawned = true;
      } else {
        av.buf.push({ t: performance.now(), x: player.x, y: player.y, z: player.z, yaw: player.yaw });
        av.group.position.set(player.x, player.y, player.z);
        av.group.rotation.y = player.yaw;
      }

      $(player).onChange(() => {
        if (isMe) this.reconcile(player);
        else {
          av.buf.push({ t: performance.now(), x: player.x, y: player.y, z: player.z, yaw: player.yaw });
          if (av.buf.length > 24) av.buf.shift();
        }
      });
      this.emitPlayers();
    });

    $(this.room.state).players.onRemove((_p: Player, id: string) => {
      const av = this.avatars.get(id);
      if (av) {
        this.scene.remove(av.group);
        disposeAvatar(av);
        this.avatars.delete(id);
      }
      this.emitPlayers();
    });

    this.room.onMessage("pong", (t: number) => this.hooks.onPing(Math.round(performance.now() - t)));
  }

  private emitPlayers() {
    const me = this.room.sessionId;
    this.hooks.onPlayers(
      [...this.avatars.entries()].map(([id, a]) => ({ id, name: a.name, hue: a.hue, me: id === me })),
    );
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
  }

  private onKeyDown = (e: KeyboardEvent) => {
    if (e.repeat) return;
    this.keys.add(e.code);
    if (e.code === "KeyV") this.firstPerson = !this.firstPerson;
    if (e.code === "Space") e.preventDefault();
  };
  private onKeyUp = (e: KeyboardEvent) => this.keys.delete(e.code);
  private onBlur = () => this.keys.clear();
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
    if (!this.spawned) return;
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

    const me = this.avatars.get(this.room.sessionId);
    if (me && this.spawned) {
      me.group.position.set(
        lerp(this.prev.x, this.pred.x, alpha),
        lerp(this.prev.y, this.pred.y, alpha),
        lerp(this.prev.z, this.pred.z, alpha),
      );
      me.group.rotation.y = this.yaw;
      me.group.visible = !this.firstPerson;
      me.label.visible = false; // não precisa ver o próprio nome
    }

    // remotos: interpolação entre snapshots recebidos
    const rt = now - INTERP_DELAY_MS;
    for (const [id, av] of this.avatars) {
      if (id === this.room.sessionId || av.buf.length === 0) continue;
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

    this.updateCamera();
    this.renderer.render(this.scene, this.camera);
  };

  private updateCamera() {
    const px = lerp(this.prev.x, this.pred.x, this.acc / TICK_DT);
    const py = lerp(this.prev.y, this.pred.y, this.acc / TICK_DT);
    const pz = lerp(this.prev.z, this.pred.z, this.acc / TICK_DT);
    const cp = Math.cos(this.pitch);
    // direção para onde se olha
    const dx = -Math.sin(this.yaw) * cp;
    const dy = Math.sin(this.pitch);
    const dz = -Math.cos(this.yaw) * cp;

    if (this.firstPerson) {
      this.camera.position.set(px, py + 1.55, pz);
      this.camera.lookAt(px + dx, py + 1.55 + dy, pz + dz);
    } else {
      const dist = 5.5;
      const tx = px;
      const ty = py + 1.4;
      const tz = pz;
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
    document.removeEventListener("mousemove", this.onMouseMove);
    document.removeEventListener("pointerlockchange", this.onLockChange);
    this.canvas.removeEventListener("click", this.onCanvasClick);
    if (document.pointerLockElement === this.canvas) document.exitPointerLock();
    for (const av of this.avatars.values()) disposeAvatar(av);
    this.renderer.dispose();
  }
}
