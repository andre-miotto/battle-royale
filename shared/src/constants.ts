export const ROOM_NAME = "battle";

/** Taxa de simulação do servidor e dos inputs do cliente (Hz). */
export const TICK_RATE = 30;
export const TICK_DT = 1 / TICK_RATE;

export const MAX_PLAYERS = 20;

/** Mapa quadrado: vai de -MAP_HALF a +MAP_HALF em X e Z. Norte = -Z. */
export const MAP_HALF = 80;

export const WALK_SPEED = 5;
export const SPRINT_SPEED = 8.5;
export const JUMP_SPEED = 7;
export const GRAVITY = 20;

/** Corpo do jogador: cilindro de raio PLAYER_RADIUS, pés em (x, y, z). */
export const PLAYER_RADIUS = 0.4;
export const PLAYER_HEIGHT = 1.8;

export const MAX_HEALTH = 100;
export const MAX_SHIELD = 100;
export const RESPAWN_SECONDS = 3;
export const INVENTORY_SLOTS = 5;

/** Atraso com que cada cliente desenha os OUTROS jogadores (interpolação). Entra na compensação de lag do tiro. */
export const INTERP_DELAY_MS = 100;
/** Altura dos olhos acima dos pés. */
export const EYE_HEIGHT = 1.5;

export const NAME_MIN = 2;
export const NAME_MAX = 16;
