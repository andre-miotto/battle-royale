import type { WeaponKind } from "@br/shared";

/** Silhuetas simples e originais das armas (viewBox 0 0 120 48), usadas no inventário. */
const PATHS: Record<WeaponKind, string> = {
  pistol: "M22 11h64l5 5v8H59v5h-8l-2-5h-3l-6 19H26l6-19H22z",
  smg: "M6 19h20v-4h58v8H72l-2 5H58v15H47V28h-8l-5 12h-9l4-12h-5v-4H6zM84 16h22v4H84z",
  shotgun: "M3 28l22-9h89v6H30l-5 3v6l-7 7H8z M54 27h34v5H54z",
  rifle: "M3 23l15-5h16v-5h34v5h24v-3h26v5H92v3H84l-9 4H69l-3 14H54l3-14H34l-7 5H9z",
  sniper: "M2 27l20-6h14l3-3h36v3h43v4H84l-10 6H60l-3 10H47l3-10H35l-8 5H9z M38 8h34v6H38z M44 14h5v4h-5z M62 14h5v4h-5z",
};

export function weaponIcon(kind: WeaponKind): string {
  return `<svg viewBox="0 0 120 48" aria-hidden="true"><path d="${PATHS[kind]}"/></svg>`;
}
