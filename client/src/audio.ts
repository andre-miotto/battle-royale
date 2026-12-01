/**
 * Áudio 100% procedural (Web Audio): nenhum arquivo de som, nada para baixar nem licenciar.
 * Cada som é sintetizado uma vez em vários "sabores" (variantes) e tocado com pequena variação aleatória de
 * tom e volume, para não soar repetido. Sons de outros jogadores são 3D (posição, atenuação e abafamento
 * pela distância); os do jogador local são "secos" e centralizados. Uma reverb leve dá corpo aos tiros.
 */

export type Surface = "grass" | "dirt" | "wood";
export type SoundName =
  | `shot_${string}`
  | `step_${Surface}`
  | "reload_start"
  | "reload_end"
  | "bolt"
  | "swap"
  | "empty"
  | "hit_world"
  | "hit_body"
  | "hit_head"
  | "hurt"
  | "death"
  | "marker"
  | "marker_head"
  | "kill"
  | "select"
  | "mag_out"
  | "mag_in"
  | "charge"
  | "sg_shell"
  | "sg_rack"
  | "scope_tic";

export interface PlayOpts {
  /** posição no mundo (3D). Sem ela, o som é "local" (centralizado). */
  pos?: [number, number, number];
  gain?: number;
  rate?: number;
  /** quanto vai para a reverb (0..1) */
  wet?: number;
  /** distância de referência: quanto maior, mais longe o som é ouvido */
  ref?: number;
}

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const pick = <T>(arr: T[]) => arr[Math.floor(Math.random() * arr.length)];

// ------------------------------------------------------- síntese dos buffers
class Synth {
  private sr: number;
  constructor(private ctx: AudioContext) {
    this.sr = ctx.sampleRate;
  }

  /** Cria um buffer mono; `fn(t, i)` devolve a amostra no tempo t (s). Normaliza o pico em `peak`. */
  make(seconds: number, fn: (t: number, i: number) => number, peak = 0.9): AudioBuffer {
    const n = Math.max(1, Math.floor(seconds * this.sr));
    const buf = this.ctx.createBuffer(1, n, this.sr);
    const d = buf.getChannelData(0);
    let max = 1e-6;
    for (let i = 0; i < n; i++) {
      const v = fn(i / this.sr, i);
      d[i] = v;
      const a = Math.abs(v);
      if (a > max) max = a;
    }
    const k = peak / max;
    const fade = Math.min(n, Math.floor(0.004 * this.sr));
    for (let i = 0; i < n; i++) {
      let v = d[i] * k;
      if (i > n - fade) v *= (n - i) / fade; // evita estalo no fim
      d[i] = v;
    }
    return buf;
  }

  /** filtro passa-baixa de um polo; devolve uma função com estado */
  lp(fc: number) {
    const a = 1 - Math.exp((-2 * Math.PI * fc) / this.sr);
    let y = 0;
    return (x: number) => (y += a * (x - y));
  }
  hp(fc: number) {
    const l = this.lp(fc);
    return (x: number) => x - l(x);
  }

  gun(o: { crackK: number; crackLP: number; f0: number; f1: number; thumpLen: number; tailLen: number; tailLP: number; tailGain: number; echo?: number }) {
    const { crackK, crackLP, f0, f1, thumpLen, tailLen, tailLP, tailGain } = o;
    const total = Math.max(0.1, tailLen + 0.05);
    const lpC = this.lp(crackLP);
    const lpT = this.lp(tailLP);
    const lpE = this.lp(tailLP * 0.6);
    let ph = 0;
    return this.make(total + (o.echo ? 0.5 : 0), (t) => {
      const n = Math.random() * 2 - 1;
      const crack = lpC(n) * Math.exp(-t * crackK) * 1.1;
      const f = f1 + (f0 - f1) * Math.exp(-t * 38);
      ph += (2 * Math.PI * f) / this.sr;
      const thump = t < thumpLen ? Math.sin(ph) * Math.exp(-t * (4 / thumpLen)) * 1.2 : 0;
      const tail = lpT(n) * Math.exp(-t * (4.2 / tailLen)) * tailGain;
      let echo = 0;
      if (o.echo && t > o.echo) echo = lpE(Math.random() * 2 - 1) * Math.exp(-(t - o.echo) * 7) * 0.35;
      return crack + thump + tail + echo;
    });
  }

