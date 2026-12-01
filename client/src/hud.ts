import "@fontsource/barlow-condensed/700.css";
import "@fontsource/barlow-condensed/800.css";
import "@fontsource/barlow-condensed/700-italic.css";
import "@fontsource/barlow-condensed/800-italic.css";
import "./hud.css";
import { INVENTORY_SLOTS, InvState, MAP, MAP_HALF, MAX_HEALTH, MAX_SHIELD, RESPAWN_SECONDS, Rarity, WEAPONS } from "@br/shared";
import { weaponIcon } from "./icons";
import type { KillEvent, RosterEntry } from "./game";

const RARITY_LABEL: Record<Rarity, string> = {
  common: "Comum",
  uncommon: "Incomum",
  rare: "Raro",
  epic: "Épico",
  legendary: "Lendário",
};

// Texto fixo (nenhum dado de jogador entra aqui; nomes vão por textContent).
const TEMPLATE = `
<div class="corner tl">
  <div class="chip"><b id="h-room">SALA</b></div>
  <div class="chip"><span>PING</span><b id="h-ping">—</b></div>
  <div class="chip hidden" id="h-mute"><b>MUDO</b></div>
</div>
<div class="hints" id="h-hints">WASD mover · SHIFT correr · ESPAÇO pular · CLIQUE atirar · R recarregar · 1–5 ou RODA trocar arma · V câmera · M som · TAB jogadores</div>

<div class="compass"><canvas id="h-compass"></canvas></div>

<div class="corner tr">
  <div class="mm"><canvas id="h-map"></canvas><span class="mm-n">N</span></div>
  <div class="pills">
    <div class="pill" title="Jogadores vivos">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 12a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zm0 2c-4.4 0-8 2.2-8 5v2h16v-2c0-2.8-3.6-5-8-5z"/></svg>
      <b id="h-alive">1</b>
    </div>
    <div class="pill" title="Seus abates">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 0 0-10 10c0 3 1.4 5.2 3.5 6.6V22h3v-2h1v2h3v-2h1v2h3v-3.4C20.6 17.2 22 15 22 12A10 10 0 0 0 12 2zM8.5 14a2 2 0 1 1 0-4 2 2 0 0 1 0 4zm7 0a2 2 0 1 1 0-4 2 2 0 0 1 0 4z"/></svg>
      <b id="h-kills">0</b>
    </div>
  </div>
  <ul class="feed" id="h-feed"></ul>
</div>

<div class="scope" id="h-scope"><div class="lens"></div><i class="h1"></i><i class="h2"></i><i class="v1"></i><i class="v2"></i><b></b></div>
<div class="cross hidden" id="h-cross"><i></i><i></i><i></i><i></i><div class="hm" id="h-hm"><s></s><s></s><s></s><s></s></div></div>
<div class="rld hidden" id="h-rld"><div id="h-rld-f"></div><span>RECARREGANDO</span></div>
<div class="dmg" id="h-dmg"></div>

<div class="vitals" id="h-vitals">
  <div class="row">
    <div class="bar shield"><div class="track"><div class="trail" id="h-sh-trail"></div><div class="fill" id="h-sh-fill"></div><div class="ticks"></div></div></div>
    <b class="num" id="h-sh-num">100</b>
  </div>
  <div class="row">
    <div class="bar health"><div class="track"><div class="trail" id="h-hp-trail"></div><div class="fill" id="h-hp-fill"></div><div class="ticks"></div></div></div>
    <b class="num" id="h-hp-num">100</b>
  </div>
</div>

<div class="hotbar" id="h-hotbar"></div>

<div class="ammo" id="h-ammo">
  <div class="wrar" id="h-wrar"></div>
  <div class="wname" id="h-wname"></div>
  <div class="nums"><b id="h-mag">0</b><small id="h-res">0</small></div>
</div>

<div class="hit" id="h-hit"></div>
<div class="lowhp" id="h-low"></div>

<div class="dead hidden" id="h-dead">
  <div class="dead-box"><div class="dead-t">ELIMINADO</div><div class="dead-s" id="h-dead-s"></div></div>
</div>

<div class="board hidden" id="h-board">
  <div class="board-t">JOGADORES</div>
  <ul id="h-list"></ul>
</div>

<div class="click" id="h-click">CLIQUE PARA JOGAR</div>
`;

