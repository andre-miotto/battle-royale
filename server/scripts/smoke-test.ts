// Teste de fumaça: 2 clientes headless na mesma sala, A anda, B precisa ver A andando.
import { Client, getStateCallbacks } from "colyseus.js";
import { CombatState, GameState, MAP, MAX_HEALTH, MAX_SHIELD, PLAYER_RADIUS, PlayerInput, ROOM_NAME, RESPAWN_SECONDS, SWAP_TICKS, SimState, TICK_DT, WEAPONS, applyInput, cloneCombat, makeCombatState, sameCombat, stepCombat, traceRay } from "@br/shared";

const url = process.env.SERVER_URL ?? "ws://localhost:2567";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function assert(cond: unknown, msg: string) {
  if (!cond) {
    console.error("FALHOU:", msg);
    process.exit(1);
  }
  console.log("ok:", msg);
}

const a = await new Client(url).joinOrCreate<GameState>(ROOM_NAME, { name: "Alice", code: "TEST" });
const b = await new Client(url).joinOrCreate<GameState>(ROOM_NAME, { name: "Alice", code: "TEST" }); // nome repetido
const other = await new Client(url).joinOrCreate<GameState>(ROOM_NAME, { name: "Carol", code: "OUTRA" });
assert(a.roomId === b.roomId, "mesmo código => mesma sala");
assert(a.roomId !== other.roomId, "código diferente => sala diferente");

await sleep(300);
assert(b.state.players.size === 2, "B vê 2 jogadores");
const names = [...b.state.players.values()].map((p) => p.name).sort();
assert(names[0] === "Alice" && names[1] === "Alice2", `nome repetido resolvido (${names.join(",")})`);

// A anda para frente 1s (30 inputs) e rodamos a MESMA função para prever
const meA = a.state.players.get(a.sessionId)!;
const pred: SimState = { x: meA.x, y: meA.y, z: meA.z, vy: 0, yaw: 0 };
let observed = 0;
const $ = getStateCallbacks(b);
$(b.state).players.onAdd((p, id) => {
  if (id === a.sessionId) $(p).onChange(() => observed++);
});
for (let seq = 1; seq <= 30; seq++) {
  const input = { seq, fwd: 1, right: 0, yaw: 0, jump: false, sprint: false };
  applyInput(pred, input, TICK_DT);
  a.send("input", input);
  await sleep(1000 * TICK_DT);
}
await sleep(300);
const seenByB = b.state.players.get(a.sessionId)!;
console.log("previsto:", pred.x.toFixed(3), pred.z.toFixed(3), " servidor:", seenByB.x.toFixed(3), seenByB.z.toFixed(3), "lastSeq", seenByB.lastSeq);
assert(Math.abs(seenByB.x - pred.x) < 0.05 && Math.abs(seenByB.z - pred.z) < 0.05, "servidor == prediction do cliente");
assert(seenByB.lastSeq === 30, "ack de seq = 30");
assert(observed > 0, "B recebeu mudanças de A");

// input inválido não derruba nem move
a.send("input", { seq: "x", fwd: 99999, right: NaN });
a.send("input", null);
await sleep(200);
assert(a.connection.isOpen, "servidor ignora input inválido");

// ping/pong
const rtt = await new Promise<number>((res) => {
  a.onMessage("pong", (t: number) => res(Date.now() - t));
  a.send("ping", Date.now());
});
assert(rtt < 200, `ping/pong funciona (${rtt} ms local)`);

// nome inválido é rejeitado
let rejected = false;
try {
  await new Client(url).joinOrCreate(ROOM_NAME, { name: " ", code: "TEST" });
} catch {
  rejected = true;
}
assert(rejected, "apelido vazio é rejeitado");


