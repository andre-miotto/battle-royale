/**
 * Efeitos de combate: rastro de bala, partículas de impacto (faíscas/poeira/"hit"), marcas nas superfícies.
 * Tudo em pools de tamanho fixo: nenhuma alocação por tiro, então não pesa nem gera lixo para o coletor.
 */
import * as THREE from "three";

const rnd = (a: number, b: number) => a + Math.random() * (b - a);

// ---------------------------------------------------------------- partículas
const MAX_P = 360;
const PV = `
attribute float size;
attribute vec4 color;
varying vec4 vColor;
uniform float scale;
void main() {
  vColor = color;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_PointSize = size * scale / -mv.z;
  gl_Position = projectionMatrix * mv;
}`;
const PF = `
varying vec4 vColor;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  if (d > 0.5) discard;
  float a = smoothstep(0.5, 0.15, d) * vColor.a;
  gl_FragColor = vec4(vColor.rgb, a);
}`;

class Particles {
  readonly points: THREE.Points;
  private pos = new Float32Array(MAX_P * 3);
  private col = new Float32Array(MAX_P * 4);
  private size = new Float32Array(MAX_P);
  private vel = new Float32Array(MAX_P * 3);
  private life = new Float32Array(MAX_P);
  private maxLife = new Float32Array(MAX_P);
  private grav = new Float32Array(MAX_P);
  private grow = new Float32Array(MAX_P);
  private size0 = new Float32Array(MAX_P);
  private rgb = new Float32Array(MAX_P * 3);
  private next = 0;
  private geo = new THREE.BufferGeometry();
  private mat: THREE.ShaderMaterial;

  constructor() {
    this.geo.setAttribute("position", new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    this.geo.setAttribute("color", new THREE.BufferAttribute(this.col, 4).setUsage(THREE.DynamicDrawUsage));
    this.geo.setAttribute("size", new THREE.BufferAttribute(this.size, 1).setUsage(THREE.DynamicDrawUsage));
    this.mat = new THREE.ShaderMaterial({
      vertexShader: PV,
      fragmentShader: PF,
      transparent: true,
      depthWrite: false,
      uniforms: { scale: { value: 600 } },
    });
    this.points = new THREE.Points(this.geo, this.mat);
    this.points.frustumCulled = false;
    this.points.renderOrder = 5;
  }

  setViewport(heightPx: number, fovDeg: number) {
    // tamanho em pixels = size(m) * scale / distância
    this.mat.uniforms.scale.value = heightPx / (2 * Math.tan((fovDeg * Math.PI) / 360));
  }

  emit(x: number, y: number, z: number, vx: number, vy: number, vz: number, hex: number, size: number, life: number, grav: number, grow = 0) {
    const i = this.next;
    this.next = (this.next + 1) % MAX_P;
    this.pos.set([x, y, z], i * 3);
    this.vel.set([vx, vy, vz], i * 3);
    const c = new THREE.Color(hex);
    this.rgb.set([c.r, c.g, c.b], i * 3);
    this.size0[i] = size;
    this.life[i] = this.maxLife[i] = life;
    this.grav[i] = grav;
    this.grow[i] = grow;
  }

  update(dt: number) {
    for (let i = 0; i < MAX_P; i++) {
      if (this.life[i] <= 0) {
        this.col[i * 4 + 3] = 0;
        this.size[i] = 0;
        continue;
      }
      this.life[i] -= dt;
      const t = Math.max(0, this.life[i] / this.maxLife[i]); // 1 → 0
      const drag = Math.exp(-dt * 3);
      this.vel[i * 3] *= drag;
      this.vel[i * 3 + 2] *= drag;
      this.vel[i * 3 + 1] = this.vel[i * 3 + 1] * drag - this.grav[i] * dt;
      this.pos[i * 3] += this.vel[i * 3] * dt;
      this.pos[i * 3 + 1] += this.vel[i * 3 + 1] * dt;
      this.pos[i * 3 + 2] += this.vel[i * 3 + 2] * dt;
      this.col[i * 4] = this.rgb[i * 3];
      this.col[i * 4 + 1] = this.rgb[i * 3 + 1];
      this.col[i * 4 + 2] = this.rgb[i * 3 + 2];
      this.col[i * 4 + 3] = Math.min(1, t * 1.6);
      this.size[i] = this.size0[i] * (1 + this.grow[i] * (1 - t));
    }
    this.geo.attributes.position.needsUpdate = true;
    this.geo.attributes.color.needsUpdate = true;
    this.geo.attributes.size.needsUpdate = true;
  }

  dispose() {
    this.geo.dispose();
    this.mat.dispose();
  }
}

// -------------------------------------------------------------------- rastro
const MAX_TRACERS = 28;
interface Tracer {
  mesh: THREE.Mesh;
  ox: number;
  oy: number;
  oz: number;
  dx: number;
  dy: number;
  dz: number;
  len: number;
  t: number;
  life: number;
  tail: number;
}

// ------------------------------------------------------------------- marcas
const MAX_DECALS = 40;
const DECAL_LIFE = 14;
interface Decal {
  mesh: THREE.Mesh;
  age: number;
}

export type ImpactKind = 0 | 1 | 2 | 3; // nada | cenário | corpo | cabeça

export class Fx {
  readonly group = new THREE.Group();
  private particles = new Particles();
  private tracers: Tracer[] = [];
  private tracerGeo = new THREE.CylinderGeometry(0.007, 0.007, 1, 4);
  private tracerMat = new THREE.MeshBasicMaterial({
    color: 0xffe2a0,
    transparent: true,
    opacity: 0.55,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: false,
  });
  private decals: Decal[] = [];
  private decalGeo = new THREE.PlaneGeometry(0.2, 0.2);
  private decalTex: THREE.CanvasTexture;
  private nextTracer = 0;
  private nextDecal = 0;
  private q = new THREE.Quaternion();
  private up = new THREE.Vector3(0, 1, 0);
  private v = new THREE.Vector3();