  step(kind: Surface) {
    const lp = this.lp(kind === "grass" ? rand(700, 1100) : kind === "dirt" ? rand(2600, 3600) : rand(1800, 2600));
    const hpf = this.hp(kind === "grass" ? 120 : 200);
    const f = kind === "wood" ? rand(120, 170) : rand(70, 100);
    let ph = 0;
    const len = kind === "grass" ? 0.13 : kind === "dirt" ? 0.16 : 0.12;
    return this.make(len, (t) => {
      const n = Math.random() * 2 - 1;
      ph += (2 * Math.PI * f) / this.sr;
      if (kind === "grass") return hpf(lp(n)) * Math.exp(-t * 28) + Math.sin(ph) * Math.exp(-t * 45) * 0.6;
      if (kind === "dirt") {
        const crunch = Math.random() < 0.012 ? 1.5 : 0; // grãos de cascalho
        return hpf(lp(n + crunch * (Math.random() - 0.5) * 4)) * Math.exp(-t * 22) + Math.sin(ph) * Math.exp(-t * 40) * 0.4;
      }
      // madeira: baque + estalo curto
      return lp(n) * Math.exp(-t * 60) * 0.7 + Math.sin(ph) * Math.exp(-t * 30) + Math.sin(ph * 3.1) * Math.exp(-t * 50) * 0.25;
    }, 0.9);
  }

  tick(f: number, len: number, noise = 0.3) {
    const h = this.hp(1500);
    let ph = 0;
    return this.make(len, (t) => {
      ph += (2 * Math.PI * f) / this.sr;
      return Math.sin(ph) * Math.exp(-t * (6 / len)) + h(Math.random() * 2 - 1) * noise * Math.exp(-t * (9 / len));
    });
  }

  /** sequência de cliques metálicos: [tempo, frequência, ganho] */
  clicks(events: [number, number, number][], total: number) {
    const h = this.hp(2200);
    const phs = events.map(() => 0);
    return this.make(total, (t) => {
      let v = 0;
      for (let k = 0; k < events.length; k++) {
        const [t0, f, g] = events[k];
        const dt = t - t0;
        if (dt < 0 || dt > 0.12) continue;
        phs[k] += (2 * Math.PI * f) / this.sr;
        v += (Math.sin(phs[k]) * 0.6 + h(Math.random() * 2 - 1) * 0.5) * Math.exp(-dt * 55) * g;
      }
      return v;
    });
  }

  whoosh() {
    const l = this.lp(1800);
    const h = this.hp(300);
    return this.make(0.16, (t) => {
      const env = Math.sin(Math.min(1, t / 0.16) * Math.PI);
      return h(l(Math.random() * 2 - 1)) * env * 0.5;
    }, 0.55);
  }

  /** impacto no cenário: "tump" seco e curto, sem componente tonal (nada de "pin"/ricochete) */
  hitWorld() {
    const l = this.lp(rand(1800, 2800));
    const lo = this.lp(rand(260, 420));
    let ph = 0;
    const f = rand(70, 110);
    return this.make(0.1, (t) => {
      ph += (2 * Math.PI * f * (1 - t * 3)) / this.sr;
      const n = Math.random() * 2 - 1;
      return l(n) * Math.exp(-t * 70) * 0.7 + lo(n) * Math.exp(-t * 45) * 0.6 + Math.sin(ph) * Math.exp(-t * 55) * 0.5;
    });
  }

