/** Dados de combate e inventário compartilhados. O servidor é a autoridade sobre tudo isso. */
import { INVENTORY_SLOTS } from "./constants";

export type Rarity = "common" | "uncommon" | "rare" | "epic" | "legendary";
export type WeaponKind = "pistol" | "shotgun" | "smg" | "rifle" | "sniper";

export interface WeaponDef {
  id: string;
  name: string;
  kind: WeaponKind;
  rarity: Rarity;
  /** dano por acerto (o tiro em si entra na próxima etapa) */
  damage: number;
  /** tamanho do pente */
  mag: number;
  /** munição de reserva inicial */
  reserve: number;
}

export const WEAPONS: Record<string, WeaponDef> = {
  pistol: { id: "pistol", name: "Pistola", kind: "pistol", rarity: "common", damage: 24, mag: 16, reserve: 80 },
  shotgun: { id: "shotgun", name: "Escopeta", kind: "shotgun", rarity: "rare", damage: 90, mag: 8, reserve: 32 },
  smg: { id: "smg", name: "Submetralhadora", kind: "smg", rarity: "uncommon", damage: 17, mag: 35, reserve: 140 },
  rifle: { id: "rifle", name: "Rifle de Assalto", kind: "rifle", rarity: "epic", damage: 30, mag: 30, reserve: 120 },
  sniper: { id: "sniper", name: "Sniper", kind: "sniper", rarity: "legendary", damage: 105, mag: 5, reserve: 20 },
};

export interface InvSlot {
  id: string;
  mag: number;
  reserve: number;
}

export interface InvState {
  slots: (InvSlot | null)[];
  selected: number;
}

/**
 * Inventário inicial PROVISÓRIO: todas as armas de cara, para testar o HUD.
 * Quando existirem baús/loot, o jogador começa com a lista vazia.
 */
export const STARTING_LOADOUT = ["rifle", "shotgun", "smg", "sniper", "pistol"];

export function makeStartingInventory(): InvState {
  const slots: (InvSlot | null)[] = [];
  for (let i = 0; i < INVENTORY_SLOTS; i++) {
    const def = WEAPONS[STARTING_LOADOUT[i]];
    slots.push(def ? { id: def.id, mag: def.mag, reserve: def.reserve } : null);
  }
  return { slots, selected: 0 };
}

/** O escudo absorve o dano primeiro; o que sobrar atinge a vida. */
export function applyDamage(hp: number, shield: number, amount: number): { hp: number; shield: number } {
  let dmg = Math.max(0, Math.floor(amount));
  const absorbed = Math.min(shield, dmg);
  shield -= absorbed;
  dmg -= absorbed;
  return { hp: Math.max(0, hp - dmg), shield };
}
