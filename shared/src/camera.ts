import { EYE_HEIGHT } from "./constants";
import { solidAt } from "./map";

/**
 * Câmera e mira são calculadas AQUI, em função pura do estado do jogador, porque o servidor
 * precisa saber para onde a mira (o centro da tela) aponta para validar o tiro.
 * Convenção: yaw 0 olha para -Z; pitch > 0 olha para cima.
 */
export type V3 = [number, number, number];

export const CAM_DIST = 4.2;
export const CAM_SHOULDER = 0.55;
export const CAM_PIVOT_H = 1.65;
export const FP_EYE_H = 1.55;

export function viewDir(yaw: number, pitch: number): V3 {
  const cp = Math.cos(pitch);
  return [-Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp];
}

/** Posição da câmera: 1ª pessoa nos olhos; 3ª pessoa por cima do ombro direito, sem atravessar paredes. */
export function cameraPosition(x: number, y: number, z: number, yaw: number, pitch: number, fp: boolean): V3 {
  if (fp) return [x, y + FP_EYE_H, z];
  const d = viewDir(yaw, pitch);
  const px = x + Math.cos(yaw) * CAM_SHOULDER;
  const pz = z - Math.sin(yaw) * CAM_SHOULDER;
  const py = y + CAM_PIVOT_H;
  let dist = CAM_DIST;
  for (let t = 0.5; t <= CAM_DIST; t += 0.25) {
    const cx = px - d[0] * t;
    const cy = py - d[1] * t;
    const cz = pz - d[2] * t;
    if (cy < 0.2 || solidAt(cx, cy, cz, 0.25)) {
      dist = Math.max(0.5, t - 0.25);
      break;
    }
  }
  return [px - d[0] * dist, Math.max(0.25, py - d[1] * dist), pz - d[2] * dist];
}

/** Ponto de onde a bala sai (olhos). */
export function eyePosition(x: number, y: number, z: number): V3 {
  return [x, y + EYE_HEIGHT, z];
}