  hitBody(head: boolean) {
    const l = this.lp(900);
    let ph = 0;
    let ph2 = 0;
    return this.make(head ? 0.2 : 0.17, (t) => {
      const f = 60 + 110 * Math.exp(-t * 30);
      ph += (2 * Math.PI * f) / this.sr;
      ph2 += (2 * Math.PI * 1500) / this.sr;
      return Math.sin(ph) * Math.exp(-t * 22) + l(Math.random() * 2 - 1) * Math.exp(-t * 40) * 0.6 + (head ? Math.sin(ph2) * Math.exp(-t * 35) * 0.5 : 0);
    });
  }

  hurt() {
    const l = this.lp(700);
    const h = this.hp(2500);
    let ph = 0;
    return this.make(0.26, (t) => {
      const f = 50 + 90 * Math.exp(-t * 24);
      ph += (2 * Math.PI * f) / this.sr;
      return Math.sin(ph) * Math.exp(-t * 14) + l(Math.random() * 2 - 1) * Math.exp(-t * 22) * 0.7 + h(Math.random() * 2 - 1) * Math.exp(-t * 90) * 0.4;
    });
  }

  death() {
    const l = this.lp(500);
    let ph = 0;
    return this.make(0.9, (t) => {
      const f = 90 + 220 * Math.exp(-t * 3.5);
      ph += (2 * Math.PI * f) / this.sr;
      return Math.sin(ph) * Math.exp(-t * 3.2) * 0.8 + l(Math.random() * 2 - 1) * Math.exp(-t * 9) * 0.6;
    });
  }

  marker(f: number, double: boolean) {
    let ph = 0;
    return this.make(double ? 0.14 : 0.08, (t) => {
      const ff = double && t > 0.055 ? f * 1.33 : f;
      ph += (2 * Math.PI * ff) / this.sr;
      const e = double && t > 0.055 ? Math.exp(-(t - 0.055) * 60) : Math.exp(-t * (double ? 60 : 70));
      return Math.sin(ph) * e * Math.min(1, t * 900);
    });
  }

  kill() {
    let ph = 0;
    return this.make(0.42, (t) => {
      const f = t < 0.13 ? 587 : 880;
      ph += (2 * Math.PI * f) / this.sr;
      const e = t < 0.13 ? Math.exp(-t * 14) : Math.exp(-(t - 0.13) * 8);
      return (Math.sin(ph) + Math.sin(ph * 2) * 0.25) * e * Math.min(1, t * 500);
    }, 0.8);
  }

  reverbIR(seconds: number): AudioBuffer {
    const n = Math.floor(seconds * this.sr);
    const buf = this.ctx.createBuffer(2, n, this.sr);
    for (let c = 0; c < 2; c++) {
      const d = buf.getChannelData(c);
      const l = this.lp(5000);
      for (let i = 0; i < n; i++) {
        const t = i / this.sr;
        const cut = Math.max(0.15, 1 - t / seconds);
        d[i] = l((Math.random() * 2 - 1) * Math.exp(-t * 3.6) * cut);
      }
    }
    return buf;
  }
}

// ------------------------------------------------------------------ motor
const GUN_PRESETS: Record<string, Parameters<Synth["gun"]>[0]> = {
  pistol: { crackK: 140, crackLP: 7000, f0: 220, f1: 90, thumpLen: 0.09, tailLen: 0.16, tailLP: 1200, tailGain: 0.15 },
  smg: { crackK: 170, crackLP: 8000, f0: 260, f1: 120, thumpLen: 0.06, tailLen: 0.12, tailLP: 1500, tailGain: 0.12 },
  rifle: { crackK: 110, crackLP: 6000, f0: 170, f1: 65, thumpLen: 0.12, tailLen: 0.26, tailLP: 900, tailGain: 0.2 },
  shotgun: { crackK: 70, crackLP: 4200, f0: 120, f1: 45, thumpLen: 0.2, tailLen: 0.4, tailLP: 800, tailGain: 0.25 },
  sniper: { crackK: 80, crackLP: 5000, f0: 100, f1: 38, thumpLen: 0.28, tailLen: 0.6, tailLP: 700, tailGain: 0.28 },
};
/** volume relativo de cada arma (a sniper e a escopeta "empurram" mais) */
const GUN_GAIN: Record<string, number> = { pistol: 0.45, smg: 0.3, rifle: 0.4, shotgun: 0.6, sniper: 0.55 };
/** se a gravação não carregar, usa o som sintetizado equivalente */
const FALLBACK: Partial<Record<SoundName, SoundName>> = { mag_out: "reload_start", mag_in: "reload_end", charge: "bolt", sg_shell: "reload_start", sg_rack: "bolt", scope_tic: "select" };

