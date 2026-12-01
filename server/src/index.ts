import { createServer } from "node:http";
import { Server } from "colyseus";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { ROOM_NAME } from "@br/shared";
import { BattleRoom } from "./BattleRoom";

const port = Number(process.env.PORT ?? 2567);

const httpServer = createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0];
  if (path === "/health" || path === "/") {
    // Health check do host (Render/Fly/etc.) e do cliente ("o servidor já acordou?").
    // CORS aberto: o cliente roda em outro domínio e precisa ler a resposta.
    res.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*", "cache-control": "no-store" });
    res.end("ok");
  } else if (!path.startsWith("/matchmake")) {
    // Toda rota desconhecida PRECISA responder, senão a conexão fica pendurada
    // (scanners de porta do host tratam isso como "porta HTTP não aberta").
    // /matchmake/* é respondido pelo Colyseus.
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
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
