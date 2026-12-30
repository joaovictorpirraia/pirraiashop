import { PNG } from "pngjs";
import { decode as decodeJpeg, encode as encodeJpeg } from "jpeg-js";

/**
 * Deixa a foto leve antes de guardar no Storage. PNG de 2 MB na vitrine estourou a
 * cota de tráfego do Supabase (15 GB em 17 dias, dez/2026) e derrubou a loja.
 *
 * Sai JPEG, não WebP: o Satori (criativos, story, OG) não embute WebP (ver imagem.ts).
 * JS puro, sem sharp: ele derrubava o build do EasyPanel.
 */
export const LADO_FOTO = 1200;
export const LADO_BANNER = 1920;
/** 1 ano. Só serve pra caminho que nunca é reescrito (os nossos levam timestamp). */
export const CACHE_LONGO = "31536000";

const QUALIDADE = 82;
const MAX_PIXELS = 30_000_000; // acima disso, decodificar em JS pesa demais no servidor

type Pixels = { data: Uint8Array; width: number; height: number };
export type FotoPronta = { bytes: Buffer; contentType: string; ext: string };

/** Orientação EXIF (1 a 8). O jpeg-js ignora, e foto de celular sairia deitada. */
export function orientacaoExif(b: Buffer): number {
  let p = 2;
  while (p + 4 < b.length && b[p] === 0xff) {
    const marca = b[p + 1];
    if (marca === 0xda) break;
    const tam = b.readUInt16BE(p + 2);
    if (marca === 0xe1 && b.toString("latin1", p + 4, p + 8) === "Exif") {
      const t = p + 10;
      if (t + 8 > b.length) return 1;
      const le = b.toString("latin1", t, t + 2) === "II";
      const u16 = (o: number) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
      const u32 = (o: number) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
      const ifd = t + u32(t + 4);
      if (ifd + 2 > b.length) return 1;
      const n = u16(ifd);
      for (let i = 0; i < n; i++) {
        const e = ifd + 2 + i * 12;
        if (e + 12 > b.length) return 1;
        if (u16(e) === 0x0112) return u16(e + 8);
      }
      return 1;
    }
    p += 2 + tam;
  }
  return 1;
}

/** Largura e altura lidas do cabeçalho, sem decodificar. null = formato que não tratamos. */
function dimensoes(b: Buffer): { w: number; h: number; tipo: "png" | "jpeg" } | null {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) {
    return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), tipo: "png" };
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let p = 2;
    while (p + 9 < b.length && b[p] === 0xff) {
      const m = b[p + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return { w: b.readUInt16BE(p + 7), h: b.readUInt16BE(p + 5), tipo: "jpeg" };
      }
      p += 2 + b.readUInt16BE(p + 2);
    }
  }
  return null;
}

/** Reduz pela média da área, com a transparência sobre fundo branco (JPEG não tem alfa). */
function reduzir(src: Pixels, maxLado: number): Pixels {
  const escala = Math.min(1, maxLado / Math.max(src.width, src.height));
  const w = Math.max(1, Math.round(src.width * escala));
  const h = Math.max(1, Math.round(src.height * escala));
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor((y * src.height) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * src.height) / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor((x * src.width) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * src.width) / w));
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * src.width + xx) * 4;
          const a = src.data[i + 3] / 255;
          const fundo = 255 * (1 - a);
          r += src.data[i] * a + fundo;
          g += src.data[i + 1] * a + fundo;
          b += src.data[i + 2] * a + fundo;
          n++;
        }
      }
      const o = (y * w + x) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = 255;
    }
  }
  return { data: out, width: w, height: h };
}

/** Gira conforme o EXIF. Só as rotações de câmera (3, 6 e 8); espelhadas não ocorrem. */
function girar(src: Pixels, orientacao: number): Pixels {
  if (![3, 6, 8].includes(orientacao)) return src;
  const { width: w, height: h } = src;
  const deitada = orientacao !== 3;
  const W = deitada ? h : w;
  const H = deitada ? w : h;
  const out = new Uint8Array(W * H * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const X = orientacao === 3 ? w - 1 - x : orientacao === 6 ? h - 1 - y : y;
      const Y = orientacao === 3 ? h - 1 - y : orientacao === 6 ? x : w - 1 - x;
      const i = (y * w + x) * 4;
      const o = (Y * W + X) * 4;
      for (let c = 0; c < 4; c++) out[o + c] = src.data[i + c];
    }
  }
  return { data: out, width: W, height: H };
}

/**
 * JPEG de até `maxLado` px. Devolve null quando não dá pra melhorar (formato que não
 * tratamos, arquivo inválido, grande demais ou já menor que o resultado): quem chama
 * usa o original. Nunca lança.
 */
export function deixarLeve(bytes: Buffer, maxLado = LADO_FOTO): Buffer | null {
  try {
    const dim = dimensoes(bytes);
    if (!dim || dim.w * dim.h > MAX_PIXELS) return null;
    const src: Pixels =
      dim.tipo === "png" ? PNG.sync.read(bytes) : decodeJpeg(bytes, { useTArray: true, formatAsRGBA: true });
    const pequena = reduzir(src, maxLado);
    const pronta = dim.tipo === "jpeg" ? girar(pequena, orientacaoExif(bytes)) : pequena;
    const saida = Buffer.from(
      encodeJpeg({ data: Buffer.from(pronta.data), width: pronta.width, height: pronta.height }, QUALIDADE).data,
    );
    return saida.length < bytes.length ? saida : null;
  } catch {
    return null;
  }
}

/** O que subir pro Storage: a versão leve, ou o original quando não há ganho. */
export function prepararFoto(bytes: Buffer, nome: string, contentType: string, maxLado = LADO_FOTO): FotoPronta {
  const leve = deixarLeve(bytes, maxLado);
  if (leve) return { bytes: leve, contentType: "image/jpeg", ext: "jpg" };
  const ext = (nome.split(".").pop() || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "") || "jpg";
  return { bytes, contentType, ext };
}
