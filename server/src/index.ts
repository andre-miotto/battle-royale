import { createServer } from "node:http";
import { Server } from "colyseus";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { ROOM_NAME } from "@br/shared";
import { BattleRoom } from "./BattleRoom";

const port = Number(process.env.PORT ?? 2567);

const httpServer = createServer((req, res) => {
  // Endpoint simples para health check do host (Fly/Railway/etc).
  if (req.url === "/health") {
    // CORS aberto: o cliente (outro domínio) consulta /health para saber se o servidor já acordou.
    res.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*", "cache-control": "no-store" });
    res.end("ok");
  }
});

const gameServer = new Server({
  transport: new WebSocketTransport({ server: httpServer }),
});

// filterBy(["code"]): quem usa o mesmo código cai na mesma sala.
gameServer.define(ROOM_NAME, BattleRoom).filterBy(["code"]);

gameServer.listen(port, "0.0.0.0").then(() => {
  console.log(`Servidor do jogo ouvindo na porta ${port}`);
});
