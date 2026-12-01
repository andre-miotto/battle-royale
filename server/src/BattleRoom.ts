import { Client, Room } from "colyseus";
import {
  GameState,
  MAX_PLAYERS,
  NAME_MAX,
  NAME_MIN,
  Player,
  PlayerInput,
  TICK_DT,
  TICK_RATE,
  applyInput,
  sanitizeInput,
  SimState,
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
}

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

    const p = new Player();
    p.name = name;
    p.hue = hue;
    p.x = (Math.random() - 0.5) * 30;
    p.z = (Math.random() - 0.5) * 30;
    this.state.players.set(client.sessionId, p);

    this.sims.set(client.sessionId, { x: p.x, y: 0, z: p.z, vy: 0, yaw: 0, queue: [], lastSeq: 0 });
    console.log(`[room ${this.roomId}] + ${name} (${this.clients.length}/${this.maxClients})`);
  }

  onLeave(client: Client) {
    const p = this.state.players.get(client.sessionId);
    this.state.players.delete(client.sessionId);
    this.sims.delete(client.sessionId);
    console.log(`[room ${this.roomId}] - ${p?.name ?? client.sessionId}`);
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
