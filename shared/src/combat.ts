/**
 * Dados de combate compartilhados. O servidor é a autoridade sobre tudo isso.
 * `stepCombat` é uma função pura e determinística: o servidor a roda sobre os inputs recebidos e
 * o cliente roda a MESMA função para prever (clarão, recuo e munição aparecem na hora).
 */
import { INVENTORY_SLOTS } from "./constants";

export type Rarity = "common" | "uncommon" | "rare" | "epic" | "legendary";
export type WeaponKind = "pistol" | "shotgun" | "smg" | "rifle" | "sniper";

export interface WeaponDef {
  id: string;
  name: string;
  kind: WeaponKind;
  rarity: Rarity;
  /** dano por projétil */
  damage: number;
  /** projéteis por disparo (escopeta > 1) */
  pellets: number;
  /** meio-ângulo do cone de dispersão (rad) */
  spread: number;
  /** multiplicador da dispersão ao mirar (ADS) */
  adsMult: number;
  /** multiplicador de dano na cabeça */
  headMult: number;
  /** ticks entre disparos (30 ticks = 1 s) */
  fireTicks: number;
  /** true = segurar o botão continua atirando */
  auto: boolean;
  /** tamanho do pente */
  mag: number;
  /** munição de reserva inicial */
  reserve: number;
  reloadTicks: number;
  /** alcance máximo em metros */
  range: number;
  /** intensidade do recuo visual (0..1) */
  kick: number;
}

export const WEAPONS: Record<string, WeaponDef> = {
  pistol: {
    id: "pistol", name: "Pistola", kind: "pistol", rarity: "common",
    damage: 22, pellets: 1, spread: 0.012, adsMult: 0.5, headMult: 2, fireTicks: 7, auto: false,
    mag: 12, reserve: 60, reloadTicks: 54, range: 90, kick: 0.45,
  },
  smg: {
    id: "smg", name: "Submetralhadora", kind: "smg", rarity: "uncommon",
    damage: 13, pellets: 1, spread: 0.034, adsMult: 0.5, headMult: 1.5, fireTicks: 3, auto: true,
    mag: 30, reserve: 120, reloadTicks: 62, range: 70, kick: 0.3,
  },
  rifle: {
    id: "rifle", name: "Rifle de Assalto", kind: "rifle", rarity: "epic",
    damage: 28, pellets: 1, spread: 0.016, adsMult: 0.45, headMult: 1.75, fireTicks: 4, auto: true,
    mag: 30, reserve: 120, reloadTicks: 75, range: 150, kick: 0.5,
  },
  shotgun: {
    id: "shotgun", name: "Escopeta", kind: "shotgun", rarity: "rare",
    damage: 12, pellets: 10, spread: 0.07, adsMult: 0.8, headMult: 1.5, fireTicks: 28, auto: false,
    mag: 6, reserve: 24, reloadTicks: 80, range: 35, kick: 1,
  },
  sniper: {
    id: "sniper", name: "Sniper", kind: "sniper", rarity: "legendary",
    damage: 90, pellets: 1, spread: 0.02, adsMult: 0.1, headMult: 2, fireTicks: 42, auto: false,
    mag: 4, reserve: 16, reloadTicks: 90, range: 300, kick: 1,
  },
};

/** Ticks para trocar de arma (não dá para atirar durante a troca). */
export const SWAP_TICKS = 10;

export interface InvSlot {
  id: string;
  mag: number;
  reserve: number;
}

export interface InvState {
  slots: (InvSlot | null)[];
  selected: number;
}

export interface CombatState extends InvState {
  /** ticks até poder atirar de novo */
  cooldown: number;
  /** ticks restantes de recarga (0 = não está recarregando) */
  reload: number;
  /** gatilho estava apertado no tick anterior (para armas semiautomáticas) */
  trigger: boolean;
}

/**
 * Inventário inicial PROVISÓRIO: todas as armas de cara, para testar.
 * Quando existirem baús/loot, o jogador começa com a lista vazia.
 */
export const STARTING_LOADOUT = ["rifle", "shotgun", "smg", "sniper", "pistol"];

export function makeCombatState(): CombatState {
  const slots: (InvSlot | null)[] = [];
  for (let i = 0; i < INVENTORY_SLOTS; i++) {
    const def = WEAPONS[STARTING_LOADOUT[i]];
    slots.push(def ? { id: def.id, mag: def.mag, reserve: def.reserve } : null);
  }
  return { slots, selected: 0, cooldown: 0, reload: 0, trigger: false };
}

export function cloneCombat(c: CombatState): CombatState {
  return { ...c, slots: c.slots.map((s) => (s ? { ...s } : null)) };
}

export function sameCombat(a: CombatState, b: CombatState): boolean {
  if (a.selected !== b.selected || a.cooldown !== b.cooldown || a.reload !== b.reload || a.trigger !== b.trigger) return false;
  for (let i = 0; i < a.slots.length; i++) {
    const x = a.slots[i];
    const y = b.slots[i];
    if (!x !== !y) return false;
    if (x && y && (x.id !== y.id || x.mag !== y.mag || x.reserve !== y.reserve)) return false;
  }
  return true;
}

export interface CombatInput {
  fire: boolean;
  reload: boolean;
  /** slot desejado (0..4) ou -1 para manter */
  slot: number;
}

export interface CombatEvents {
  fired: WeaponDef | null;
  reloadStart: boolean;
  reloadDone: boolean;
  switched: boolean;
}

/** Avança o estado de combate em UM tick. */
export function stepCombat(c: CombatState, inp: CombatInput): CombatEvents {
  const ev: CombatEvents = { fired: null, reloadStart: false, reloadDone: false, switched: false };

  if (inp.slot >= 0 && inp.slot < c.slots.length && inp.slot !== c.selected && c.slots[inp.slot]) {
    c.selected = inp.slot;
    c.reload = 0; // trocar cancela a recarga
    c.cooldown = Math.max(c.cooldown, SWAP_TICKS);
    ev.switched = true;
  }
  if (c.cooldown > 0) c.cooldown--;

  const slot = c.slots[c.selected];
  const def = slot ? WEAPONS[slot.id] : undefined;
  if (!slot || !def) {
    c.trigger = inp.fire;
    return ev;
  }

  // recarga em andamento
  if (c.reload > 0) {
    c.reload--;
    if (c.reload === 0) {
      const take = Math.min(def.mag - slot.mag, slot.reserve);
      slot.mag += take;
      slot.reserve -= take;
      ev.reloadDone = true;
    }
    c.trigger = inp.fire;
    return ev;
  }

  const canReload = slot.mag < def.mag && slot.reserve > 0;
  if (inp.reload && canReload && c.cooldown === 0) {
    c.reload = def.reloadTicks;
    ev.reloadStart = true;
    c.trigger = inp.fire;
    return ev;
  }

  if (c.cooldown === 0 && inp.fire && (def.auto || !c.trigger)) {
    if (slot.mag > 0) {
      slot.mag--;
      c.cooldown = def.fireTicks;
      ev.fired = def;
    } else if (canReload) {
      c.reload = def.reloadTicks; // pente vazio: recarrega sozinho
      ev.reloadStart = true;
    }
  }
  c.trigger = inp.fire;
  return ev;
}

/** O escudo absorve o dano primeiro; o que sobrar atinge a vida. */
export function applyDamage(hp: number, shield: number, amount: number): { hp: number; shield: number } {
  let dmg = Math.max(0, Math.floor(amount));
  const absorbed = Math.min(shield, dmg);
  shield -= absorbed;
  dmg -= absorbed;
  return { hp: Math.max(0, hp - dmg), shield };
}