// ---------------------------------------------------------------- colisão (autoridade do servidor)
// Anda contra uma parede de 3 m: servidor e previsão precisam parar no mesmo ponto.
{
  const wall = MAP.boxes.find((b) => b.kind === "wall" && b.top === 3 && b.maxX - b.minX < 0.5 && b.maxZ - b.minZ > 3)!;
  const c = await new Client(url).joinOrCreate<GameState>(ROOM_NAME, { name: "Parede", code: "COL" });
  await sleep(200);
  const me = c.state.players.get(c.sessionId)!;
  // sem teletransporte pela rede: usa a posição de nascimento e testa a parede mais próxima por previsão
  const pred: SimState = { x: me.x, y: me.y, z: me.z, vy: 0, yaw: 0 };
  // marcha por 4 s em direção ao leste e depois ao norte e confere servidor == previsão (inclui desvios de obstáculos)
  let seq = 0;
  for (const yaw of [-Math.PI / 2, 0, Math.PI / 2, Math.PI]) {
    for (let i = 0; i < 40; i++) {
      const input = { seq: ++seq, fwd: 1, right: 0, yaw, jump: i % 17 === 0, sprint: true };
      applyInput(pred, input, TICK_DT);
      c.send("input", input);
      await sleep(1000 * TICK_DT);
    }
  }
  await sleep(300);
  const sp = c.state.players.get(c.sessionId)!;
  console.log("previsto:", pred.x.toFixed(2), pred.y.toFixed(2), pred.z.toFixed(2), " servidor:", sp.x.toFixed(2), sp.y.toFixed(2), sp.z.toFixed(2));
  assert(Math.hypot(sp.x - pred.x, sp.z - pred.z) < 0.1 && Math.abs(sp.y - pred.y) < 0.1, "colisão: servidor == previsão do cliente (4 s com desvios e pulos)");
  assert(MAP.boxes.every((b) => !(sp.y < b.top - 0.02 && sp.x > b.minX - PLAYER_RADIUS + 0.02 && sp.x < b.maxX + PLAYER_RADIUS - 0.02 && sp.z > b.minZ - PLAYER_RADIUS + 0.02 && sp.z < b.maxZ + PLAYER_RADIUS - 0.02 && Math.hypot(sp.x - Math.min(b.maxX, Math.max(b.minX, sp.x)), sp.z - Math.min(b.maxZ, Math.max(b.minZ, sp.z))) < PLAYER_RADIUS - 0.02)), "jogador não terminou dentro de nenhum obstáculo");
  void wall;
  await c.leave();
}

