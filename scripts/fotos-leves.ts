/**
 * Troca as fotos já cadastradas (peças 3D e banner) pelas versões leves.
 *
 *   npm run fotos-leves              → só mostra o que faria (baixa, não grava)
 *   npm run fotos-leves -- --aplicar → grava
 *
 * Sobe a versão leve AO LADO da original (`x.png` → `x-leve.jpg`) e só então troca a
 * URL no banco. As originais ficam: a loja Nuvemshop pode apontar pra elas. Pode rodar
 * de novo: o que já é `-leve.jpg` é pulado. As URLs antigas vão pra um arquivo de volta.
 */
import { createClient } from "@supabase/supabase-js";
import { writeFileSync } from "node:fs";
import { CACHE_LONGO, LADO_BANNER, LADO_FOTO, deixarLeve } from "../lib/fotoLeve";

const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;
if (!url || !serviceKey) throw new Error("Faltam NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY (use .env.local).");
const supabase = createClient(url, serviceKey, { auth: { persistSession: false } });
const aplicar = process.argv.includes("--aplicar");
const PREFIXO = `${url}/storage/v1/object/public/criativos/`;

const feitas = new Map<string, string>(); // a mesma foto pode ser capa e galeria
let antes = 0;
let depois = 0;
let falhas = 0;

async function trocar(u: string, lado: number): Promise<string> {
  if (!u.startsWith(PREFIXO) || /-leve\.jpg$/.test(u)) return u;
  const pronta = feitas.get(u);
  if (pronta) return pronta;
  const caminho = decodeURIComponent(u.slice(PREFIXO.length).split("?")[0]);
  const bucket = supabase.storage.from("criativos");
  const { data, error } = await bucket.download(caminho);
  if (error || !data) {
    falhas++;
    console.log(`FALHOU  ${caminho}: ${error?.message ?? "sem dados"}`);
    return u;
  }
  const original = Buffer.from(await data.arrayBuffer());
  const leve = deixarLeve(original, lado);
  if (!leve) {
    console.log(`pulada  ${caminho} (${Math.round(original.length / 1024)} KB)`);
    feitas.set(u, u);
    return u;
  }
  const destino = caminho.replace(/\.[a-z0-9]+$/i, "") + "-leve.jpg";
  if (aplicar) {
    const { error: upErr } = await bucket.upload(destino, leve, {
      contentType: "image/jpeg",
      cacheControl: CACHE_LONGO,
      upsert: true,
    });
    if (upErr) {
      falhas++;
      console.log(`FALHOU  ${destino}: ${upErr.message}`);
      return u;
    }
  }
  antes += original.length;
  depois += leve.length;
  console.log(`ok      ${caminho}: ${Math.round(original.length / 1024)} → ${Math.round(leve.length / 1024)} KB`);
  const nova = bucket.getPublicUrl(destino).data.publicUrl;
  feitas.set(u, nova);
  return nova;
}

async function main() {
  const { data: produtos, error } = await supabase
    .from("produtos")
    .select("id, imagem_url, fotos")
    .eq("proprio", true)
    .order("id")
    .limit(1000);
  if (error) throw new Error(`Não li os produtos: ${error.message}`);
  const { data: banners, error: bErr } = await supabase.from("banners").select("id, imagem_url").order("id");
  if (bErr) throw new Error(`Não li os banners: ${bErr.message}`);

  if (aplicar) {
    const volta = `fotos-leves-volta-${Date.now()}.json`;
    writeFileSync(volta, JSON.stringify({ produtos, banners }, null, 2));
    console.log(`URLs antigas guardadas em ${volta}\n`);
  }

  for (const p of produtos ?? []) {
    const capa = p.imagem_url ? await trocar(p.imagem_url, LADO_FOTO) : p.imagem_url;
    const antigas = (p.fotos as string[] | null) ?? [];
    const fotos: string[] = [];
    for (const f of antigas) fotos.push(await trocar(f, LADO_FOTO));
    const mudou = capa !== p.imagem_url || fotos.some((f, i) => f !== antigas[i]);
    if (aplicar && mudou) {
      const { error: e } = await supabase
        .from("produtos")
        .update({ imagem_url: capa, ...(antigas.length ? { fotos } : {}) })
        .eq("id", p.id);
      if (e) {
        falhas++;
        console.log(`FALHOU  produto ${p.id}: ${e.message}`);
      }
    }
  }
  for (const b of banners ?? []) {
    if (!b.imagem_url) continue;
    const nova = await trocar(b.imagem_url, LADO_BANNER);
    if (aplicar && nova !== b.imagem_url) {
      const { error: e } = await supabase.from("banners").update({ imagem_url: nova }).eq("id", b.id);
      if (e) {
        falhas++;
        console.log(`FALHOU  banner ${b.id}: ${e.message}`);
      }
    }
  }
  const mb = (n: number) => (n / 1e6).toFixed(1);
  console.log(`\n${aplicar ? "Gravado" : "Simulação (nada gravado)"}: ${mb(antes)} MB → ${mb(depois)} MB. Falhas: ${falhas}.`);
  if (falhas) process.exitCode = 1;
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exitCode = 1;
});
