// Teste de fumaça: 2 clientes headless na mesma sala, A anda, B precisa ver A andando.
import { Client, getStateCallbacks } from "colyseus.js";
import { GameState, ROOM_NAME, TICK_DT, applyInput, SimState } from "@br/shared";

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

await Promise.all([a.leave(), b.leave(), other.leave()]);
console.log("TUDO OK");
process.exit(0);
