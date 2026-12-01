import { Client, Room } from "colyseus";
import {
  GameState,
  INVENTORY_SLOTS,
  InvState,
  MAX_HEALTH,
  MAX_PLAYERS,
  MAX_SHIELD,
  NAME_MAX,
  NAME_MIN,
  Player,
  PlayerInput,
  RESPAWN_SECONDS,
  SimState,
  TICK_DT,
  TICK_RATE,
  applyDamage,
  applyInput,
  findSpawn,
  makeStartingInventory,
  sanitizeInput,
} from "@br/shared";

interface JoinOptions {
  name?: unknown;
  hue?: unknown;
  code?: unknown;
}

/** Limite de inputs enfileirados por jogador (evita flood / memória infinita). */
const MAX_QUEUE = 10;

/** Estado de simulação privado do servidor (não é enviado aos clientes). */
interface Sim extends SimState {
  queue: PlayerInput[];
  lastSeq: number;
  /** inventário é privado: vai só para o dono, por mensagem */
  inv: InvState;
}

/**
 * Ferramentas de teste (tecla K no cliente = levar dano). Provisório, até existir tiro de verdade.
 * Desligue no servidor com TEST_TOOLS=0.
 */
const TEST_TOOLS = process.env.TEST_TOOLS !== "0";
const TEST_DAMAGE = 25;

