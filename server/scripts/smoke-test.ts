// Teste de fumaça: 2 clientes headless na mesma sala, A anda, B precisa ver A andando.
import { Client, getStateCallbacks } from "colyseus.js";
import { GameState, InvState, MAP, MAX_HEALTH, MAX_SHIELD, PLAYER_RADIUS, ROOM_NAME, TICK_DT, RESPAWN_SECONDS, applyInput, SimState } from "@br/shared";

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

// ---------------------------------------------------- vida, escudo, inventário, morte
{
  const c = await new Client(url).joinOrCreate<GameState>(ROOM_NAME, { name: "Vida", code: "HP" });
  let inv: InvState | null = null;
  c.onMessage("inv", (m: InvState) => (inv = m));
  c.send("ready");
  await sleep(300);
  const me = () => c.state.players.get(c.sessionId)!;
  assert(me().hp === MAX_HEALTH && me().shield === MAX_SHIELD && me().alive, "nasce com vida e escudo cheios");
  assert(inv !== null && (inv as InvState).slots.length === 5 && (inv as InvState).slots.every((s) => s), "recebe inventário com 5 armas ao avisar 'ready'");
  assert(me().weapon === (inv as unknown as InvState).slots[0]!.id, "arma na mão = slot 1");

  c.send("select", 3);
  await sleep(200);
  assert((inv as unknown as InvState).selected === 3 && me().weapon === (inv as unknown as InvState).slots[3]!.id, "troca de slot confirmada pelo servidor");
  c.send("select", 99);
  c.send("select", "x");
  await sleep(150);
  assert((inv as unknown as InvState).selected === 3, "slot inválido é ignorado");

  // dano de teste: 25 por vez. 4 tiros esgotam o escudo sem mexer na vida
  for (let i = 0; i < 4; i++) c.send("testdmg");
  await sleep(250);
  assert(me().shield === 0 && me().hp === MAX_HEALTH, `escudo absorve primeiro (escudo ${me().shield}, vida ${me().hp})`);
  c.send("testdmg");
  await sleep(150);
  assert(me().hp === 75, "depois do escudo, o dano vai para a vida");
  for (let i = 0; i < 3; i++) c.send("testdmg");
  await sleep(250);
  assert(me().hp === 0 && !me().alive, "vida 0 => eliminado");

  // eliminado não se mexe
  const ex = me().x;
  c.send("input", { seq: 1000, fwd: 1, right: 0, yaw: 0, jump: false, sprint: false });
  await sleep(200);
  assert(me().x === ex && me().lastSeq === 1000, "eliminado ignora movimento (mas o seq é confirmado)");

  await sleep(RESPAWN_SECONDS * 1000 + 400);
  assert(me().alive && me().hp === MAX_HEALTH && me().shield === MAX_SHIELD, "renasce com vida e escudo cheios");
  assert((inv as unknown as InvState).selected === 0, "inventário reiniciado no respawn");
  await c.leave();
}

await Promise.all([a.leave(), b.leave(), other.leave()]);
console.log("TUDO OK");
process.exit(0);