/** afinação da amostra por arma (a SMG usa a mesma AK, mais aguda e curta) */
const GUN_RATE: Record<string, number> = { smg: 1.3 };
const GUN_WET: Record<string, number> = { pistol: 0.03, smg: 0.03, rifle: 0.03, shotgun: 0.03, sniper: 0.03 };

/** Gravações reais (public/sfx). Quando carregam, substituem o som sintetizado correspondente. */
const BASE = import.meta.env.BASE_URL;
const SAMPLES: Record<string, string | string[]> = {
  mag_out: `${BASE}sfx/clip_out.wav`,
  mag_in: `${BASE}sfx/clip_in.wav`,
  charge: `${BASE}sfx/charge.wav`,
  sg_shell: [`${BASE}sfx/shell_1.wav`, `${BASE}sfx/shell_2.wav`],
  sg_rack: `${BASE}sfx/rack.wav`,
  scope_tic: `${BASE}sfx/scope_tic.wav`,
  shot_rifle: `${import.meta.env.BASE_URL}sfx/ak_shot.wav`, // teste: AK nas automáticas
  shot_smg: `${import.meta.env.BASE_URL}sfx/ak_shot.wav`,
  shot_shotgun: `${import.meta.env.BASE_URL}sfx/shotgun_shot.wav`,
  shot_pistol: `${import.meta.env.BASE_URL}sfx/pistol_shot.wav`,
  shot_sniper: `${import.meta.env.BASE_URL}sfx/sniper_shot.wav`, // tiro + ferrolho (já inclui o "recarregar" entre os tiros)
};

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private reverb!: ConvolverNode;
  private wetBus!: GainNode;
  private bufs = new Map<string, AudioBuffer[]>();
  private voices = 0;
  private muted = false;
  private lastPlay = new Map<string, number>();

  get ready() {
    return !!this.ctx;
  }
  get isMuted() {
    return this.muted;
  }

  /** Precisa rodar dentro de um gesto do usuário (clique/tecla). Seguro chamar várias vezes. */
  unlock() {
    if (this.ctx) {
      if (this.ctx.state === "suspended") void this.ctx.resume();
      return;
    }
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    const ctx = new AC({ latencyHint: "interactive" });
    this.ctx = ctx;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -20;
    comp.knee.value = 14;
    comp.ratio.value = 6;
    comp.attack.value = 0.003;
    comp.release.value = 0.22;
    this.master = ctx.createGain();
    this.master.gain.value = this.muted ? 0 : 0.5;
    this.master.connect(comp).connect(ctx.destination);

    this.reverb = ctx.createConvolver();
    this.wetBus = ctx.createGain();
    this.wetBus.gain.value = 1;
    this.wetBus.connect(this.reverb).connect(this.master);

    const s = new Synth(ctx);
    // síntese em fatias pequenas (cada uma < ~6 ms) para não travar o quadro no primeiro clique
    const tasks: (() => void)[] = [];
    const add = (name: string, n: number, f: () => AudioBuffer) => tasks.push(() => this.bufs.set(name, Array.from({ length: n }, f)));
    for (const [id, p] of Object.entries(GUN_PRESETS)) if (!SAMPLES[`shot_${id}`]) add(`shot_${id}`, 3, () => s.gun(jitter(p)));
    for (const k of ["grass", "dirt", "wood"] as Surface[]) add(`step_${k}`, 4, () => s.step(k));
    add("reload_start", 2, () => s.clicks([[0, 1500, 0.8], [0.09, 900, 0.7], [0.17, 2100, 0.4]], 0.3));
    add("reload_end", 2, () => s.clicks([[0, 700, 1], [0.1, 1300, 0.8], [0.13, 400, 0.9]], 0.3));
    add("bolt", 2, () => s.clicks([[0, 600, 1], [0.12, 1700, 0.8], [0.2, 800, 0.6]], 0.34));
    add("swap", 2, () => s.whoosh());
    add("empty", 2, () => s.tick(1800, 0.05, 0.6));
    add("hit_world", 4, () => s.hitWorld());
    add("hit_body", 3, () => s.hitBody(false));
    add("hit_head", 3, () => s.hitBody(true));
    add("hurt", 3, () => s.hurt());
    add("death", 1, () => s.death());
    add("marker", 1, () => s.marker(1500, false));
    add("marker_head", 1, () => s.marker(2100, true));
    add("kill", 1, () => s.kill());
    add("select", 2, () => s.tick(1300, 0.03, 0.2));
    tasks.push(() => (this.reverb.buffer = s.reverbIR(0.7)));
    const pump = () => {
      const t0 = performance.now();
      while (tasks.length && performance.now() - t0 < 6) tasks.shift()!();
      if (tasks.length) setTimeout(pump, 0);
    };
    pump();
    void this.loadSamples(ctx, s);
  }

  private async loadSamples(ctx: AudioContext, s: Synth) {
    for (const [name, url] of Object.entries(SAMPLES)) {
      try {
        const list: AudioBuffer[] = [];
        for (const u of Array.isArray(url) ? url : [url]) {
          const r = await fetch(u);
          if (!r.ok) throw new Error(String(r.status));
          list.push(await ctx.decodeAudioData(await r.arrayBuffer()));
        }
        this.bufs.set(name, list);
      } catch {
        // sem o arquivo: usa o som sintetizado
        const id = name.replace("shot_", "");
        const p = GUN_PRESETS[id as keyof typeof GUN_PRESETS];
        if (p) this.bufs.set(name, Array.from({ length: 3 }, () => s.gun(jitter(p))));
      }
    }
  }

  toggleMute(): boolean {
    this.muted = !this.muted;
    if (this.ctx) this.master.gain.setTargetAtTime(this.muted ? 0 : 0.5, this.ctx.currentTime, 0.03);
    return this.muted;
  }

  /** Posição e direção do ouvinte (a câmera). */
  listener(px: number, py: number, pz: number, fx: number, fy: number, fz: number) {
    const ctx = this.ctx;
    if (!ctx) return;
    const L = ctx.listener;
    if (L.positionX) {
      L.positionX.value = px;
      L.positionY.value = py;
      L.positionZ.value = pz;
      L.forwardX.value = fx;
      L.forwardY.value = fy;
      L.forwardZ.value = fz;
      L.upX.value = 0;
      L.upY.value = 1;
      L.upZ.value = 0;
    } else {
      L.setPosition(px, py, pz);
      L.setOrientation(fx, fy, fz, 0, 1, 0);
    }
  }

  play(name: SoundName, o: PlayOpts = {}) {
    const ctx = this.ctx;
    if (!ctx || this.muted) return;
    const arr = this.bufs.get(name) ?? this.bufs.get(FALLBACK[name] ?? "");
    if (!arr) return;
    const priority = name.startsWith("step_") || name === "hit_world";
    if (this.voices > (priority ? 18 : 32)) return;
    // evita empilhar o mesmo som no mesmo instante (ex.: 10 projéteis da escopeta)
    const now = ctx.currentTime;
    const key = `${name}${o.pos ? "p" : "l"}`;
    if (name === "hit_world" || name === "hit_body" || name === "hit_head") {
      if (now - (this.lastPlay.get(key) ?? 0) < 0.035) return;
      this.lastPlay.set(key, now);
    }

    const src = ctx.createBufferSource();
    src.buffer = pick(arr);
    src.playbackRate.value = (o.rate ?? 1) * rand(0.95, 1.05);
    const g = ctx.createGain();
    g.gain.value = (o.gain ?? 1) * rand(0.88, 1.0);
    src.connect(g);

    let out: AudioNode = g;
    let wetSend = o.wet ?? 0;
    if (o.pos) {
      const p = ctx.createPanner();
      p.panningModel = "equalpower";
      p.distanceModel = "inverse";
      p.refDistance = o.ref ?? 5;
      p.rolloffFactor = 1.15;
      p.maxDistance = 400;
      if (p.positionX) {
        p.positionX.value = o.pos[0];
        p.positionY.value = o.pos[1];
        p.positionZ.value = o.pos[2];
      } else p.setPosition(o.pos[0], o.pos[1], o.pos[2]);
      // longe = mais abafado
      const L = ctx.listener;
      const dx = o.pos[0] - (L.positionX?.value ?? 0);
      const dy = o.pos[1] - (L.positionY?.value ?? 0);
      const dz = o.pos[2] - (L.positionZ?.value ?? 0);
      const dist = Math.hypot(dx, dy, dz);
      const f = ctx.createBiquadFilter();
      f.type = "lowpass";
      f.frequency.value = Math.max(1400, 14000 - dist * 90);
      g.connect(f).connect(p);
      out = p;
      wetSend *= 0.7 + Math.min(0.8, dist / 120); // longe = mais reverb, como ao ar livre
    }
    out.connect(this.master);
    if (wetSend > 0) {
      const w = ctx.createGain();
      w.gain.value = wetSend;
      out.connect(w);
      w.connect(this.wetBus);
    }
    this.voices++;
    src.onended = () => {
      this.voices--;
      src.disconnect();
    };
    src.start();
  }

  private reloadTimers = new Map<string, number[]>();

  /**
   * Som de recarga em camadas, espalhado pela duração da animação:
   * armas de pente = tirar o pente, encaixar e engatilhar; escopeta = cartuchos um a um e bombear.
   */
  reloadSeq(owner: string, kind: string, dur: number, pos?: [number, number, number]) {
    this.cancelReload(owner);
    const ids: number[] = [];
    const at = (t: number, name: SoundName, gain: number, rate = 1) => {
      ids.push(window.setTimeout(() => this.play(name, { pos, gain: pos ? gain * 0.9 : gain, ref: 4, rate }), Math.max(0, t * 1000)));
    };
    if (kind === "shotgun") {
      const k = dur / 2.67;
      for (const t of [0.12, 0.6, 1.06, 1.5]) at(t * k, "sg_shell", 0.55);
      at(Math.max(0, dur - 0.55), "sg_rack", 0.8);
    } else {
      at(dur * 0.1, "mag_out", 0.5, 0.92);
      at(dur * 0.58, "mag_in", 0.75);
      at(dur * 0.86, "charge", kind === "pistol" ? 0.45 : 0.6);
    }
    this.reloadTimers.set(owner, ids);
  }

  cancelReload(owner: string) {
    for (const id of this.reloadTimers.get(owner) ?? []) clearTimeout(id);
    this.reloadTimers.delete(owner);
  }

  shot(weaponId: string, pos?: [number, number, number]) {
    const name = `shot_${weaponId}` as SoundName;
    this.play(name, { pos, gain: GUN_GAIN[weaponId] ?? 0.7, wet: GUN_WET[weaponId] ?? 0.2, ref: 9, rate: GUN_RATE[weaponId] });
  }
}

function jitter(p: Parameters<Synth["gun"]>[0]): Parameters<Synth["gun"]>[0] {
  const j = (v: number, k = 0.12) => v * rand(1 - k, 1 + k);
  return { ...p, crackK: j(p.crackK), crackLP: j(p.crackLP), f0: j(p.f0), f1: j(p.f1), tailLP: j(p.tailLP), tailGain: j(p.tailGain) };
}
