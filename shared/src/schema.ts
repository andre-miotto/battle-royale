import { MapSchema, Schema, defineTypes } from "@colyseus/schema";

/**
 * Atenção: os campos usam `declare` + atribuição no construtor.
 * Com `defineTypes`, inicializadores de campo de classe (`x = 0`) sobrescrevem os
 * acessores do Schema e quebram a serialização (depende de useDefineForClassFields).
 */
export class Player extends Schema {
  declare name: string;
  /** matiz (0..360) usado para colorir o boneco */
  declare hue: number;
  declare x: number;
  declare y: number;
  declare z: number;
  /** velocidade vertical (necessária para o cliente reconciliar durante o pulo) */
  declare vy: number;
  declare yaw: number;
  /** para onde o jogador olha na vertical (os outros clientes animam braços/arma com isso) */
  declare pitch: number;
  /** último seq de input processado pelo servidor (para reconciliação) */
  declare lastSeq: number;
  declare hp: number;
  declare shield: number;
  declare alive: boolean;
  /** id da arma na mão (o inventário completo é privado e vai só para o dono) */
  declare weapon: string;
  declare kills: number;

  constructor() {
    super();
    this.name = "";
    this.hue = 0;
    this.x = 0;
    this.y = 0;
    this.z = 0;
    this.vy = 0;
    this.yaw = 0;
    this.pitch = 0;
    this.lastSeq = 0;
    this.hp = 100;
    this.shield = 100;
    this.alive = true;
    this.weapon = "";
    this.kills = 0;
  }
}
defineTypes(Player, {
  name: "string",
  hue: "number",
  x: "float32",
  y: "float32",
  z: "float32",
  vy: "float32",
  yaw: "float32",
  pitch: "float32",
  lastSeq: "uint32",
  hp: "uint8",
  shield: "uint8",
  alive: "boolean",
  weapon: "string",
  kills: "uint8",
});

export class GameState extends Schema {
  declare players: MapSchema<Player>;

  constructor() {
    super();
    this.players = new MapSchema<Player>();
  }
}
defineTypes(GameState, {
  players: { map: Player },
});