export class Hud {
  private root: HTMLElement;
  private $ = <T extends HTMLElement>(id: string) => this.root.querySelector<T>(`#${id}`)!;

  private compass: HTMLCanvasElement;
  private cctx: CanvasRenderingContext2D;
  private map: HTMLCanvasElement;
  private mctx: CanvasRenderingContext2D;
  private mapBase: HTMLCanvasElement;
  private dpr = Math.min(window.devicePixelRatio || 1, 2);

  private slots: { root: HTMLElement; ico: HTMLElement; mag: HTMLElement }[] = [];
  private hp = MAX_HEALTH;
  private shield = MAX_SHIELD;
  private alive = true;
  private locked = false;
  private deadTimer = 0;
  private hintTimer = 0;
  private roster: RosterEntry[] = [];

  constructor() {
    this.root = document.getElementById("ui")!;
    this.root.innerHTML = TEMPLATE;

    // hotbar
    const bar = this.$("h-hotbar");
    for (let i = 0; i < INVENTORY_SLOTS; i++) {
      const el = document.createElement("div");
      el.className = "slot empty";
      el.dataset.r = "common";
      el.innerHTML = `<div class="face"></div><span class="key">${i + 1}</span><div class="ico"></div><span class="mag"></span>`;
      bar.append(el);
      this.slots.push({ root: el, ico: el.querySelector(".ico")!, mag: el.querySelector(".mag")! });
    }

    // canvases (nítidos em telas de alta densidade)
    this.compass = this.$<HTMLCanvasElement>("h-compass");
    this.map = this.$<HTMLCanvasElement>("h-map");
    this.fit(this.compass, 560, 50);
    this.fit(this.map, 200, 200);
    this.cctx = this.compass.getContext("2d")!;
    this.mctx = this.map.getContext("2d")!;
    this.cctx.scale(this.dpr, this.dpr);
    this.mapBase = this.paintMapBase();
    void document.fonts?.load('800 22px "Barlow Condensed"');
  }

  private fit(c: HTMLCanvasElement, w: number, h: number) {
    c.style.width = `${w}px`;
    c.style.height = `${h}px`;
    c.width = Math.round(w * this.dpr);
    c.height = Math.round(h * this.dpr);
  }

  // ------------------------------------------------------------------ ciclo
  show(code: string) {
    this.root.classList.remove("hidden");
    this.$("h-room").textContent = `SALA ${code}`;
    this.setLocked(false);
    // dicas de teclado somem sozinhas depois de um tempo
    this.$("h-hints").classList.remove("faded");
    clearTimeout(this.hintTimer);
    this.hintTimer = window.setTimeout(() => this.$("h-hints").classList.add("faded"), 14000);
  }

  hide() {
    this.root.classList.add("hidden");
    clearInterval(this.deadTimer);
    clearTimeout(this.hintTimer);
  }

  setPing(ms: number) {
    const el = this.$("h-ping");
    el.textContent = `${ms} ms`;
    el.dataset.q = ms < 90 ? "good" : ms < 180 ? "mid" : "bad";
  }

  private lastGap = -1;
  private lastScope = -1;
  /** retículo dinâmico: `gap` em px entre o centro e as hastes; `scoped` 0..1 liga a luneta */
  setReticle(gap: number, scoped: number) {
    const g = Math.round(gap * 2) / 2;
    if (g !== this.lastGap) {
      this.lastGap = g;
      this.$("h-cross").style.setProperty("--g", `${g}px`);
    }
    const s = Math.round(scoped * 20) / 20;
    if (s !== this.lastScope) {
      this.lastScope = s;
      const sc = this.$("h-scope");
      sc.style.opacity = String(s > 0.6 ? Math.min(1, (s - 0.6) / 0.3) : 0);
      document.body.classList.toggle("scoped", s > 0.6);
      this.$("h-cross").style.opacity = s > 0.1 ? "0" : "1";
    }
  }