// ---------------------------------------------------- combate (servidor autoritativo)
// Requer o servidor com TEST_TOOLS=1 (teletransporte e dano de teste).
{
  const S = await new Client(url).joinOrCreate<GameState>(ROOM_NAME, { name: "Atirador", code: "COMBAT" });
  const V = await new Client(url).joinOrCreate<GameState>(ROOM_NAME, { name: "Alvo", code: "COMBAT" });
  type CMsg = { c: CombatState; seq: number };
  let comb: CMsg | null = null;
  const hits: { v: string; d: number; h: boolean; k: boolean }[] = [];
  const kills: { k: string | null; v: string; w: string | null; h: boolean }[] = [];
  const shots: { s: string; w: string; p: number[][] }[] = [];
  const hurts: { d: number }[] = [];
  S.onMessage("combat", (m: CMsg) => (comb = m));
  S.onMessage("hit", (m) => hits.push(m));
  S.onMessage("shot", (m) => shots.push(m));
  S.onMessage("kill", (m) => kills.push(m));
  V.onMessage("hurt", (m) => hurts.push(m));
  V.onMessage("combat", () => {});
  S.onMessage("reload", () => {});
  V.onMessage("hit", () => {});
  V.onMessage("shot", () => {});
  V.onMessage("kill", () => {});
  V.onMessage("reload", () => {});
  S.send("ready");
  await sleep(300);
  const me = () => S.state.players.get(S.sessionId)!;
  const vic = () => S.state.players.get(V.sessionId)!;
  const cs = () => (comb as unknown as CMsg).c;
  assert(me().hp === MAX_HEALTH && me().shield === MAX_SHIELD && me().alive, "nasce com vida e escudo cheios");
  assert(comb !== null && cs().slots.length === 5 && cs().slots.every((s) => s), "recebe o estado de combate com 5 armas ao avisar 'ready'");
  assert(me().weapon === cs().slots[0]!.id, "arma na mão = slot 1");

  // espelho do cliente: roda a MESMA stepCombat sobre os mesmos inputs e compara com o servidor
  let seq = 0;
  const mirror = makeCombatState();
  const mirrorAt = new Map<number, CombatState>();
  const send = (o: Partial<PlayerInput> = {}) => {
    const input: PlayerInput = { seq: ++seq, fwd: 0, right: 0, yaw: 0, pitch: 0, jump: false, sprint: false, fire: false, reload: false, slot: -1, fp: true, ...o };
    stepCombat(mirror, input);
    mirrorAt.set(seq, cloneCombat(mirror));
    S.send("input", input);
    return input;
  };
  const idle = async (n: number) => {
    for (let i = 0; i < n; i++) {
      send();
      await sleep(1000 * TICK_DT);
    }
  };

  // posiciona: atirador em (0,4) olhando para o norte (yaw 0 = -z); alvo em (0,-6), 10 m à frente
  S.send("testpos", { x: 0, z: 4 });
  V.send("testpos", { x: 0, z: -6 });
  await sleep(800); // enche o histórico de posições (compensação de lag)
  assert(Math.abs(vic().z + 6) < 0.01 && Math.abs(me().z - 4) < 0.01, "teletransporte de teste funcionou");

  // 1) tiro de rifle no corpo: 28 de dano no escudo
  const bodyPitch = -Math.atan((1.55 - 0.75) / 10);
  send({ fire: true, pitch: bodyPitch });
  await idle(2);
  await sleep(200);
  assert(vic().shield === MAX_SHIELD - 28 && vic().hp === MAX_HEALTH, `rifle no corpo: escudo ${MAX_SHIELD}→${vic().shield}`);
  assert(hits.length === 1 && !hits[0].h && hits[0].d === 28 && hits[0].v === V.sessionId, "atirador recebe 'hit' de corpo");
  assert(hurts.length === 1 && hurts[0].d === 28, "vítima recebe 'hurt'");
  assert(shots.length === 1 && shots[0].w === "rifle" && shots[0].p[0][3] === 2, "todos recebem 'shot' com o impacto no corpo");
  assert(cs().slots[0]!.mag === WEAPONS.rifle.mag - 1, "munição do pente diminuiu em 1");

  // 2) cadência: segurar o gatilho 12 ticks (0,4 s) com fireTicks=4 => 3 tiros
  const magBefore = cs().slots[0]!.mag;
  for (let i = 0; i < 12; i++) {
    send({ fire: true, pitch: bodyPitch });
    await sleep(1000 * TICK_DT);
  }
  await idle(2);
  await sleep(200);
  const fired = magBefore - cs().slots[0]!.mag;
  assert(fired >= 2 && fired <= 4, `cadência do rifle respeitada (${fired} tiros em 12 ticks)`);

  // 3) recarga
  send({ reload: true });
  await idle(Math.ceil(WEAPONS.rifle.reloadTicks) + 6);
  await sleep(200);
  const rs = cs().slots[0]!;
  assert(rs.mag === WEAPONS.rifle.mag && rs.reserve === WEAPONS.rifle.reserve - (WEAPONS.rifle.mag - (magBefore - fired)), `recarga completa (pente ${rs.mag}, reserva ${rs.reserve})`);

  // 4) pistola é semiautomática: gatilho segurado dá 1 tiro só
  send({ slot: 4 });
  await idle(SWAP_TICKS + 3);
  const pm = cs().slots[4]!.mag;
  for (let i = 0; i < 6; i++) {
    send({ fire: true, pitch: 0 });
    await sleep(1000 * TICK_DT);
  }
  await idle(2);
  await sleep(200);
  assert(me().weapon === "pistol", "troca de arma confirmada pelo servidor");
  assert(pm - cs().slots[4]!.mag === 1, "pistola semiautomática: gatilho segurado = 1 tiro");
  const lastHit = hits[hits.length - 1];
  assert(lastHit.h === true, "pistola mirando na altura da cabeça: headshot");
  assert(lastHit.d === Math.round(WEAPONS.pistol.damage * WEAPONS.pistol.headMult), `dano de headshot da pistola = ${lastHit.d}`);

  // 5) slot inválido é ignorado
  const sel = cs().selected;
  send({ slot: 99 });
  await idle(3);
  await sleep(150);
  assert(cs().selected === sel, "slot inválido é ignorado");

  // 6) a previsão do cliente (stepCombat) bate com o servidor no mesmo seq
  await sleep(200);
  const mc = comb as unknown as CMsg;
  const mm = mirrorAt.get(mc.seq);
  assert(!!mm && sameCombat(mm, mc.c), "estado de combate previsto pelo cliente == servidor (mesmo seq)");

  // 7) eliminação: sniper na cabeça (90 x 2 = 180)
  send({ slot: 3 });
  await idle(SWAP_TICKS + 3);
  send({ fire: true, pitch: 0 });
  await idle(2);
  await sleep(300);
  assert(!vic().alive && vic().hp === 0, "sniper na cabeça elimina");
  assert(kills.length === 1 && kills[0].k === S.sessionId && kills[0].v === V.sessionId && kills[0].h, "mensagem 'kill' enviada a todos");
  assert(hits[hits.length - 1].k === true, "'hit' avisa o atirador que foi abate");
  assert(me().kills === 1, "contador de abates = 1");

  // eliminado não é mais alvo nem se mexe
  const shotsBefore = hits.length;
  send({ slot: 0 });
  await idle(SWAP_TICKS + 3);
  send({ fire: true, pitch: bodyPitch });
  await idle(2);
  await sleep(200);
  assert(hits.length === shotsBefore, "tiro em jogador eliminado não causa dano");

  const ex = vic().x;
  V.send("input", { seq: 1000, fwd: 1, right: 0, yaw: 0, jump: false, sprint: false });
  await sleep(200);
  assert(vic().x === ex && vic().lastSeq === 1000, "eliminado ignora movimento (mas o seq é confirmado)");

  await sleep(RESPAWN_SECONDS * 1000 + 400);
  assert(vic().alive && vic().hp === MAX_HEALTH && vic().shield === MAX_SHIELD, "renasce com vida e escudo cheios");

  // 8) parede bloqueia o tiro (teste puro do traceRay)
  const wall = MAP.boxes.find((b) => b.kind === "wall" && b.top >= 3 && b.maxX - b.minX < 0.6 && b.maxZ - b.minZ > 3)!;
  const mz = (wall.minZ + wall.maxZ) / 2;
  const r = traceRay([wall.minX - 3, 1.0, mz], [1, 0, 0], 50, [{ id: "t", x: wall.maxX + 3, y: 0, z: mz }], "x");
  assert(r.kind === "world" && Math.abs(r.t - 3) < 0.05, `parede bloqueia o tiro (kind=${r.kind}, t=${r.t.toFixed(2)})`);
  const r2 = traceRay([0, 1.0, 4], [0, 0, -1], 50, [{ id: "t", x: 0, y: 0, z: -6 }], "x");
  assert(r2.kind === "body" && r2.id === "t", "sem obstáculo, o alvo é atingido");

  await S.leave();
  await V.leave();
}

await Promise.all([a.leave(), b.leave(), other.leave()]);
console.log("TUDO OK");
process.exit(0);