  constructor() {
    this.group.add(this.particles.points);
    for (let i = 0; i < MAX_TRACERS; i++) {
      const mesh = new THREE.Mesh(this.tracerGeo, this.tracerMat);
      mesh.visible = false;
      mesh.frustumCulled = false;
      this.group.add(mesh);
      this.tracers.push({ mesh, ox: 0, oy: 0, oz: 0, dx: 0, dy: 0, dz: 0, len: 0, t: 1, life: 0, tail: 3 });
    }
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const g = c.getContext("2d")!;
    const grd = g.createRadialGradient(32, 32, 2, 32, 32, 30);
    grd.addColorStop(0, "rgba(10,10,12,.95)");
    grd.addColorStop(0.45, "rgba(18,18,22,.75)");
    grd.addColorStop(1, "rgba(18,18,22,0)");
    g.fillStyle = grd;
    g.fillRect(0, 0, 64, 64);
    this.decalTex = new THREE.CanvasTexture(c);
    const mat = new THREE.MeshBasicMaterial({
      map: this.decalTex,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -6,
      polygonOffsetUnits: -6,
    });
    for (let i = 0; i < MAX_DECALS; i++) {
      const mesh = new THREE.Mesh(this.decalGeo, i === 0 ? mat : mat);
      mesh.visible = false;
      this.group.add(mesh);
      this.decals.push({ mesh, age: 999 });
    }
  }

  setViewport(h: number, fov: number) {
    this.particles.setViewport(h, fov);
  }

  /** Rastro de bala do cano até o ponto de impacto. */
  tracer(ox: number, oy: number, oz: number, px: number, py: number, pz: number, speed = 420) {
    const dx = px - ox;
    const dy = py - oy;
    const dz = pz - oz;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1.5) return;
    const t = this.tracers[this.nextTracer];
    this.nextTracer = (this.nextTracer + 1) % MAX_TRACERS;
    t.ox = ox;
    t.oy = oy;
    t.oz = oz;
    t.dx = dx / len;
    t.dy = dy / len;
    t.dz = dz / len;
    t.len = len;
    t.t = 0;
    t.life = Math.max(0.05, len / speed);
    t.tail = Math.min(2.5, len * 0.4);
    t.mesh.visible = true;
  }