  setLocked(locked: boolean) {
    this.locked = locked;
    this.$("h-click").classList.toggle("hidden", locked || !this.alive);
    this.$("h-cross").classList.toggle("hidden", !locked || !this.alive);
  }

  // ------------------------------------------------------------ vida/escudo
  setVitals(hp: number, shield: number) {
    const prevShield = this.shield;
    this.hp = hp;
    this.shield = shield;
    this.bar("sh", shield, MAX_SHIELD);
    this.bar("hp", hp, MAX_HEALTH);
    this.$("h-sh-num").textContent = String(shield);
    this.$("h-hp-num").textContent = String(hp);

    const vit = this.$("h-vitals");
    vit.classList.toggle("low", hp > 0 && hp <= 25);
    this.$("h-low").classList.toggle("on", hp > 0 && hp <= 25);
    if (prevShield > 0 && shield === 0) {
      // escudo quebrou: tremida curta
      vit.classList.remove("shake");
      void vit.offsetWidth;
      vit.classList.add("shake");
    }
  }

  private bar(key: "sh" | "hp", value: number, max: number) {
    const fill = this.$(`h-${key}-fill`);
    const trail = this.$(`h-${key}-trail`);
    const pct = Math.max(0, Math.min(100, (value / max) * 100));
    const prev = parseFloat(fill.style.width || "100");
    // perdeu: o rastro branco espera um instante e encolhe; ganhou: acompanha na hora
    trail.style.transitionDelay = pct < prev ? ".35s" : "0s";
    fill.style.width = `${pct}%`;
    trail.style.width = `${pct}%`;
  }

  hit(amount: number) {
    const el = this.$("h-hit");
    el.style.setProperty("--hit", String(Math.min(1, 0.4 + amount / 70)));
    el.classList.remove("on");
    void el.offsetWidth;
    el.classList.add("on");
  }

  setAlive(alive: boolean) {
    this.alive = alive;
    const dead = this.$("h-dead");
    dead.classList.toggle("hidden", alive);
    this.setLocked(this.locked);
    if (!alive) this.$("h-rld").classList.add("hidden");
    clearInterval(this.deadTimer);
    if (!alive) {
      const end = performance.now() + RESPAWN_SECONDS * 1000;
      const tick = () => {
        const s = Math.max(0, Math.ceil((end - performance.now()) / 1000));
        this.$("h-dead-s").textContent = s > 0 ? `Renascendo em ${s}` : "Renascendo…";
      };
      tick();
      this.deadTimer = window.setInterval(tick, 150);
    }
  }

