import { Client, Room } from "colyseus";
import {
  CombatState,
  GameState,
  INTERP_DELAY_MS,
  MAX_HEALTH,
  MAX_PLAYERS,
  MAX_SHIELD,
  NAME_MAX,
  NAME_MIN,
  Player,
  PlayerInput,
  RESPAWN_SECONDS,
  SimState,
  Target,
  TICK_DT,
  TICK_RATE,
  WeaponDef,
  applyDamage,
  applyInput,
  findSpawn,
  fireShot,
  makeCombatState,
  sanitizeInput,
  stepCombat,
} from "@br/shared";

interface JoinOptions {
  name?: unknown;
  hue?: unknown;
  code?: unknown;
}

/** Limite de inputs enfileirados por jogador (evita flood / memória infinita). */
const MAX_QUEUE = 10;
/** Quantos ticks de posições guardamos para a compensação de lag (~0,5 s). */
const HISTORY_TICKS = 16;
/** Teto de quanto o servidor aceita "voltar no tempo" por causa do ping do atirador. */
const MAX_REWIND_MS = 300;

/** Estado de simulação privado do servidor (não é enviado aos clientes). */
interface Sim extends SimState {
  queue: PlayerInput[];
  lastSeq: number;
  pitch: number;
  fp: boolean;
  ads: boolean;
  /** armas, munição, recarga, cadência: só o dono recebe (mensagem "combat") */
  combat: CombatState;
  /** ping de ida e volta informado pelo cliente (suavizado e limitado) */
  rtt: number;
}

type Pos = { x: number; y: number; z: number };

/**
 * Ferramentas de teste (teletransporte e dano em si mesmo). DESLIGADAS por padrão porque permitem trapaça;
 * ligue só ao rodar os testes automáticos: TEST_TOOLS=1.
 */
const TEST_TOOLS = process.env.TEST_TOOLS === "1";
const TEST_DAMAGE = 25;