  /** Impacto: kind 1 = cenário, 2 = corpo, 3 = cabeça; (nx,ny,nz) = normal da superfície. */
  impact(kind: ImpactKind, x: number, y: number, z: number, nx: number, ny: number, nz: number) {
    const P = this.particles;
    if (kind === 1) {
      const ground = ny > 0.8;
      const dust = ground ? 0xb59a6a : 0xd8d3c8;
      // faíscas
      for (let i = 0; i < 3; i++) {
        const s = rnd(2, 4.5);
        P.emit(x, y, z, nx * s + rnd(-2, 2), ny * s + rnd(0.5, 3), nz * s + rnd(-2, 2), 0xffe39a, 0.022, rnd(0.18, 0.32), 14);
      }
      // poeira
      for (let i = 0; i < 4; i++) {
        const s = rnd(0.4, 1.4);
        P.emit(x, y, z, nx * s + rnd(-0.5, 0.5), ny * s + rnd(0.2, 0.8), nz * s + rnd(-0.5, 0.5), dust, 0.16, rnd(0.45, 0.8), -0.3, 1.8);
      }
      this.decal(x, y, z, nx, ny, nz);
    } else if (kind === 2 || kind === 3) {
      const head = kind === 3;
      for (let i = 0; i < (head ? 9 : 6); i++) {
        const s = rnd(1.5, 4.5);
        P.emit(x, y, z, rnd(-1, 1) * s + nx * 2, rnd(0, 1.2) * s + ny, rnd(-1, 1) * s + nz * 2, head ? 0xffd23f : 0xff5a4d, 0.06, rnd(0.25, 0.45), 9);
      }
      P.emit(x, y, z, 0, 0.3, 0, 0xffffff, head ? 0.3 : 0.2, 0.12, 0, 0.6);
    }
  }

  private decal(x: number, y: number, z: number, nx: number, ny: number, nz: number) {
    const d = this.decals[this.nextDecal];
    this.nextDecal = (this.nextDecal + 1) % MAX_DECALS;
    const m = d.mesh;
    m.visible = true;
    d.age = 0;
    m.position.set(x + nx * 0.012, y + ny * 0.012, z + nz * 0.012);
    this.v.set(nx, ny, nz);
    m.lookAt(m.position.x + nx, m.position.y + ny, m.position.z + nz);
    m.rotateZ(Math.random() * Math.PI * 2);
    m.scale.setScalar(rnd(0.7, 1.15));
    (m.material as THREE.MeshBasicMaterial).opacity = 1;
  }

  update(dt: number) {
    this.particles.update(dt);
    for (const t of this.tracers) {
      if (!t.mesh.visible) continue;
      t.t += dt / t.life;
      if (t.t >= 1.15) {
        t.mesh.visible = false;
        continue;
      }
      const head = Math.min(1, t.t) * t.len;
      const tail = Math.max(0, head - t.tail);
      const l = head - tail;
      if (l < 0.02) {
        t.mesh.visible = false;
        continue;
      }
      const mid = (head + tail) / 2;
      t.mesh.position.set(t.ox + t.dx * mid, t.oy + t.dy * mid, t.oz + t.dz * mid);
      this.v.set(t.dx, t.dy, t.dz);
      this.q.setFromUnitVectors(this.up, this.v);
      t.mesh.quaternion.copy(this.q);
      t.mesh.scale.set(1, l, 1);
    }
    for (const d of this.decals) {
      if (!d.mesh.visible) continue;
      d.age += dt;
      if (d.age > DECAL_LIFE) d.mesh.visible = false;
    }
  }

  dispose() {
    this.particles.dispose();
    this.tracerGeo.dispose();
    this.tracerMat.dispose();
    this.decalGeo.dispose();
    this.decalTex.dispose();
    (this.decals[0].mesh.material as THREE.Material).dispose();
  }
}
