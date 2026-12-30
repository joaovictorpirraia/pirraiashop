import { test } from "node:test";
import assert from "node:assert/strict";
import { PNG } from "pngjs";
import { decode, encode } from "jpeg-js";
import { deixarLeve, orientacaoExif, prepararFoto } from "../lib/fotoLeve";

function png(w: number, h: number, cor: (x: number, y: number) => number[]): Buffer {
  const p = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) p.data.set(cor(x, y), (y * w + x) * 4);
  return PNG.sync.write(p);
}
const ruido = (x: number, y: number) => [(x * 37 + y * 91) % 256, (x * y) % 256, (x * 13) % 256, 255];
const perto = (a: number, b: number) => assert.ok(Math.abs(a - b) < 25, `${a} longe de ${b}`);

/** JPEG metade vermelha (esquerda) metade azul, com EXIF de orientação. */
function jpegComExif(orientacao: number): Buffer {
  const w = 1600, h = 800;
  const data = Buffer.alloc(w * h * 4, 255);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(x < w / 2 ? [255, 0, 0] : [0, 0, 255], (y * w + x) * 4);
  const jpg = Buffer.from(encode({ data, width: w, height: h }, 100).data);
  const tiff = Buffer.from([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, orientacao, 0, 0, 0, 0, 0, 0]);
  const corpo = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const cab = Buffer.from([0xff, 0xe1, 0, corpo.length + 2]);
  return Buffer.concat([jpg.subarray(0, 2), cab, corpo, jpg.subarray(2)]);
}

test("PNG grande vira JPEG de até 1200 px, mantendo a proporção", () => {
  const original = png(1600, 800, ruido);
  const leve = deixarLeve(original)!;
  const d = decode(leve);
  assert.deepEqual([d.width, d.height], [1200, 600]);
  assert.ok(leve.length < original.length);
});

test("transparência vira branco, não preto", () => {
  const d = decode(deixarLeve(png(1500, 1500, (x, y) => [...ruido(x, y).slice(0, 3), 0]))!);
  perto(d.data[0], 255);
  perto(d.data[2], 255);
});

test("foto de celular (EXIF 6 e 8) sai em pé e do lado certo", () => {
  assert.equal(orientacaoExif(jpegComExif(6)), 6);
  const seis = decode(deixarLeve(jpegComExif(6))!);
  assert.ok(seis.height > seis.width);
  perto(seis.data[0], 255); // 6: a esquerda da foto vai pro topo → vermelho em cima
  const oito = decode(deixarLeve(jpegComExif(8))!);
  perto(oito.data[0], 0); // 8: a esquerda vai pra baixo → azul em cima
  perto(oito.data[2], 255);
});

test("formato desconhecido ou arquivo quebrado usa o original", () => {
  const webp = Buffer.from("RIFF....WEBPVP8 ");
  assert.equal(deixarLeve(webp), null);
  assert.equal(deixarLeve(png(1500, 1500, ruido).subarray(0, 500)), null);
  assert.deepEqual(prepararFoto(webp, "Foto.WEBP", "image/webp"), { bytes: webp, contentType: "image/webp", ext: "webp" });
});

test("foto que já é leve não é recomprimida pra maior", () => {
  const pequena = png(8, 8, () => [255, 255, 255, 255]);
  assert.equal(deixarLeve(pequena), null);
});
