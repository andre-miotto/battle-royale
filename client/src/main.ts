import { Client, Room } from "colyseus.js";
import { GameState, NAME_MAX, NAME_MIN, ROOM_NAME } from "@br/shared";
import { Game } from "./game";
import { Hud } from "./hud";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const loginEl = $("login");
const form = $<HTMLFormElement>("login-form");
const nameEl = $<HTMLInputElement>("name");
const roomEl = $<HTMLInputElement>("room");
const hueEl = $<HTMLInputElement>("hue");
const swatch = $("swatch");
const serverEl = $<HTMLInputElement>("server");
const advEl = $<HTMLDetailsElement>("adv");
const enterBtn = $<HTMLButtonElement>("enter");
const errorEl = $("error");
const hud = new Hud();
const lostEl = $("lost");
const lostMsg = $("lost-msg");

const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* armazenamento indisponível: segue sem lembrar */
    }
  },
};

// ---------------------------------------------------------------- servidor
/** Prioridade: ?server=... na URL > último usado > VITE_SERVER_URL > padrão de dev. */
function defaultServerUrl(): string {
  const params = new URLSearchParams(location.search);
  const fromQuery = params.get("server");
  if (fromQuery) return fromQuery;
  const saved = store.get("br.server");
  if (saved) return saved;
  const env = import.meta.env.VITE_SERVER_URL as string | undefined;
  if (env) return env;
  // Em dev (http) o servidor roda na mesma máquina, porta 2567.
  if (location.protocol === "http:") return `ws://${location.hostname}:2567`;
  return ""; // em https é preciso informar um wss://
}

// ------------------------------------------------------------- formulário
const params = new URLSearchParams(location.search);
nameEl.value = store.get("br.name") ?? "";
roomEl.value = params.get("room") ?? store.get("br.room") ?? "";
hueEl.value = store.get("br.hue") ?? String(Math.floor(Math.random() * 360));
serverEl.value = defaultServerUrl();
if (!serverEl.value || params.get("server")) advEl.open = !serverEl.value;

const paintSwatch = () => (swatch.style.background = `hsl(${hueEl.value} 70% 50%)`);
hueEl.addEventListener("input", paintSwatch);
paintSwatch();

function normalizeServer(raw: string): string {
  let url = raw.trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(url)) url = url.replace(/^http/i, "ws"); // aceita https://... colado
  if (!/^wss?:\/\//i.test(url)) url = `${location.protocol === "https:" ? "wss" : "ws"}://${url}`;
  return url;
}

let game: Game | null = null;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Hospedagem gratuita (ex.: Render free) dorme após inatividade e leva ~1 min para acordar.
 * Consulta /health até responder "ok", mostrando o andamento no botão.
 */
async function waitForServer(serverUrl: string, setStatus: (msg: string) => void): Promise<boolean> {
  const url = `${serverUrl.replace(/^ws/i, "http")}/health`;
  const started = Date.now();
  while (Date.now() - started < 150_000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(url, { cache: "no-store", signal: ctrl.signal });
      if (res.ok && (await res.text()).trim() === "ok") return true;
    } catch {
      /* ainda acordando (ou bloqueado): tenta de novo */
    } finally {
      clearTimeout(timer);
    }
    const secs = Math.round((Date.now() - started) / 1000);
    if (secs >= 3) setStatus(`Acordando o servidor… ${secs}s (pode levar ~1 min)`);
    await sleep(3000);
  }
  return false;
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  errorEl.textContent = "";

  const name = nameEl.value.trim();
  const code = roomEl.value.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "");
  const hue = Number(hueEl.value);
  if (name.length < NAME_MIN || name.length > NAME_MAX) {
    errorEl.textContent = `Apelido deve ter ${NAME_MIN}-${NAME_MAX} caracteres.`;
    return;
  }
  if (!code) {
    errorEl.textContent = "Informe um código de sala (letras e números).";
    return;
  }
  if (!serverEl.value.trim()) {
    advEl.open = true;
    errorEl.textContent = "Informe a URL do servidor do jogo.";
    return;
  }

  const serverUrl = normalizeServer(serverEl.value);
  if (location.protocol === "https:" && serverUrl.startsWith("ws://")) {
    advEl.open = true;
    errorEl.textContent = "Esta página é HTTPS: o servidor precisa ser wss:// (o navegador bloqueia ws://).";
    return;
  }

  enterBtn.disabled = true;
  enterBtn.textContent = "Conectando…";
  try {
    const awake = await waitForServer(serverUrl, (msg) => (enterBtn.textContent = msg));
    if (!awake) throw new Error("o servidor não respondeu em 2,5 min");
    enterBtn.textContent = "Entrando…";
    const client = new Client(serverUrl);
    const room = await client.joinOrCreate<GameState>(ROOM_NAME, { name, hue, code });
    store.set("br.name", name);
    store.set("br.room", code);
    store.set("br.hue", String(hue));
    store.set("br.server", serverUrl);
    startGame(room, code);
  } catch (err) {
    console.error(err);
    const msg = err instanceof Error ? err.message : String(err);
    errorEl.textContent = /apelido/i.test(msg)
      ? msg
      : `Não consegui conectar em ${serverUrl}. O servidor está ligado? (${msg})`;
    enterBtn.disabled = false;
    enterBtn.textContent = "Entrar";
  }
});

function startGame(room: Room<GameState>, code: string) {
  // só no modo dev: deixa os testes automáticos enviarem mensagens de teste (nunca vai para o build de produção)
  if (import.meta.env.DEV) (window as unknown as { __room: Room<GameState> }).__room = room;
  loginEl.classList.add("hidden");
  hud.show(code);

  game = new Game($("game") as HTMLCanvasElement, room, {
    onPing: (ms) => hud.setPing(ms),
    onLock: (locked) => hud.setLocked(locked),
    onRoster: (list) => hud.setRoster(list),
    onVitals: (hp, shield) => hud.setVitals(hp, shield),
    onHit: (amount) => hud.hit(amount),
    onInventory: (inv) => hud.setInventory(inv),
    onAlive: (alive) => hud.setAlive(alive),
    onFrame: (me) => hud.frame(me),
    onScoreboard: (show) => hud.showBoard(show),
    onReload: (p) => hud.setReload(p),
    onReticle: (g, s) => hud.setReticle(g, s),
    onHitmarker: (head, kill) => hud.hitmarker(head, kill),
    onKillfeed: (e) => hud.killfeed(e),
    onDamageDir: (a) => hud.damageDir(a),
    onMute: (m) => hud.setMuted(m),
    onKills: (n) => hud.setKills(n),
  });

  if (import.meta.env.DEV) (window as unknown as { __game: Game }).__game = game;

  room.onLeave((codeNum) => {
    game?.dispose();
    game = null;
    hud.hide();
    lostMsg.textContent =
      codeNum === 1000 ? "Você saiu da sala." : `Você foi desconectado do servidor (código ${codeNum}).`;
    lostEl.classList.remove("hidden");
  });
}

$("reload").addEventListener("click", () => location.reload());