function cleanName(raw: unknown): string {
  const s = typeof raw === "string" ? raw : "";
  return s
    .replace(/[\u0000-\u001f\u007f<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, NAME_MAX);
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export class BattleRoom extends Room<GameState> {
  maxClients = MAX_PLAYERS;
  private sims = new Map<string, Sim>();
  /** posições dos últimos ticks, para "voltar no tempo" ao validar um tiro */
  private history: Map<string, Pos>[] = [];

  // Monitor de tick: em hospedagem fraca (ex.: 0,1 CPU) o loop pode atrasar e o jogo "engasga".
  private lastTickAt = 0;
  private tickSum = 0;
  private tickMax = 0;
  private tickCount = 0;

  onCreate(options: JoinOptions) {
    this.setState(new GameState());
    this.setPatchRate(1000 / TICK_RATE);
    this.setSimulationInterval(() => this.tick(), 1000 / TICK_RATE);
    this.autoDispose = true;

    this.onMessage("input", (client, raw) => {
      const sim = this.sims.get(client.sessionId);
      if (!sim) return;
      const input = sanitizeInput(raw);
      if (!input) return;
      const tail = sim.queue.length ? sim.queue[sim.queue.length - 1].seq : sim.lastSeq;
      if (input.seq <= tail) return;
      if (sim.queue.length >= MAX_QUEUE) sim.queue.shift();
      sim.queue.push(input);
    });

    this.onMessage("ping", (client, t) => {
      if (typeof t === "number") client.send("pong", t);
    });
    // ping medido pelo cliente, usado na compensação de lag (limitado: não dá para abusar)
    this.onMessage("rtt", (client, ms) => {
      const sim = this.sims.get(client.sessionId);
      if (!sim || typeof ms !== "number" || !Number.isFinite(ms)) return;
      const v = Math.min(MAX_REWIND_MS, Math.max(0, ms));
      sim.rtt = sim.rtt === 0 ? v : sim.rtt * 0.6 + v * 0.4;
    });

    // o cliente avisa quando já registrou os handlers; só então enviamos o estado de combate
    this.onMessage("ready", (client) => {
      const sim = this.sims.get(client.sessionId);
      if (sim) this.sendCombat(client.sessionId, sim);
    });

    if (TEST_TOOLS) {
      this.onMessage("testdmg", (client) => this.damage(client.sessionId, TEST_DAMAGE, null, null, false));
      this.onMessage("testpos", (client, m: { x?: number; z?: number }) => {
        const sim = this.sims.get(client.sessionId);
        const p = this.state.players.get(client.sessionId);
        if (!sim || !p || typeof m?.x !== "number" || typeof m?.z !== "number") return;
        sim.x = p.x = m.x;
        sim.z = p.z = m.z;
        sim.y = p.y = 0;
        sim.vy = p.vy = 0;
        sim.queue.length = 0;
      });
    }

    console.log(`[room ${this.roomId}] criada (code=${String(options.code ?? "")}, testTools=${TEST_TOOLS})`);
  }

  onAuth(_client: Client, options: JoinOptions) {
    const name = cleanName(options?.name);
    if (name.length < NAME_MIN) throw new Error(`Apelido deve ter ${NAME_MIN}-${NAME_MAX} caracteres.`);
    return true;
  }

  onJoin(client: Client, options: JoinOptions) {
    let name = cleanName(options.name);
    const taken = new Set([...this.state.players.values()].map((p) => p.name.toLowerCase()));
    if (taken.has(name.toLowerCase())) {
      let i = 2;
      while (taken.has(`${name}${i}`.toLowerCase())) i++;
      name = `${name.slice(0, NAME_MAX - String(i).length)}${i}`;
    }

    const hueRaw = typeof options.hue === "number" && Number.isFinite(options.hue) ? options.hue : Math.random() * 360;
    const hue = ((hueRaw % 360) + 360) % 360;

    const spawn = findSpawn(Math.random);
    const combat = makeCombatState();
    const p = new Player();
    p.name = name;
    p.hue = hue;
    p.x = spawn.x;
    p.z = spawn.z;
    p.hp = MAX_HEALTH;
    p.shield = MAX_SHIELD;
    p.alive = true;
    p.weapon = combat.slots[combat.selected]?.id ?? "";
    this.state.players.set(client.sessionId, p);

    this.sims.set(client.sessionId, {
      x: p.x, y: 0, z: p.z, vy: 0, yaw: 0, pitch: 0, fp: false, ads: false,
      queue: [], lastSeq: 0, combat, rtt: 0,
    });
    console.log(`[room ${this.roomId}] + ${name} (${this.clients.length}/${this.maxClients})`);
  }

  onLeave(client: Client) {
    const p = this.state.players.get(client.sessionId);
    this.state.players.delete(client.sessionId);
    this.sims.delete(client.sessionId);
    console.log(`[room ${this.roomId}] - ${p?.name ?? client.sessionId}`);
  }

  // ------------------------------------------------------------------ combate
  private sendCombat(id: string, sim: Sim) {
    this.clients.find((c) => c.sessionId === id)?.send("combat", { c: sim.combat, seq: sim.lastSeq });
  }

  /** Alvos como estavam quando o atirador viu a cena (ping + atraso de interpolação do cliente). */
  private targetsFor(shooter: Sim, shooterId: string): Target[] {
    const lagTicks = Math.round(((shooter.rtt + INTERP_DELAY_MS) / 1000) * TICK_RATE);
    const idx = this.history.length - 1 - Math.max(0, lagTicks - 1);
    const snap = this.history[Math.max(0, idx)];
    const out: Target[] = [];
    if (!snap) return out;
    for (const [id, pos] of snap) {
      if (id === shooterId) continue;
      if (!this.state.players.get(id)?.alive) continue;
      out.push({ id, x: pos.x, y: pos.y, z: pos.z });
    }
    return out;
  }

  private handleShot(id: string, sim: Sim, def: WeaponDef) {
    const res = fireShot(
      { x: sim.x, y: sim.y, z: sim.z, yaw: sim.yaw, pitch: sim.pitch, fp: sim.fp, ads: sim.ads },
      def,
      this.targetsFor(sim, id),
      id,
      Math.random,
    );

    // soma o dano por vítima (a escopeta acerta várias vezes de uma vez)
    const dmg = new Map<string, { total: number; head: boolean }>();
    for (const pel of res.pellets) {
      if ((pel.kind === "body" || pel.kind === "head") && pel.id) {
        const e = dmg.get(pel.id) ?? { total: 0, head: false };
        e.total += def.damage * (pel.kind === "head" ? def.headMult : 1);
        e.head ||= pel.kind === "head";
        dmg.set(pel.id, e);
      }
    }

    // todos veem o tiro (clarão, rastro, impacto, som)
    this.broadcast("shot", {
      s: id,
      w: def.id,
      o: res.origin.map(r2),
      p: res.pellets.map((p) => [
        r2(p.point[0]), r2(p.point[1]), r2(p.point[2]),
        p.kind === "none" ? 0 : p.kind === "world" ? 1 : p.kind === "body" ? 2 : 3,
        r2(p.normal[0]), r2(p.normal[1]), r2(p.normal[2]),
      ]),
    });

    const shooterClient = this.clients.find((c) => c.sessionId === id);
    for (const [vid, e] of dmg) {
      const killed = this.damage(vid, Math.round(e.total), id, def.id, e.head);
      shooterClient?.send("hit", { v: vid, d: Math.round(e.total), h: e.head, k: killed });
    }
  }

  /** Único caminho para tirar vida: o escudo absorve primeiro; vida 0 = eliminado. Retorna true se matou. */
  private damage(id: string, amount: number, by: string | null, weapon: string | null, head: boolean): boolean {
    const p = this.state.players.get(id);
    if (!p || !p.alive) return false;
    const r = applyDamage(p.hp, p.shield, amount);
    p.hp = r.hp;
    p.shield = r.shield;

    const attacker = by ? this.sims.get(by) : undefined;
    this.clients
      .find((c) => c.sessionId === id)
      ?.send("hurt", { d: amount, x: r2(attacker?.x ?? 0), z: r2(attacker?.z ?? 0), f: attacker ? 1 : 0 });

    if (p.hp > 0) return false;
    p.alive = false;
    if (by && by !== id) {
      const killer = this.state.players.get(by);
      if (killer) killer.kills = Math.min(255, killer.kills + 1);
    }
    this.broadcast("kill", { k: by, v: id, w: weapon, h: head });
    this.clock.setTimeout(() => this.respawn(id), RESPAWN_SECONDS * 1000);
    return true;
  }

  /** Respawn provisório (no jogo final, eliminado = fora da partida). */
  private respawn(id: string) {
    const p = this.state.players.get(id);
    const sim = this.sims.get(id);
    if (!p || !sim) return;
    const spawn = findSpawn(Math.random);
    sim.x = spawn.x;
    sim.y = 0;
    sim.z = spawn.z;
    sim.vy = 0;
    sim.queue.length = 0;
    sim.combat = makeCombatState();
    p.x = sim.x;
    p.y = 0;
    p.z = sim.z;
    p.vy = 0;
    p.hp = MAX_HEALTH;
    p.shield = MAX_SHIELD;
    p.weapon = sim.combat.slots[0]?.id ?? "";
    p.alive = true;
    this.sendCombat(id, sim);
  }

  // --------------------------------------------------------------------- tick
  private monitorTick() {
    const now = performance.now();
    if (this.lastTickAt) {
      const d = now - this.lastTickAt;
      this.tickSum += d;
      this.tickMax = Math.max(this.tickMax, d);
      this.tickCount++;
      if (this.tickCount >= TICK_RATE * 10) {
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
      let combatChanged = false;
      for (let i = 0; i < n; i++) {
        const input = sim.queue.shift()!;
        applyInput(sim, input, TICK_DT);
        sim.pitch = input.pitch;
        sim.fp = input.fp;
        sim.ads = input.ads;
        sim.lastSeq = input.seq;

        const ev = stepCombat(sim.combat, input);
        if (ev.switched) p.weapon = sim.combat.slots[sim.combat.selected]?.id ?? "";
        if (ev.reloadStart) this.broadcast("reload", { s: id, w: p.weapon, t: sim.combat.reload });
        if (ev.fired) this.handleShot(id, sim, ev.fired);
        if (ev.fired || ev.reloadStart || ev.reloadDone || ev.switched) combatChanged = true;
      }
      if (n > 0) {
        p.x = sim.x;
        p.y = sim.y;
        p.z = sim.z;
        p.vy = sim.vy;
        p.yaw = sim.yaw;
        p.pitch = sim.pitch;
        p.lastSeq = sim.lastSeq;
      }
      if (combatChanged) this.sendCombat(id, sim);
    }

    // guarda as posições deste tick para a compensação de lag
    const snap = new Map<string, Pos>();
    for (const [id, sim] of this.sims) snap.set(id, { x: sim.x, y: sim.y, z: sim.z });
    this.history.push(snap);
    if (this.history.length > HISTORY_TICKS) this.history.shift();
  }
}