function cleanName(raw: unknown): string {
  const s = typeof raw === "string" ? raw : "";
  // remove caracteres de controle e espaços repetidos
  return s
    .replace(/[\u0000-\u001f\u007f<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, NAME_MAX);
}

export class BattleRoom extends Room<GameState> {
  maxClients = MAX_PLAYERS;
  private sims = new Map<string, Sim>();

  // Monitor de tick: em hospedagem fraca (ex.: 0,1 CPU) o loop pode atrasar e o jogo "engasga".
  private lastTickAt = 0;
  private tickSum = 0;
  private tickMax = 0;
  private tickCount = 0;

  onCreate(options: JoinOptions) {
    this.setState(new GameState());
    this.setPatchRate(1000 / TICK_RATE);
    this.setSimulationInterval(() => this.tick(), 1000 / TICK_RATE);
    // Sala some sozinha quando todos saem.
    this.autoDispose = true;

    this.onMessage("input", (client, raw) => {
      const sim = this.sims.get(client.sessionId);
      if (!sim) return;
      const input = sanitizeInput(raw);
      if (!input) return;
      // só aceita seq crescente
      const tail = sim.queue.length ? sim.queue[sim.queue.length - 1].seq : sim.lastSeq;
      if (input.seq <= tail) return;
      if (sim.queue.length >= MAX_QUEUE) sim.queue.shift();
      sim.queue.push(input);
    });

    // medição de ping feita pelo próprio cliente
    this.onMessage("ping", (client, t) => {
      if (typeof t === "number") client.send("pong", t);
    });

    // o cliente avisa quando já registrou os handlers; só então enviamos o inventário
    // (mensagem enviada em onJoin pode chegar antes do handler existir e se perder)
    this.onMessage("ready", (client) => {
      const sim = this.sims.get(client.sessionId);
      if (sim) client.send("inv", sim.inv);
    });

    this.onMessage("select", (client, slot) => {
      const sim = this.sims.get(client.sessionId);
      const p = this.state.players.get(client.sessionId);
      if (!sim || !p || !p.alive) return;
      if (typeof slot !== "number" || !Number.isInteger(slot) || slot < 0 || slot >= INVENTORY_SLOTS) return;
      const item = sim.inv.slots[slot];
      if (!item) return;
      sim.inv.selected = slot;
      p.weapon = item.id;
      client.send("inv", sim.inv);
    });

    this.onMessage("testdmg", (client) => {
      if (TEST_TOOLS) this.damage(client.sessionId, TEST_DAMAGE);
    });

    console.log(`[room ${this.roomId}] criada (code=${String(options.code ?? "")})`);
  }

  onAuth(_client: Client, options: JoinOptions) {
    const name = cleanName(options?.name);
    if (name.length < NAME_MIN) throw new Error(`Apelido deve ter ${NAME_MIN}-${NAME_MAX} caracteres.`);
    return true;
  }

  onJoin(client: Client, options: JoinOptions) {
    let name = cleanName(options.name);
    // evita nomes repetidos na mesma sala
    const taken = new Set([...this.state.players.values()].map((p) => p.name.toLowerCase()));
    if (taken.has(name.toLowerCase())) {
      let i = 2;
      while (taken.has(`${name}${i}`.toLowerCase())) i++;
      name = `${name.slice(0, NAME_MAX - String(i).length)}${i}`;
    }

    const hueRaw = typeof options.hue === "number" && Number.isFinite(options.hue) ? options.hue : Math.random() * 360;
    const hue = ((hueRaw % 360) + 360) % 360;

    const spawn = findSpawn(Math.random);
    const inv = makeStartingInventory();
    const p = new Player();
    p.name = name;
    p.hue = hue;
    p.x = spawn.x;
    p.z = spawn.z;
    p.hp = MAX_HEALTH;
    p.shield = MAX_SHIELD;
    p.alive = true;
    p.weapon = inv.slots[inv.selected]?.id ?? "";
    this.state.players.set(client.sessionId, p);

    this.sims.set(client.sessionId, { x: p.x, y: 0, z: p.z, vy: 0, yaw: 0, queue: [], lastSeq: 0, inv });
    console.log(`[room ${this.roomId}] + ${name} (${this.clients.length}/${this.maxClients})`);
  }

  onLeave(client: Client) {
    const p = this.state.players.get(client.sessionId);
    this.state.players.delete(client.sessionId);
    this.sims.delete(client.sessionId);
    console.log(`[room ${this.roomId}] - ${p?.name ?? client.sessionId}`);
  }

  /** Único caminho para tirar vida: o escudo absorve primeiro; vida 0 = eliminado. */
  private damage(id: string, amount: number) {
    const p = this.state.players.get(id);
    if (!p || !p.alive) return;
    const r = applyDamage(p.hp, p.shield, amount);
    p.hp = r.hp;
    p.shield = r.shield;
    if (p.hp <= 0) {
      p.alive = false;
      this.clock.setTimeout(() => this.respawn(id), RESPAWN_SECONDS * 1000);
    }
  }

  /** Respawn provisório (no jogo final, eliminado = fora da partida). */
  private respawn(id: string) {
    const p = this.state.players.get(id);
    const sim = this.sims.get(id);
    if (!p || !sim) return; // saiu enquanto estava eliminado
    const spawn = findSpawn(Math.random);
    sim.x = spawn.x;
    sim.y = 0;
    sim.z = spawn.z;
    sim.vy = 0;
    sim.queue.length = 0;
    sim.inv = makeStartingInventory();
    p.x = sim.x;
    p.y = 0;
    p.z = sim.z;
    p.vy = 0;
    p.hp = MAX_HEALTH;
    p.shield = MAX_SHIELD;
    p.weapon = sim.inv.slots[0]?.id ?? "";
    p.alive = true;
    this.clients.find((c) => c.sessionId === id)?.send("inv", sim.inv);
  }

  private monitorTick() {
    const now = performance.now();
    if (this.lastTickAt) {
      const d = now - this.lastTickAt;
      this.tickSum += d;
      this.tickMax = Math.max(this.tickMax, d);
      this.tickCount++;
      if (this.tickCount >= TICK_RATE * 10) {
        // a cada ~10 s: intervalo médio/máximo entre ticks (ideal: ~33 ms)
        console.log(
          `[room ${this.roomId}] tick médio ${(this.tickSum / this.tickCount).toFixed(1)} ms, máx ${this.tickMax.toFixed(0)} ms, jogadores ${this.clients.length}`,
        );
        this.tickSum = this.tickMax = this.tickCount = 0;
      }
    }
    this.lastTickAt = now;
  }

  private tick() {
    this.monitorTick();
    for (const [id, sim] of this.sims) {
      const p = this.state.players.get(id);
      if (!p) continue;

      // eliminado: descarta os inputs (mas confirma o seq para o cliente não acumular pendências)
      if (!p.alive) {
        while (sim.queue.length) sim.lastSeq = sim.queue.shift()!.seq;
        p.lastSeq = sim.lastSeq;
        continue;
      }

      // 1 input por tick; se o cliente acumulou atraso, processa 2 para alcançar.
      const n = sim.queue.length > 3 ? 2 : sim.queue.length > 0 ? 1 : 0;
      for (let i = 0; i < n; i++) {
        const input = sim.queue.shift()!;
        applyInput(sim, input, TICK_DT);
        sim.lastSeq = input.seq;
      }
      if (n > 0) {
        p.x = sim.x;
        p.y = sim.y;
        p.z = sim.z;
        p.vy = sim.vy;
        p.yaw = sim.yaw;
        p.lastSeq = sim.lastSeq;
      }
    }
  }
}