  // ------------------------------------------------------------- inventário
  setInventory(inv: InvState) {
    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      const item = inv.slots[i];
      const def = item ? WEAPONS[item.id] : undefined;
      s.root.classList.toggle("empty", !def);
      s.root.classList.toggle("sel", i === inv.selected && !!def);
      if (def && item) {
        s.root.dataset.r = def.rarity;
        s.ico.innerHTML = weaponIcon(def.kind);
        s.mag.textContent = String(item.mag);
      } else {
        s.ico.innerHTML = "";
        s.mag.textContent = "";
      }
    }
    const cur = inv.slots[inv.selected];
    const def = cur ? WEAPONS[cur.id] : undefined;
    const ammo = this.$("h-ammo");
    ammo.classList.toggle("hidden", !def);
    if (def && cur) {
      ammo.dataset.r = def.rarity;
      this.$("h-wname").textContent = def.name;
      this.$("h-wrar").textContent = RARITY_LABEL[def.rarity];
      this.$("h-mag").textContent = String(cur.mag);
      this.$("h-res").textContent = String(cur.reserve);
    }
  }

  // ---------------------------------------------------------------- combate
  setReload(p: number) {
    const box = this.$("h-rld");
    box.classList.toggle("hidden", p < 0 || !this.alive);
    if (p >= 0) this.$("h-rld-f").style.width = `${Math.round(Math.min(1, p) * 100)}%`;
  }

  /** "X" ao redor da mira: branco no corpo, amarelo na cabeça, vermelho ao abater */
  hitmarker(head: boolean, kill: boolean) {
    const el = this.$("h-hm");
    el.dataset.k = kill ? "kill" : head ? "head" : "body";
    el.classList.remove("on");
    void el.offsetWidth;
    el.classList.add("on");
  }

  setKills(n: number) {
    this.$("h-kills").textContent = String(n);
  }

  setMuted(m: boolean) {
    this.$("h-mute").classList.toggle("hidden", !m);
  }

  killfeed(e: KillEvent) {
    const feed = this.$("h-feed");
    const li = document.createElement("li");
    if (e.byMe) li.className = "mine";
    else if (e.meDied) li.className = "died";
    const k = document.createElement("span");
    k.textContent = e.killer ?? "—";
    const ico = document.createElement("i");
    const def = e.weapon ? WEAPONS[e.weapon] : undefined;
    ico.innerHTML = def ? weaponIcon(def.kind) : "";
    if (e.head) ico.classList.add("head");
    const v = document.createElement("span");
    v.textContent = e.victim;
    li.append(k, ico, v);
    feed.prepend(li);
    while (feed.children.length > 5) feed.lastElementChild!.remove();
    window.setTimeout(() => li.classList.add("out"), 5200);
    window.setTimeout(() => li.remove(), 5800);
  }

  /** Seta vermelha na direção de quem atirou em você. `angle`: 0 = à frente, +π/2 = à direita. */
  damageDir(angle: number) {
    const host = this.$("h-dmg");
    const el = document.createElement("i");
    el.style.transform = `rotate(${angle}rad)`;
    host.append(el);
    window.setTimeout(() => el.remove(), 1500);
    while (host.children.length > 6) host.firstElementChild!.remove();
  }

  // ----------------------------------------------------------------- roster
  setRoster(list: RosterEntry[]) {
    this.roster = list;
    this.$("h-alive").textContent = String(list.filter((p) => p.alive).length);
    const ul = this.$("h-list");
    const sorted = [...list].sort((a, b) => b.kills - a.kills || a.name.localeCompare(b.name));
    ul.replaceChildren(
      ...sorted.map((p) => {
        const li = document.createElement("li");
        if (!p.alive) li.className = "out";
        const dot = document.createElement("i");
        dot.style.background = `hsl(${p.hue} 70% 52%)`;
        const name = document.createElement("span");
        name.textContent = p.me ? `${p.name} (você)` : p.name;
        const kills = document.createElement("b");
        kills.textContent = String(p.kills);
        li.append(dot, name, kills);
        return li;
      }),
    );
  }

  showBoard(show: boolean) {
    this.$("h-board").classList.toggle("hidden", !show);
    if (show) this.$("h-hints").classList.remove("faded");
  }

  // ---------------------------------------------------- bússola e minimapa
  frame(me: { x: number; z: number; yaw: number }) {
    this.drawCompass(me.yaw);
    this.drawMap(me);
  }

  private drawCompass(yaw: number) {
    const c = this.cctx;
    const W = 560;
    const H = 50;
    c.clearRect(0, 0, W, H);
    // rumo em graus, no sentido horário a partir do norte (-Z)
    const heading = ((((-yaw * 180) / Math.PI) % 360) + 360) % 360;
    const ppd = 4.4;
    const span = W / 2 / ppd + 2;
    const names: Record<number, string> = { 0: "N", 45: "NE", 90: "L", 135: "SE", 180: "S", 225: "SO", 270: "O", 315: "NO" };

    c.textAlign = "center";
    c.textBaseline = "middle";
    c.shadowColor = "rgba(0,0,0,.65)";
    c.shadowOffsetX = 1.5;
    c.shadowOffsetY = 1.5;
    for (let d = Math.floor(heading - span); d <= Math.ceil(heading + span); d++) {
      if (d % 5 !== 0) continue;
      const x = W / 2 + (d - heading) * ppd;
      const n = ((d % 360) + 360) % 360;
      const major = n % 45 === 0;
      const mid = n % 15 === 0;
      const h = major ? 13 : mid ? 9 : 5;
      c.fillStyle = major ? "#fff" : "rgba(255,255,255,.75)";
      c.fillRect(x - 1, 30, 2, h);
      if (major) {
        c.font = `800 ${n % 90 === 0 ? 24 : 17}px "Barlow Condensed", sans-serif`;
        c.fillStyle = n === 0 ? "#ff5a4d" : "#fff";
        c.fillText(names[n], x, 16);
      } else if (mid) {
        c.font = `700 14px "Barlow Condensed", sans-serif`;
        c.fillStyle = "rgba(255,255,255,.8)";
        c.fillText(String(n), x, 16);
      }
    }
    // marcador central
    c.shadowColor = "transparent";
    c.fillStyle = "#fff";
    c.beginPath();
    c.moveTo(W / 2 - 6, 1);
    c.lineTo(W / 2 + 6, 1);
    c.lineTo(W / 2, 10);
    c.closePath();
    c.fill();
  }

  /** Mapa completo (norte para cima). Só mostra você: inimigos não aparecem no minimapa. */
  private paintMapBase(): HTMLCanvasElement {
    const S = Math.round(200 * this.dpr);
    const base = document.createElement("canvas");
    base.width = base.height = S;
    const g = base.getContext("2d")!;
    const k = S / (MAP_HALF * 2);
    const X = (v: number) => (v + MAP_HALF) * k;

    g.fillStyle = "#79b956";
    g.fillRect(0, 0, S, S);
    g.fillStyle = "#d3c18b";
    for (const r of MAP.roads) g.fillRect(X(r.minX), X(r.minZ), (r.maxX - r.minX) * k, (r.maxZ - r.minZ) * k);
    g.fillStyle = "#b48a5a";
    for (const r of MAP.buildings) g.fillRect(X(r.minX), X(r.minZ), (r.maxX - r.minX) * k, (r.maxZ - r.minZ) * k);
    g.fillStyle = "#2f8a3e";
    for (const t of MAP.trees) {
      g.beginPath();
      g.arc(X(t.x), X(t.z), 2.1 * t.size * k, 0, Math.PI * 2);
      g.fill();
    }
    for (const b of MAP.boxes) {
      if (b.kind === "trunk") continue;
      g.fillStyle = b.kind === "wall" ? "#4f5862" : b.kind === "rock" ? "#8d949c" : "#c08a4f";
      g.fillRect(X(b.minX), X(b.minZ), Math.max(1, (b.maxX - b.minX) * k), Math.max(1, (b.maxZ - b.minZ) * k));
    }
    return base;
  }

  private drawMap(me: { x: number; z: number; yaw: number }) {
    const g = this.mctx;
    const S = this.map.width;
    const k = S / (MAP_HALF * 2);
    g.clearRect(0, 0, S, S);
    g.drawImage(this.mapBase, 0, 0);

    const px = (me.x + MAP_HALF) * k;
    const pz = (me.z + MAP_HALF) * k;
    const u = this.dpr;
    g.save();
    g.translate(px, pz);
    g.rotate(-me.yaw);
    g.beginPath();
    g.moveTo(0, -8 * u);
    g.lineTo(5.5 * u, 6 * u);
    g.lineTo(0, 3 * u);
    g.lineTo(-5.5 * u, 6 * u);
    g.closePath();
    g.fillStyle = "#fff";
    g.strokeStyle = "#0a0f18";
    g.lineWidth = 2 * u;
    g.stroke();
    g.fill();
    g.restore();
  }
}
