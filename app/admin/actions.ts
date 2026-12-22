"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { supabaseAdmin } from "@/lib/supabase";
import { slugify } from "@/lib/slug";
import { reordenarVitrine } from "@/lib/ranking";
import { pontuarPendentes, classificarCategoria, categorizarProdutos } from "@/lib/curadoria";
import { gerarConteudo, salvarRascunho, gerarLegenda3D as gerarLegenda3DIA, type ProdutoParaConteudo } from "@/lib/conteudo";
import { publicarCarrossel as publicarCarrosselIG, publicarCarrosselVideo, publicarReel, publicarFotoFeed, instagramConfigurado, credsPirraia3d } from "@/lib/instagram";
import { inserirRascunhoCarrossel, montarRascunhoAuto, curarProdutosParaVitrine } from "@/lib/carrossel";
import { rodarLoopDiario } from "@/lib/loop";
import { postarStoryAuto } from "@/lib/stories";
import { buscarItens } from "@/lib/mercadolivre";
import { ingerirItensML, ingerirOfertas, ingerirItensAli } from "@/lib/ingest";
import { ShopeeAffiliate, paraProduto } from "@/lib/shopee";
import { AliexpressAfiliado, idProdutoAli, paraProdutoAli } from "@/lib/aliexpress";
import { processarVideoProduto, gerarVideoTikTok, gerarVideoReel } from "@/lib/video";
import { atualizarPrecosShopee } from "@/lib/precos";
import { urlAutorizacao, accessTokenValido, enviarInbox } from "@/lib/tiktok";
import { cookies } from "next/headers";
import { randomUUID } from "node:crypto";

/** Instancia o cliente da AliExpress a partir do env; null se faltar credencial. */
function aliClient(): AliexpressAfiliado | null {
  const appKey = process.env.ALIEXPRESS_APP_KEY;
  const appSecret = process.env.ALIEXPRESS_APP_SECRET;
  if (!appKey || !appSecret) return null;
  return new AliexpressAfiliado({
    appKey,
    appSecret,
    trackingId: process.env.ALIEXPRESS_TRACKING_ID,
  });
}

function revalidar() {
  revalidatePath("/admin");
  revalidatePath("/admin/instagram"); // rascunhos/capa mudam com as actions do carrossel
  revalidatePath("/"); // a home muda quando um produto entra/sai da vitrine
}

/**
 * Pré-gera o banner OG (foto grande pro WhatsApp) e guarda no Storage, pra o
 * primeiro compartilhamento já vir com a imagem. Fire-and-forget (não trava o
 * Curar); no Node persistente do EasyPanel a chamada completa.
 */
function aquecerBanner(slug: string) {
  const base = process.env.NEXT_PUBLIC_SITE_URL || "https://pirraiashop.com.br";
  void fetch(`${base}/api/og/${encodeURIComponent(slug)}`, { cache: "no-store" }).catch(() => {});
}

/**
 * Importa ofertas da Shopee por palavra-chave pra fila (status 'novo') via Open API.
 * O offerLink já vem como link de afiliado e pré-preenche o Curar. Gated em
 * SHOPEE_APP_ID/SECRET. Volta pro /admin com ?shopee=<gravadas> (ou ?shopee_erro).
 */
export async function importarShopee(formData: FormData) {
  const q = String(formData.get("q") ?? "").trim();
  if (!q) redirect("/admin?shopee_erro=vazio");

  const appId = process.env.SHOPEE_APP_ID;
  const secret = process.env.SHOPEE_SECRET;
  if (!appId || !secret) {
    redirect("/admin?shopee_erro=" + encodeURIComponent("SHOPEE_APP_ID/SECRET ausentes no servidor"));
  }

  const supabase = supabaseAdmin();
  const inicio = Date.now();
  let destino: string;
  try {
    const shopee = new ShopeeAffiliate({ appId: appId!, secret: secret! });
    const pg = await shopee.buscarOfertas({ keyword: q, limit: 50, page: 1 });
    const res = await ingerirOfertas(supabase, pg.nodes);
    await supabase.from("execucoes").insert({
      job: "ingest_shopee",
      ok: res.erros === 0,
      itens: res.gravadas,
      detalhe: { q, origem: "admin", ...res },
      duracao_ms: Date.now() - inicio,
    });
    destino =
      res.erros > 0
        ? `/admin?shopee_erro=${encodeURIComponent(res.detalhe ?? "1")}`
        : `/admin?shopee=${res.gravadas}`;
  } catch (e) {
    const msg = (e as Error).message;
    await supabase.from("execucoes").insert({
      job: "ingest_shopee",
      ok: false,
      itens: 0,
      detalhe: { q, origem: "admin", erro: msg },
      duracao_ms: Date.now() - inicio,
    });
    destino = `/admin?shopee_erro=${encodeURIComponent(msg)}`;
  }

  revalidar();
  redirect(destino);
}

/**
 * Importa itens do Mercado Livre por palavra-chave pra fila de curadoria (status
 * 'novo'). O link de afiliado entra depois, manual, na hora de curar. Requer a
 * migration 002_mercadolivre.sql aplicada. Volta pro /admin com ?ml=<gravadas>
 * (ou ?ml_erro=1) pra dar um retorno visível.
 */
export async function importarML(formData: FormData) {
  const q = String(formData.get("q") ?? "").trim();
  if (!q) redirect("/admin?ml_erro=vazio");

  const supabase = supabaseAdmin();
  const inicio = Date.now();
  let destino: string;
  try {
    const itens = await buscarItens({ q, limit: 50 });
    const res = await ingerirItensML(supabase, itens);
    await supabase.from("execucoes").insert({
      job: "ingest_ml",
      ok: res.erros === 0,
      itens: res.gravadas,
      detalhe: { q, origem: "admin", ...res },
      duracao_ms: Date.now() - inicio,
    });
    destino =
      res.erros > 0
        ? `/admin?ml_erro=${encodeURIComponent(res.detalhe ?? "1")}`
        : `/admin?ml=${res.gravadas}`;
  } catch (e) {
    const msg = (e as Error).message;
    await supabase.from("execucoes").insert({
      job: "ingest_ml",
      ok: false,
      itens: 0,
      detalhe: { q, origem: "admin", erro: msg },
      duracao_ms: Date.now() - inicio,
    });
    destino = `/admin?ml_erro=${encodeURIComponent(msg)}`;
  }

  revalidar();
  redirect(destino); // fora do try: o NEXT_REDIRECT não é engolido pelo catch
}

/**
 * Importa produtos da AliExpress por palavra-chave pra fila de curadoria ('novo').
 * Com ALIEXPRESS_TRACKING_ID definido, o promotion_link já vem e pré-preenche o
 * Curar. Gated em ALIEXPRESS_APP_KEY/SECRET. Requer a migration 008 aplicada.
 * Volta pro /admin com ?ali=<gravadas> (ou ?ali_erro).
 */
export async function importarAliexpress(formData: FormData) {
  const q = String(formData.get("q") ?? "").trim();
  if (!q) redirect("/admin?ali_erro=vazio");

  const ali = aliClient();
  if (!ali) {
    redirect("/admin?ali_erro=" + encodeURIComponent("ALIEXPRESS_APP_KEY/SECRET ausentes no servidor"));
  }

  const supabase = supabaseAdmin();
  const inicio = Date.now();
  let destino: string;
  try {
    const itens = await ali!.buscarProdutos({ keywords: q, pageSize: 50 });
    const res = await ingerirItensAli(supabase, itens);
    await supabase.from("execucoes").insert({
      job: "ingest_aliexpress",
      ok: res.erros === 0,
      itens: res.gravadas,
      detalhe: { q, origem: "admin", ...res },
      duracao_ms: Date.now() - inicio,
    });
    destino =
      res.erros > 0
        ? `/admin?ali_erro=${encodeURIComponent(res.detalhe ?? "1")}`
        : `/admin?ali=${res.gravadas}`;
  } catch (e) {
    const msg = (e as Error).message;
    await supabase.from("execucoes").insert({
      job: "ingest_aliexpress",
      ok: false,
      itens: 0,
      detalhe: { q, origem: "admin", erro: msg },
      duracao_ms: Date.now() - inicio,
    });
    destino = `/admin?ali_erro=${encodeURIComponent(msg)}`;
  }

  revalidar();
  redirect(destino);
}

/**
 * Classifica em lote os produtos da fila que estão sem categoria (IA). Cria
 * categorias novas quando nenhuma existente serve. Botão "Categorizar fila".
 */
export async function categorizarFila() {
  const supabase = supabaseAdmin();
  const inicio = Date.now();
  try {
    // processa a fila inteira em lotes (categorizarProdutos faz até 80 por vez)
    let classificados = 0;
    const novas = new Set<string>();
    for (let i = 0; i < 8; i++) {
      const res = await categorizarProdutos(supabase);
      classificados += res.classificados;
      res.novas.forEach((n) => novas.add(n));
      if (res.classificados === 0) break;
    }
    await supabase.from("execucoes").insert({
      job: "categorizar_fila",
      ok: true,
      itens: classificados,
      detalhe: { classificados, novas: [...novas] },
      duracao_ms: Date.now() - inicio,
    });
  } catch (e) {
    await supabase.from("execucoes").insert({
      job: "categorizar_fila",
      ok: false,
      itens: 0,
      detalhe: { erro: (e as Error).message },
      duracao_ms: Date.now() - inicio,
    });
  }
  revalidar();
  redirect("/admin?ver=fila");
}

/** Reordena a vitrine por performance (cliques) + potencial (score_ia). */
export async function reordenarPorPerformance() {
  await reordenarVitrine(supabaseAdmin());
  revalidar();
}

/** Pontua com IA os produtos da vitrine (curado/publicado) que ainda não têm score. */
export async function pontuarVitrine() {
  const supabase = supabaseAdmin();
  const inicio = Date.now();
  try {
    const res = await pontuarPendentes(supabase, ["curado", "publicado"]);
    await supabase.from("execucoes").insert({
      job: "pontuar_vitrine",
      ok: true,
      itens: res.gravados,
      detalhe: res,
      duracao_ms: Date.now() - inicio,
    });
  } catch (e) {
    await supabase.from("execucoes").insert({
      job: "pontuar_vitrine",
      ok: false,
      itens: 0,
      detalhe: { erro: (e as Error).message },
      duracao_ms: Date.now() - inicio,
    });
  }
  revalidar();
}

/**
 * Captura um produto vindo do bookmarklet (página aberta no navegador do dono).
 * COM link de afiliado (ex.: meli.la do "Compartilhar" do ML): classifica a
 * categoria com IA e vai DIRETO pra vitrine (curado + link). SEM link: cai na
 * fila como 'novo' pra curar depois. Dedup por (origem,item_id,shop_id).
 */
export async function capturarProduto(dados: {
  titulo?: string;
  preco?: number;
  preco_antigo?: number | null;
  imagem_url?: string;
  url_produto?: string;
  categoria?: string | null;
  loja_nome?: string | null;
  origem?: string;
  short_url?: string;
}): Promise<{ ok: boolean; id?: number; titulo?: string; curado?: boolean; erro?: string }> {
  const titulo = String(dados.titulo ?? "").trim();
  const imagemUrl = String(dados.imagem_url ?? "").trim();
  const preco = Number(dados.preco);
  if (!titulo || !imagemUrl || !Number.isFinite(preco) || preco <= 0) {
    return { ok: false, erro: "faltou título, imagem ou preço válido" };
  }

  // link de afiliado capturado (ex.: meli.la da janela "Compartilhar" do ML) — opcional
  const linkBruto = String(dados.short_url ?? "").trim();
  const linkAfiliado = /^https?:\/\//i.test(linkBruto) ? linkBruto : null;

  const url = String(dados.url_produto ?? "").trim();
  // detecta a fonte pela origem enviada ou pelo host da URL
  const ehML = dados.origem === "mercadolivre" || /mercadoli(vre|bre)\.com/i.test(url);
  let origem = "shopee";
  let shopId = 0;
  let itemId = Date.now();
  if (ehML) {
    // ML: id do produto/catálogo (MLB\d+) da URL, pra dedup. Sem shop_id → 0.
    origem = "mercadolivre";
    const m = url.match(/MLB-?(\d+)/i);
    itemId = m ? Number(m[1]) : Date.now();
  } else {
    // Shopee: shopid/itemid em várias formas de URL.
    const m =
      url.match(/-i\.(\d+)\.(\d+)/) ||
      url.match(/\/product\/(\d+)\/(\d+)/) ||
      url.match(/\/(\d{6,})\/(\d{6,})(?:[/?#]|$)/);
    shopId = m ? Number(m[1]) : 0;
    itemId = m ? Number(m[2]) : Date.now();
  }

  const precoAntigo =
    dados.preco_antigo != null && Number(dados.preco_antigo) > preco
      ? Number(dados.preco_antigo)
      : null;
  const desconto = precoAntigo ? Math.round((1 - preco / precoAntigo) * 100) : null;

  const supabase = supabaseAdmin();
  const temLink = !!linkAfiliado;

  // com link → classifica categoria (IA) pra ir pronta pra vitrine; sem link, fila
  let categoria = dados.categoria?.trim() || null;
  if (temLink && !categoria) {
    const { data: cats } = await supabase
      .from("categorias")
      .select("nome")
      .order("ordem", { ascending: true });
    categoria = await classificarCategoria(
      titulo,
      (cats ?? []).map((c) => c.nome as string),
    );
  }

  const row: Record<string, unknown> = {
    origem,
    item_id: itemId,
    shop_id: shopId,
    titulo,
    categoria,
    preco,
    preco_antigo: precoAntigo,
    desconto_pct: desconto,
    imagem_url: imagemUrl,
    url_produto: url || null,
    loja_nome: dados.loja_nome?.trim() || null,
  };
  if (linkAfiliado) row.link_afiliado = linkAfiliado;

  // com link → cura direto ('curado'); sem link → sem status (default 'novo', fila)
  const { data: prod, error } = await supabase
    .from("produtos")
    .upsert(temLink ? { ...row, status: "curado" } : { ...row }, {
      onConflict: "origem,item_id,shop_id",
    })
    .select("id")
    .single();

  if (error || !prod) {
    console.error("[admin] capturar produto:", error?.message);
    return { ok: false, erro: error?.message ?? "falha ao gravar" };
  }

  // com link → cria o link de afiliado (se ainda não tiver ativo) → vai pra vitrine
  if (temLink) {
    const { data: linkAtivo } = await supabase
      .from("links")
      .select("id")
      .eq("produto_id", prod.id)
      .eq("ativo", true)
      .maybeSingle();
    if (!linkAtivo) {
      let slug = slugify(titulo).slice(0, 60) || `produto-${prod.id}`;
      const raiz = slug;
      for (let i = 2; i < 60; i++) {
        const { data: existe } = await supabase
          .from("links")
          .select("id")
          .eq("slug", slug)
          .maybeSingle();
        if (!existe) break;
        slug = `${raiz}-${i}`;
      }
      const { data: ult } = await supabase
        .from("links")
        .select("ordem")
        .order("ordem", { ascending: false })
        .limit(1)
        .maybeSingle();
      await supabase.from("links").insert({
        produto_id: prod.id,
        slug,
        short_url: linkAfiliado!,
        ativo: true,
        ordem: (ult?.ordem ?? -1) + 1,
      });
      aquecerBanner(slug);
    }
  }

  revalidar();
  return { ok: true, id: prod.id, titulo, curado: temLink };
}

/**
 * Importa UM produto da Shopee pelo link → direto pra vitrine, curado.
 * Pega os dados pela Open API (por itemId), usa o offerLink como link de afiliado,
 * classifica a categoria com IA (nossa taxonomia) e cria produto 'curado' + link.
 * Volta com ?imp=<titulo> ou ?imp_erro=<msg>.
 */
export async function importarPorLink(formData: FormData) {
  const url = String(formData.get("url") ?? "").trim();
  // ML bloqueia o servidor → não dá por link colado; manda pro bookmarklet
  if (/mercadoli(vre|bre)\.com|meli\.la/i.test(url)) {
    redirect(
      "/admin?imp_erro=" +
        encodeURIComponent(
          'Pra Mercado Livre use o bookmarklet "Pirraia ML" (com o Compartilhar aberto) — o ML bloqueia o servidor, então não dá por link colado.',
        ),
    );
  }

  // Amazon: não tem API pra afiliado novo (PA-API exige 3 vendas) e a página bloqueia
  // scraping. Então joga pro + Produto com o link (do SiteStripe) já preenchido —
  // o dono completa título/preço/foto na mão.
  if (/amazon\.|amzn\.to|amzn\.eu|a\.co\//i.test(url)) {
    redirect("/admin/novo?link=" + encodeURIComponent(url));
  }

  // AliExpress: resolve o produto pela API de afiliado (detalhe + gera link se preciso)
  if (/aliexpress\.|a\.aliexpress|s\.click\.aliexpress|aliexpress-media/i.test(url)) {
    return importarLinkAliexpress(url);
  }

  const m =
    url.match(/-i\.(\d+)\.(\d+)/) ||
    url.match(/\/product\/(\d+)\/(\d+)/) ||
    url.match(/\/(\d{6,})\/(\d{6,})(?:[/?#]|$)/);
  if (!m) redirect("/admin?imp_erro=" + encodeURIComponent("Link de produto inválido"));

  const appId = process.env.SHOPEE_APP_ID;
  const secret = process.env.SHOPEE_SECRET;
  if (!appId || !secret) {
    redirect("/admin?imp_erro=" + encodeURIComponent("Shopee não configurada no servidor"));
  }

  const itemId = Number(m![2]);
  const supabase = supabaseAdmin();
  const inicio = Date.now();
  let destino: string;
  try {
    const shopee = new ShopeeAffiliate({ appId: appId!, secret: secret! });
    const pg = await shopee.buscarOfertas({ itemId, limit: 1 });
    const oferta = pg.nodes[0];
    if (!oferta) {
      throw new Error("produto não encontrado na Open API (pode não estar no programa de afiliado)");
    }

    const titulo = await curarLinhaDireta(supabase, paraProduto(oferta));

    await supabase.from("execucoes").insert({
      job: "importar_link",
      ok: true,
      itens: 1,
      detalhe: { itemId, titulo },
      duracao_ms: Date.now() - inicio,
    });
    destino = "/admin?imp=" + encodeURIComponent(titulo);
  } catch (e) {
    const msg = (e as Error).message;
    await supabase.from("execucoes").insert({
      job: "importar_link",
      ok: false,
      itens: 0,
      detalhe: { itemId, erro: msg },
      duracao_ms: Date.now() - inicio,
    });
    destino = "/admin?imp_erro=" + encodeURIComponent(msg);
  }

  revalidar();
  redirect(destino);
}

/**
 * Importa um produto da AliExpress a partir do link colado: pega o detalhe pela API
 * de afiliado e, se o item ainda não trouxe promotion_link, gera um com o tracking_id.
 * Cai direto na vitrine ('curado'). Short link (s.click.aliexpress) é resolvido
 * seguindo o redirect pra extrair o product_id.
 */
async function importarLinkAliexpress(url: string) {
  const ali = aliClient();
  if (!ali) {
    redirect("/admin?imp_erro=" + encodeURIComponent("AliExpress não configurada no servidor"));
  }

  const supabase = supabaseAdmin();
  const inicio = Date.now();
  let destino: string;
  let itemId = 0;
  try {
    // extrai o id; se for short link sem id, segue o redirect pra achar a URL final
    let id = idProdutoAli(url);
    if (!id) {
      try {
        const r = await fetch(url, { redirect: "follow" });
        id = idProdutoAli(r.url);
      } catch {
        /* segue e falha com mensagem clara abaixo */
      }
    }
    if (!id) {
      throw new Error("não achei o id do produto no link — cole o link completo do item (…/item/<id>.html)");
    }
    itemId = id;

    // detalharProdutos já gera o link de afiliado real por produto (via link.generate)
    const [produto] = await ali!.detalharProdutos([id]);
    if (!produto) {
      throw new Error("produto não encontrado na API de afiliado (pode estar fora do programa)");
    }

    const titulo = await curarLinhaDireta(supabase, paraProdutoAli(produto));

    await supabase.from("execucoes").insert({
      job: "importar_link",
      ok: true,
      itens: 1,
      detalhe: { origem: "aliexpress", itemId, titulo },
      duracao_ms: Date.now() - inicio,
    });
    destino = "/admin?imp=" + encodeURIComponent(titulo);
  } catch (e) {
    const msg = (e as Error).message;
    await supabase.from("execucoes").insert({
      job: "importar_link",
      ok: false,
      itens: 0,
      detalhe: { origem: "aliexpress", itemId, erro: msg },
      duracao_ms: Date.now() - inicio,
    });
    destino = "/admin?imp_erro=" + encodeURIComponent(msg);
  }

  revalidar();
  redirect(destino);
}

/**
 * Cura uma linha normalizada direto pra vitrine: classifica a categoria com IA,
 * faz upsert como 'curado' e cria o link de afiliado (com slug único) se ainda não
 * houver um ativo. Pré-aquece o banner OG. Devolve o título. Compartilhado pelos
 * importadores por link (Shopee/AliExpress) — mesma taxonomia, mesmo fluxo.
 */
async function curarLinhaDireta(
  supabase: ReturnType<typeof supabaseAdmin>,
  linha: { titulo: string; link_afiliado: string | null; url_produto: string } & Record<string, unknown>,
): Promise<string> {
  const { data: cats } = await supabase
    .from("categorias")
    .select("nome")
    .order("ordem", { ascending: true });
  const categoria = await classificarCategoria(
    linha.titulo,
    (cats ?? []).map((c) => c.nome as string),
  );

  const { status: _status, ...resto } = linha;
  const { data: prod, error: e1 } = await supabase
    .from("produtos")
    .upsert(
      { ...resto, categoria: categoria ?? null, status: "curado" },
      { onConflict: "origem,item_id,shop_id" },
    )
    .select("id")
    .single();
  if (e1 || !prod) throw new Error(e1?.message ?? "falha ao gravar o produto");

  const shortUrl = linha.link_afiliado || linha.url_produto;
  const { data: linkAtivo } = await supabase
    .from("links")
    .select("id")
    .eq("produto_id", prod.id)
    .eq("ativo", true)
    .maybeSingle();
  if (!linkAtivo && shortUrl) {
    let slug = slugify(linha.titulo).slice(0, 60) || `produto-${prod.id}`;
    const raiz = slug;
    for (let i = 2; i < 60; i++) {
      const { data: existe } = await supabase
        .from("links")
        .select("id")
        .eq("slug", slug)
        .maybeSingle();
      if (!existe) break;
      slug = `${raiz}-${i}`;
    }
    const { data: ult } = await supabase
      .from("links")
      .select("ordem")
      .order("ordem", { ascending: false })
      .limit(1)
      .maybeSingle();
    await supabase.from("links").insert({
      produto_id: prod.id,
      slug,
      short_url: shortUrl,
      ativo: true,
      ordem: (ult?.ordem ?? -1) + 1,
    });
    aquecerBanner(slug);
  }

  return linha.titulo;
}

/**
 * Adiciona um produto manualmente já na vitrine (fase manual, antes da ingestão).
 * Cria o produto como 'curado' + o link de afiliado num passo. Redireciona pro
 * /admin no fim; se algum campo obrigatório faltar, volta pro form com ?erro=1.
 */
export async function adicionarProduto(formData: FormData) {
  const titulo = String(formData.get("titulo") ?? "").trim();
  const imagemUrl = String(formData.get("imagem_url") ?? "").trim();
  const preco = Number(formData.get("preco"));
  const precoAntigoRaw = String(formData.get("preco_antigo") ?? "").trim();
  const precoAntigo = precoAntigoRaw ? Number(precoAntigoRaw) : null;
  const categoria = String(formData.get("categoria") ?? "").trim() || null;
  const loja = String(formData.get("loja_nome") ?? "").trim() || null;
  const shortUrl = String(formData.get("short_url") ?? "").trim();
  const slugBase = slugify(String(formData.get("slug") ?? "") || titulo);

  const invalido =
    !titulo ||
    !imagemUrl ||
    !Number.isFinite(preco) ||
    preco <= 0 ||
    !shortUrl ||
    !/^https?:\/\//i.test(shortUrl);
  if (invalido) redirect("/admin/novo?erro=1");

  const supabase = supabaseAdmin();

  const desconto =
    precoAntigo && precoAntigo > preco
      ? Math.round((1 - preco / precoAntigo) * 100)
      : null;

  const { data: prod, error: e1 } = await supabase
    .from("produtos")
    .insert({
      origem: "manual",
      item_id: Date.now(),
      titulo,
      categoria,
      preco,
      preco_antigo: precoAntigo,
      desconto_pct: desconto,
      imagem_url: imagemUrl,
      loja_nome: loja,
      status: "curado",
    })
    .select("id")
    .single();
  if (e1 || !prod) {
    console.error("[admin] adicionar produto:", e1?.message);
    redirect("/admin/novo?erro=1");
  }

  // slug único
  let slug = slugBase || `produto-${prod.id}`;
  const raiz = slug;
  for (let i = 2; i < 60; i++) {
    const { data: existe } = await supabase
      .from("links")
      .select("id")
      .eq("slug", slug)
      .maybeSingle();
    if (!existe) break;
    slug = `${raiz}-${i}`;
  }
  const { data: ult } = await supabase
    .from("links")
    .select("ordem")
    .order("ordem", { ascending: false })
    .limit(1)
    .maybeSingle();
  const ordem = (ult?.ordem ?? -1) + 1;

  await supabase.from("links").insert({
    produto_id: prod.id,
    slug,
    short_url: shortUrl,
    ativo: true,
    ordem,
  });

  revalidar();
  redirect("/admin");
}

/** Edita um produto da vitrine (produto + link) num passo. */
export async function editarProduto(formData: FormData) {
  const produtoId = Number(formData.get("produtoId"));
  const linkId = Number(formData.get("linkId"));
  const titulo = String(formData.get("titulo") ?? "").trim();
  const imagemUrl = String(formData.get("imagem_url") ?? "").trim();
  const preco = Number(formData.get("preco"));
  const precoAntigoRaw = String(formData.get("preco_antigo") ?? "").trim();
  const precoAntigo = precoAntigoRaw ? Number(precoAntigoRaw) : null;
  const categoria = String(formData.get("categoria") ?? "").trim() || null;
  const loja = String(formData.get("loja_nome") ?? "").trim() || null;
  const shortUrl = String(formData.get("short_url") ?? "").trim();
  const slugBase = slugify(String(formData.get("slug") ?? "") || titulo);

  const invalido =
    !produtoId ||
    !linkId ||
    !titulo ||
    !imagemUrl ||
    !Number.isFinite(preco) ||
    preco <= 0 ||
    !shortUrl ||
    !/^https?:\/\//i.test(shortUrl);
  if (invalido) redirect(`/admin/editar/${produtoId}?erro=1`);

  const supabase = supabaseAdmin();
  const desconto =
    precoAntigo && precoAntigo > preco
      ? Math.round((1 - preco / precoAntigo) * 100)
      : null;

  await supabase
    .from("produtos")
    .update({
      titulo,
      categoria,
      preco,
      preco_antigo: precoAntigo,
      desconto_pct: desconto,
      imagem_url: imagemUrl,
      loja_nome: loja,
    })
    .eq("id", produtoId);

  // slug único, excluindo o próprio link
  let slug = slugBase || `produto-${produtoId}`;
  const raiz = slug;
  for (let i = 2; i < 60; i++) {
    const { data: existe } = await supabase
      .from("links")
      .select("id")
      .eq("slug", slug)
      .neq("id", linkId)
      .maybeSingle();
    if (!existe) break;
    slug = `${raiz}-${i}`;
  }
  await supabase.from("links").update({ slug, short_url: shortUrl }).eq("id", linkId);

  revalidar();
  redirect("/admin");
}

/**
 * Cura um produto 'novo': cria o link de afiliado (com o short_url colado
 * manualmente, já que a Shopee Open API ainda não gera shortlink) e marca
 * o produto como 'curado' — aí ele passa a aparecer na vitrine.
 */
export async function curarProduto(formData: FormData) {
  const produtoId = Number(formData.get("produtoId"));
  const shortUrl = String(formData.get("shortUrl") ?? "").trim();
  const slugBase = slugify(String(formData.get("slug") ?? ""));
  const categoria = String(formData.get("categoria") ?? "").trim();

  if (!produtoId || !shortUrl || !/^https?:\/\//i.test(shortUrl)) return;

  const supabase = supabaseAdmin();

  // slug único: se já existir, sufixa -2, -3...
  let slug = slugBase || `produto-${produtoId}`;
  const raiz = slug;
  for (let i = 2; i < 60; i++) {
    const { data: existe } = await supabase
      .from("links")
      .select("id")
      .eq("slug", slug)
      .maybeSingle();
    if (!existe) break;
    slug = `${raiz}-${i}`;
  }

  // ordem = fim da fila (max + 1)
  const { data: ult } = await supabase
    .from("links")
    .select("ordem")
    .order("ordem", { ascending: false })
    .limit(1)
    .maybeSingle();
  const ordem = (ult?.ordem ?? -1) + 1;

  const { error } = await supabase.from("links").insert({
    produto_id: produtoId,
    slug,
    short_url: shortUrl,
    ativo: true,
    ordem,
  });
  if (error) {
    console.error("[admin] curar (link):", error.message);
    return;
  }

  // marca curado e grava a categoria escolhida (se veio) num passo só
  const patch: { status: string; categoria?: string } = { status: "curado" };
  if (categoria) patch.categoria = categoria;
  await supabase.from("produtos").update(patch).eq("id", produtoId);
  revalidar();
  aquecerBanner(slug);
}

/**
 * Limpa os produtos de exemplo do seed inicial (some da vitrine e da fila).
 * Marcador seguro: `url_produto` de placeholder `https://shopee.com.br/produto-<n>`
 * — os produtos reais cadastrados pelo `+ Produto` têm url_produto nula, então
 * não batem no filtro. Descarte reversível (status 'descartado' + link inativo),
 * não apaga de vez.
 */
const MARCADOR_EXEMPLO = "https://shopee.com.br/produto-%";

export async function limparExemplos() {
  const supabase = supabaseAdmin();
  const { data: exemplos } = await supabase
    .from("produtos")
    .select("id")
    .like("url_produto", MARCADOR_EXEMPLO)
    .neq("status", "descartado");
  const ids = (exemplos ?? []).map((p) => p.id);
  if (ids.length === 0) return;

  // desativa os links (some da vitrine) e descarta os produtos (some da fila)
  await supabase.from("links").update({ ativo: false }).in("produto_id", ids);
  await supabase.from("produtos").update({ status: "descartado" }).in("id", ids);
  revalidar();
}

/** Descarta um produto da fila (não volta a aparecer). */
export async function descartarProduto(formData: FormData) {
  const produtoId = Number(formData.get("produtoId"));
  if (!produtoId) return;
  await supabaseAdmin()
    .from("produtos")
    .update({ status: "descartado" })
    .eq("id", produtoId);
  revalidar();
}

/**
 * Limpa a fila inteira de uma vez: todos os 'novo' viram 'descartado'. Reversível,
 * igual ao descarte individual — não apaga do banco. Acionada pelo botão "Limpar
 * fila" (com passo de confirmação na tela). Volta pro /admin com a contagem.
 */
export async function limparFila() {
  const supabase = supabaseAdmin();
  const { data } = await supabase
    .from("produtos")
    .update({ status: "descartado" })
    .eq("status", "novo")
    .select("id");
  revalidar();
  redirect(`/admin?ver=fila&fila_limpa=${data?.length ?? 0}`);
}

/** Liga/desliga o destaque de um item da vitrine. */
export async function alternarDestaque(formData: FormData) {
  const linkId = Number(formData.get("linkId"));
  const destaque = formData.get("destaque") === "true";
  if (!linkId) return;
  await supabaseAdmin().from("links").update({ destaque }).eq("id", linkId);
  revalidar();
}

/**
 * Move um item pra cima/baixo na vitrine.
 *
 * Ordena os links EXATAMENTE como a view `vitrine` mostra (destaque desc, ordem asc,
 * score_ia desc) — senão o "vizinho" que o mover troca não é o vizinho da tela (os
 * destaque e não-destaque ficam intercalados por `ordem`, e a troca cai no item
 * errado → parece que a seta não funciona). Depois de trocar as posições, renumera
 * o `ordem` de todos em sequência: fica à prova de empate e o `ordem` passa a bater
 * com a ordem exibida.
 */
export async function moverLink(formData: FormData) {
  const linkId = Number(formData.get("linkId"));
  const direcao = String(formData.get("direcao"));
  if (!linkId) return;

  const supabase = supabaseAdmin();
  const { data } = await supabase
    .from("links")
    .select("id, ordem, destaque, produtos(score_ia)")
    .eq("ativo", true);
  if (!data) return;

  const scoreDe = (l: { produtos: unknown }): number => {
    const p = l.produtos as { score_ia: number | null } | { score_ia: number | null }[] | null;
    const s = Array.isArray(p) ? p[0]?.score_ia : p?.score_ia;
    return s ?? -1;
  };

  const links = [...data].sort((a, b) => {
    if (a.destaque !== b.destaque) return a.destaque ? -1 : 1;
    if ((a.ordem ?? 0) !== (b.ordem ?? 0)) return (a.ordem ?? 0) - (b.ordem ?? 0);
    return scoreDe(b) - scoreDe(a);
  });

  const idx = links.findIndex((l) => l.id === linkId);
  if (idx < 0) return;
  const alvo = direcao === "cima" ? idx - 1 : idx + 1;
  if (alvo < 0 || alvo >= links.length) return;

  [links[idx], links[alvo]] = [links[alvo], links[idx]];

  // renumera todos em sequência (só grava quem mudou)
  await Promise.all(
    links.map((l, i) =>
      (l.ordem ?? -1) === i ? null : supabase.from("links").update({ ordem: i }).eq("id", l.id),
    ),
  );
  revalidar();
}

/** Tira o item da vitrine: desativa o link e descarta o produto. */
export async function removerDaVitrine(formData: FormData) {
  const linkId = Number(formData.get("linkId"));
  const produtoId = Number(formData.get("produtoId"));
  if (!linkId) return;

  const supabase = supabaseAdmin();
  await supabase.from("links").update({ ativo: false }).eq("id", linkId);
  if (produtoId) {
    await supabase.from("produtos").update({ status: "descartado" }).eq("id", produtoId);
  }
  revalidar();
}

/**
 * Pausa/reativa um item da vitrine. Pausado sai da vitrine pública (a view filtra
 * pausado=false) mas o link segue ativo, então continua no admin pra reativar.
 * É pra "sem estoque / volta depois" — diferente do descarte, que tira de vez.
 */
export async function alternarPausa(formData: FormData) {
  const linkId = Number(formData.get("linkId"));
  const pausar = formData.get("pausar") === "true";
  if (!linkId) return;
  await supabaseAdmin().from("links").update({ pausado: pausar }).eq("id", linkId);
  revalidar();
}

/**
 * Gera (ou reusa) a legenda + hashtags de um produto pro feed do Instagram, pro
 * botão "Copiar legenda" do card. Reusa um post existente do canal feed se houver
 * (economiza chamada); senão gera com a IA e salva como rascunho (fica em
 * /admin/conteudo também). Chamada por um client component, devolve o texto.
 */
export async function gerarLegendaProduto(
  produtoId: number,
): Promise<{ ok: true; legenda: string; hashtags: string[] } | { ok: false; erro: string }> {
  if (!produtoId) return { ok: false, erro: "produto inválido" };
  const supabase = supabaseAdmin();

  // já existe um post do feed pra esse produto? reusa a legenda/hashtags
  const { data: existente } = await supabase
    .from("posts")
    .select("legenda, hashtags")
    .eq("produto_id", produtoId)
    .eq("canal", "instagram_feed")
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (existente?.legenda) {
    return {
      ok: true,
      legenda: existente.legenda as string,
      hashtags: (existente.hashtags as string[]) ?? [],
    };
  }

  const { data: p } = await supabase
    .from("produtos")
    .select("id, titulo, categoria, preco, preco_antigo, desconto_pct, loja_nome, angulo_ia, tags_ia")
    .eq("id", produtoId)
    .maybeSingle();
  if (!p) return { ok: false, erro: "produto não encontrado" };

  try {
    const conteudo = await gerarConteudo(p as ProdutoParaConteudo, "instagram_feed");
    if (!conteudo) return { ok: false, erro: "a IA não devolveu conteúdo" };
    const { data: link } = await supabase
      .from("links")
      .select("id")
      .eq("produto_id", produtoId)
      .eq("ativo", true)
      .maybeSingle();
    await salvarRascunho(supabase, {
      produtoId,
      linkId: link?.id ?? null,
      canal: "instagram_feed",
      conteudo,
    });
    revalidar();
    return { ok: true, legenda: conteudo.legenda, hashtags: conteudo.hashtags };
  } catch (e) {
    return { ok: false, erro: (e as Error).message };
  }
}

/**
 * Monta um rascunho de carrossel "achados do dia": recebe os produtos marcados
 * (2 a 10), gera a legenda + hashtags com a IA e grava em `carrosseis` como
 * rascunho. O dono revisa e publica depois. Volta pro /admin/instagram.
 */
export async function montarCarrossel(formData: FormData) {
  const ids = formData
    .getAll("produtoIds")
    .map((v) => Number(v))
    .filter((n) => Number.isFinite(n) && n > 0);

  if (ids.length < 2) redirect("/admin/instagram?erro=" + encodeURIComponent("marca de 2 a 9 produtos"));
  if (ids.length > 9) redirect("/admin/instagram?erro=" + encodeURIComponent("máximo de 9 produtos (a capa é o 1º slide, total 10)"));

  const supabase = supabaseAdmin();
  try {
    const { data: prods } = await supabase
      .from("produtos")
      .select("id, titulo, preco, desconto_pct")
      .in("id", ids);
    // preserva a ordem que o dono marcou
    const ordenados = ids
      .map((id) => (prods ?? []).find((p) => p.id === id))
      .filter((p): p is NonNullable<typeof p> => Boolean(p));
    if (ordenados.length < 2) throw new Error("produtos não encontrados");

    await inserirRascunhoCarrossel(supabase, ordenados);
  } catch (e) {
    redirect("/admin/instagram?erro=" + encodeURIComponent((e as Error).message));
  }

  revalidar();
  redirect("/admin/instagram?ok=montado");
}

/**
 * Monta um rascunho de carrossel de VÍDEO com os produtos marcados que já têm vídeo
 * processado. A capa continua sendo imagem (gancho + fundo); os slides são os vídeos.
 * A publicação (tipo='video') usa publicarCarrosselVideo.
 */
export async function montarCarrosselVideo(formData: FormData) {
  const ids = formData
    .getAll("produtoIds")
    .map((v) => Number(v))
    .filter((n) => Number.isFinite(n) && n > 0);

  if (ids.length < 2) redirect("/admin/instagram?erro=" + encodeURIComponent("marca de 2 a 9 produtos com vídeo"));
  if (ids.length > 9) redirect("/admin/instagram?erro=" + encodeURIComponent("máximo de 9 vídeos (a capa é o 1º slide, total 10)"));

  const supabase = supabaseAdmin();
  try {
    const { data: prods } = await supabase
      .from("produtos")
      .select("id, titulo, preco, desconto_pct, video_url")
      .in("id", ids);
    // preserva a ordem marcada e SÓ entra quem tem vídeo pronto
    const ordenados = ids
      .map((id) => (prods ?? []).find((p) => p.id === id))
      .filter((p): p is NonNullable<typeof p> => Boolean(p?.video_url));
    if (ordenados.length < 2) throw new Error("marca ao menos 2 produtos que já tenham vídeo pronto");
    await inserirRascunhoCarrossel(supabase, ordenados, "video");
  } catch (e) {
    redirect("/admin/instagram?erro=" + encodeURIComponent((e as Error).message));
  }

  revalidar();
  redirect("/admin/instagram?ok=montado");
}

/**
 * Monta um rascunho de carrossel AUTOMÁTICO: a IA escolhe os produtos do dia
 * (temático, sem repetir os postados nos últimos 14 dias), gera capa + legenda e
 * deixa o rascunho pronto pra revisar/publicar. Botão "Montar automático" e o cron.
 */
export async function montarCarrosselAuto() {
  const supabase = supabaseAdmin();
  const inicio = Date.now();
  let destino: string;
  try {
    const res = await montarRascunhoAuto(supabase, 12);
    await supabase.from("execucoes").insert({
      job: "montar_carrossel_auto",
      ok: true,
      itens: res.n,
      detalhe: { origem: "admin", ...res },
      duracao_ms: Date.now() - inicio,
    });
    destino = "/admin/instagram?ok=montado";
  } catch (e) {
    const msg = (e as Error).message;
    await supabase.from("execucoes").insert({
      job: "montar_carrossel_auto",
      ok: false,
      itens: 0,
      detalhe: { origem: "admin", erro: msg },
      duracao_ms: Date.now() - inicio,
    });
    destino = "/admin/instagram?erro=" + encodeURIComponent(msg);
  }
  revalidar();
  redirect(destino);
}

/**
 * Roda o loop do dia: importa produtos Shopee do tema da vez, monta o rascunho de
 * carrossel com os melhores e faz a faxina dos expirados. Botão no /admin/instagram
 * e a rota de cron. Os produtos só entram na vitrine quando o carrossel é publicado.
 */
export async function rodarLoopDoDia(formData?: FormData) {
  // tema escolhido no seletor (custom tem prioridade); vazio = rodízio do dia
  const custom = String(formData?.get("tema_custom") ?? "").trim();
  const sel = String(formData?.get("tema") ?? "").trim();
  const keyword = custom || sel || undefined;

  const supabase = supabaseAdmin();
  const inicio = Date.now();
  let destino: string;
  try {
    const res = await rodarLoopDiario(supabase, 12, keyword);
    await supabase.from("execucoes").insert({
      job: "loop_diario",
      ok: true,
      itens: res.importados,
      detalhe: { origem: "admin", ...res },
      duracao_ms: Date.now() - inicio,
    });
    destino = `/admin/instagram?ok=montado&tema=${encodeURIComponent(res.tema)}`;
  } catch (e) {
    const msg = (e as Error).message;
    await supabase.from("execucoes").insert({
      job: "loop_diario",
      ok: false,
      itens: 0,
      detalhe: { origem: "admin", erro: msg },
      duracao_ms: Date.now() - inicio,
    });
    destino = "/admin/instagram?erro=" + encodeURIComponent(msg);
  }
  revalidar();
  redirect(destino);
}

/**
 * Publica um rascunho de carrossel no Instagram. Gera (aquece) os criativos de
 * cada produto no Storage, monta as URLs JPEG diretas e chama a Graph API. Usa a
 * legenda (possivelmente editada) do formulário. Marca publicado/erro no registro.
 */
export async function publicarCarrossel(formData: FormData) {
  const id = Number(formData.get("carrosselId"));
  const legendaEditada = String(formData.get("legenda") ?? "").trim();
  const ganchoEditado = String(formData.get("gancho") ?? "").trim();
  if (!id) redirect("/admin/instagram?erro=" + encodeURIComponent("carrossel inválido"));

  const supabase = supabaseAdmin();
  try {
    const { data: c } = await supabase
      .from("carrosseis")
      .select("id, produto_ids, legenda, gancho, status, tipo")
      .eq("id", id)
      .maybeSingle();
    if (!c) throw new Error("carrossel não encontrado");
    if (c.status === "publicado") throw new Error("esse carrossel já foi publicado");

    const todos = (c.produto_ids as number[]) ?? [];
    if (todos.length < 2) throw new Error("carrossel precisa de pelo menos 2 produtos");
    // o Instagram aceita 10 slides: capa + até 9 produtos. Se o rascunho tem mais
    // (o dono não removeu), publica os 9 primeiros.
    const ids = todos.slice(0, 9);

    const base = process.env.NEXT_PUBLIC_SITE_URL || "https://pirraiashop.com.br";
    const supaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    if (!supaUrl) throw new Error("NEXT_PUBLIC_SUPABASE_URL ausente no servidor");

    // aplica gancho/legenda editados ANTES de aquecer a capa (a capa lê o gancho do banco)
    const gancho = ganchoEditado || (c.gancho as string) || "";
    const caption = legendaEditada || (c.legenda as string) || "";
    await supabase.from("carrosseis").update({ gancho, legenda: caption }).eq("id", id);

    // Confere que o objeto EXISTE no Storage e é imagem de verdade — é o que o IG
    // vai buscar. Storage devolve JSON de "não encontrado" quando o criativo falhou;
    // mandar isso pro IG dá "Only photo or video can be accepted as media type".
    const imagemOk = async (url: string): Promise<boolean> => {
      try {
        const r = await fetch(url, { cache: "no-store" });
        const ct = r.headers.get("content-type") ?? "";
        const len = Number(r.headers.get("content-length") ?? "0");
        return r.ok && ct.startsWith("image/") && len > 1000;
      } catch {
        return false;
      }
    };
    // aquece a rota (gera + sobe no Storage) e valida; 2 tentativas p/ vencer soluço
    const garantirImagem = async (rota: string, obj: string): Promise<boolean> => {
      for (let i = 0; i < 2; i++) {
        await fetch(rota, { redirect: "manual", cache: "no-store" }).catch(() => {});
        if (await imagemOk(obj)) return true;
      }
      return false;
    };

    // CAPA (imagem com gancho + fundo) — comum aos dois tipos de carrossel
    const capaObj = `${supaUrl}/storage/v1/object/public/criativos/capa-${id}.jpg`;
    if (!(await garantirImagem(`${base}/api/capa/${id}`, capaObj))) {
      throw new Error("não consegui gerar a capa do carrossel — tenta publicar de novo");
    }

    let mediaId: string;

    if (c.tipo === "video") {
      // CARROSSEL DE VÍDEO: capa (imagem) + os vídeos já processados dos produtos
      const { data: prods } = await supabase.from("produtos").select("id, video_url").in("id", ids);
      const comVideo = ids
        .map((pid) => (prods ?? []).find((p) => p.id === pid))
        .filter((p): p is { id: number; video_url: string } => Boolean(p?.video_url));
      if (comVideo.length < 1) {
        throw new Error("nenhum produto marcado tem vídeo pronto — sobe os vídeos em /admin/videos");
      }
      await curarProdutosParaVitrine(supabase, comVideo.map((p) => p.id), 15);
      const r = await publicarCarrosselVideo({
        capaUrl: capaObj,
        videoUrls: comVideo.map((p) => p.video_url),
        caption,
      });
      mediaId = r.id;
    } else {
      // CARROSSEL DE IMAGEM: capa + criativos (gerados) de cada produto
      const imageUrls: string[] = [capaObj];
      const idsOk: number[] = [];
      const falhos: number[] = [];
      for (const pid of ids) {
        const obj = `${supaUrl}/storage/v1/object/public/criativos/${pid}.jpg`;
        if (await garantirImagem(`${base}/api/criativo/${pid}`, obj)) {
          imageUrls.push(obj);
          idsOk.push(pid);
        } else {
          falhos.push(pid);
        }
      }
      // o IG precisa de 2 a 10 slides; com a capa, exijo capa + pelo menos 2 produtos
      if (imageUrls.length < 3) {
        throw new Error(
          `poucas imagens válidas (capa + ${imageUrls.length - 1} produto(s)). Falharam: ${falhos.join(", ") || "—"}. Tenta de novo.`,
        );
      }
      // cura pra vitrine (validade 15 dias) SÓ os que entraram no post. Idempotente.
      await curarProdutosParaVitrine(supabase, idsOk, 15);
      const r = await publicarCarrosselIG({ imageUrls, caption });
      mediaId = r.id;
    }

    await supabase
      .from("carrosseis")
      .update({ status: "publicado", ig_media_id: mediaId, erro: null, publicado_em: new Date().toISOString() })
      .eq("id", id);
  } catch (e) {
    const msg = (e as Error).message;
    await supabase.from("carrosseis").update({ status: "erro", erro: msg }).eq("id", id);
    redirect("/admin/instagram?erro=" + encodeURIComponent(msg));
  }

  revalidar();
  redirect("/admin/instagram?ok=publicado");
}

/** Salva o gancho editado do carrossel (pra a prévia da capa atualizar). */
export async function atualizarGancho(formData: FormData) {
  const carrosselId = Number(formData.get("carrosselId"));
  const gancho = String(formData.get("gancho") ?? "").trim();
  if (!carrosselId) return;
  await supabaseAdmin().from("carrosseis").update({ gancho }).eq("id", carrosselId);
  revalidar();
  redirect("/admin/instagram");
}

/** Remove UM produto de um rascunho de carrossel (o dono tira o que não gostou). */
export async function removerDoCarrossel(formData: FormData) {
  const carrosselId = Number(formData.get("carrosselId"));
  const produtoId = Number(formData.get("produtoId"));
  if (!carrosselId || !produtoId) return;
  const supabase = supabaseAdmin();
  const { data: c } = await supabase
    .from("carrosseis")
    .select("produto_ids")
    .eq("id", carrosselId)
    .maybeSingle();
  if (!c) return;
  const novos = ((c.produto_ids as number[]) ?? []).filter((pid) => pid !== produtoId);
  await supabase.from("carrosseis").update({ produto_ids: novos }).eq("id", carrosselId);
  revalidar();
  redirect("/admin/instagram");
}

/**
 * TESTE: pega um produto AliExpress com vídeo e tenta publicar como Reel (vídeo cru,
 * sem re-encodar). Serve pra descobrir se o IG aceita o formato do vídeo do Ali.
 */
export async function postarReelTeste() {
  const supabase = supabaseAdmin();
  const inicio = Date.now();
  let destino: string;
  try {
    if (!instagramConfigurado()) throw new Error("Instagram não configurado no servidor");
    const { data: p } = await supabase
      .from("produtos")
      .select("id, titulo, video_url")
      .eq("origem", "aliexpress")
      .not("video_url", "is", null)
      .order("visto_em", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!p?.video_url) {
      throw new Error("nenhum produto AliExpress com vídeo na base — importe um do Ali (por palavra/link) primeiro");
    }
    const caption = `${p.titulo}\n\n🔗 tá no link da bio — é só pesquisar o nome!\n\n#achadinhos #aliexpress #achadinhosdaliexpress`;
    const { id: mediaId } = await publicarReel({ videoUrl: p.video_url as string, caption });
    await supabase.from("execucoes").insert({
      job: "reel_teste",
      ok: true,
      itens: 1,
      detalhe: { produto: p.id, mediaId },
      duracao_ms: Date.now() - inicio,
    });
    destino = "/admin/instagram?ok=reel";
  } catch (e) {
    const msg = (e as Error).message;
    await supabase.from("execucoes").insert({
      job: "reel_teste",
      ok: false,
      itens: 0,
      detalhe: { erro: msg },
      duracao_ms: Date.now() - inicio,
    });
    destino = "/admin/instagram?erro=" + encodeURIComponent(msg);
  }
  revalidar();
  redirect(destino);
}

/** Posta 1 story agora (teste manual do fluxo automático). */
export async function postarStoryAgora() {
  const supabase = supabaseAdmin();
  const inicio = Date.now();
  let destino: string;
  try {
    const res = await postarStoryAuto(supabase, 1);
    await supabase.from("execucoes").insert({
      job: "story_auto",
      ok: res.erros === 0,
      itens: res.postados,
      detalhe: { origem: "admin", ...res },
      duracao_ms: Date.now() - inicio,
    });
    destino =
      res.postados > 0
        ? "/admin/instagram?ok=story"
        : "/admin/instagram?erro=" + encodeURIComponent(String(res.detalhe[0]?.erro ?? "nada pra postar"));
  } catch (e) {
    destino = "/admin/instagram?erro=" + encodeURIComponent((e as Error).message);
  }
  revalidar();
  redirect(destino);
}

/** Descarta um rascunho de carrossel (apaga o registro). */
export async function descartarCarrossel(formData: FormData) {
  const id = Number(formData.get("carrosselId"));
  if (!id) return;
  await supabaseAdmin().from("carrosseis").delete().eq("id", id);
  revalidar();
  redirect("/admin/instagram");
}

/**
 * Gera uma URL ASSINADA pro browser subir o vídeo cru DIRETO no Supabase Storage
 * (sem passar pelo proxy do EasyPanel, que corta upload grande). Server action —
 * roda no /admin, protegido pelo Basic Auth. Devolve {path, token} pro cliente.
 */
export async function assinarUploadVideo(
  produtoId: number,
  carimbo: string,
): Promise<{ ok: boolean; path?: string; token?: string; erro?: string }> {
  if (!produtoId) return { ok: false, erro: "produto inválido" };
  try {
    const supabase = supabaseAdmin();
    const path = `raw/${produtoId}-${carimbo}.upload`;
    const { data, error } = await supabase.storage.from("videos").createSignedUploadUrl(path);
    if (error || !data) throw new Error(error?.message ?? "falha ao assinar upload");
    return { ok: true, path: data.path, token: data.token };
  } catch (e) {
    return { ok: false, erro: (e as Error).message };
  }
}

/**
 * Processa (ffmpeg: 4:5 + texto queimado) o vídeo cru que o browser acabou de subir
 * e grava produtos.video_url. Server action protegida pelo admin. Devolve a URL final.
 */
export async function processarVideoUpload(
  produtoId: number,
  path: string,
): Promise<{ ok: boolean; video_url?: string; erro?: string }> {
  if (!produtoId || !path) return { ok: false, erro: "id/path ausentes" };
  try {
    const supabase = supabaseAdmin();
    const videoUrl = await processarVideoProduto(supabase, produtoId, path);
    revalidatePath("/admin/videos");
    return { ok: true, video_url: videoUrl };
  } catch (e) {
    return { ok: false, erro: (e as Error).message };
  }
}

/** Remove o vídeo de um produto (apaga do Storage e zera video_url). */
export async function removerVideoProduto(formData: FormData) {
  const id = Number(formData.get("produtoId"));
  if (!id) return;
  const supabase = supabaseAdmin();
  await supabase.storage.from("videos").remove([`prod-${id}.mp4`]).catch(() => {});
  await supabase.from("produtos").update({ video_url: null }).eq("id", id);
  revalidatePath("/admin/videos");
}

/**
 * Inicia o OAuth do TikTok: gera um state (anti-CSRF), guarda num cookie e manda o
 * dono pra tela de autorização do TikTok. Server action (roda no /admin, protegido).
 */
export async function conectarTikTok() {
  const state = randomUUID();
  cookies().set("tiktok_oauth_state", state, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: 600,
  });
  redirect(urlAutorizacao(state));
}

/** Desconecta o TikTok (apaga o token guardado). */
export async function desconectarTikTok() {
  await supabaseAdmin().from("tiktok_auth").delete().neq("id", 0);
  revalidatePath("/admin/videos");
  redirect("/admin/videos?tiktok=desconectado");
}

/**
 * Envia o vídeo (já processado) de um produto pro RASCUNHO do TikTok da conta
 * conectada. O dono finaliza/publica no app do TikTok. Renova o token se preciso.
 */
/** Gera a prévia 9:16 do TikTok com o texto digitado (sem enviar). */
export async function previewTikTok(formData: FormData) {
  const id = Number(formData.get("produtoId"));
  const texto = String(formData.get("texto") ?? "").trim();
  if (!id) redirect("/admin/videos?tiktok_erro=" + encodeURIComponent("produto inválido"));
  try {
    await gerarVideoTikTok(supabaseAdmin(), id, texto);
  } catch (e) {
    redirect("/admin/videos?tiktok_erro=" + encodeURIComponent((e as Error).message));
  }
  revalidatePath("/admin/videos");
  redirect(`/admin/videos?tiktok_preview=${id}`);
}

/**
 * Gera o vídeo 9:16 com o TEXTO digitado (preço do TikTok, etc.) e envia pro
 * RASCUNHO do TikTok. O dono finaliza/publica no app. Renova o token se preciso.
 */
export async function enviarVideoTikTok(formData: FormData) {
  const id = Number(formData.get("produtoId"));
  const texto = String(formData.get("texto") ?? "").trim();
  if (!id) redirect("/admin/videos?tiktok_erro=" + encodeURIComponent("produto inválido"));

  const supabase = supabaseAdmin();
  try {
    const token = await accessTokenValido(supabase);
    if (!token) throw new Error("conecta o TikTok primeiro");

    // gera o 9:16 com o texto do dono e envia ESSE (não o 4:5 do Instagram)
    const videoUrl = await gerarVideoTikTok(supabase, id, texto);
    const resp = await fetch(videoUrl, { cache: "no-store" });
    if (!resp.ok) throw new Error("não consegui baixar o vídeo gerado");
    const bytes = Buffer.from(await resp.arrayBuffer());

    await enviarInbox(token, bytes);
    await supabase.from("produtos").update({ tiktok_enviado_em: new Date().toISOString() }).eq("id", id);
  } catch (e) {
    redirect("/admin/videos?tiktok_erro=" + encodeURIComponent((e as Error).message));
  }

  revalidatePath("/admin/videos");
  redirect("/admin/videos?tiktok=enviado");
}

/**
 * Envia EM LOTE pro rascunho do TikTok todos os produtos que já têm o 9:16 pronto
 * (video_tiktok_url) e ainda não foram enviados. Cap de 6 por vez (limite de 6
 * init/min por token do TikTok). Cada um respeita o texto que já foi gerado na prévia.
 */
export async function enviarTodosTikTok() {
  const supabase = supabaseAdmin();
  let enviados = 0;
  try {
    const token = await accessTokenValido(supabase);
    if (!token) throw new Error("conecta o TikTok primeiro");

    const { data } = await supabase
      .from("produtos")
      .select("id, video_tiktok_url")
      .not("video_tiktok_url", "is", null)
      .is("tiktok_enviado_em", null)
      .limit(6);

    for (const p of data ?? []) {
      if (!p.video_tiktok_url) continue;
      try {
        const resp = await fetch(p.video_tiktok_url as string, { cache: "no-store" });
        if (!resp.ok) continue;
        const bytes = Buffer.from(await resp.arrayBuffer());
        await enviarInbox(token, bytes);
        await supabase.from("produtos").update({ tiktok_enviado_em: new Date().toISOString() }).eq("id", p.id);
        enviados++;
      } catch {
        /* pula o que falhar; segue o lote */
      }
    }
  } catch (e) {
    redirect("/admin/videos?tiktok_erro=" + encodeURIComponent((e as Error).message));
  }

  revalidatePath("/admin/videos");
  redirect(`/admin/videos?tiktok=lote_${enviados}`);
}

/**
 * Gera a legenda estilo TikTok pro produto (a API de rascunho não deixa pré-preencher,
 * então a gente gera e o dono copia+cola no app). Guarda em produtos.legenda_tiktok.
 */
export async function gerarLegendaTikTok(formData: FormData) {
  const id = Number(formData.get("produtoId"));
  if (!id) redirect("/admin/videos?tiktok_erro=" + encodeURIComponent("produto inválido"));

  const supabase = supabaseAdmin();
  try {
    const { data: p } = await supabase
      .from("produtos")
      .select("id, titulo, categoria, preco, preco_antigo, desconto_pct, loja_nome, angulo_ia, tags_ia")
      .eq("id", id)
      .maybeSingle();
    if (!p) throw new Error("produto não encontrado");

    const c = await gerarConteudo(p as ProdutoParaConteudo, "tiktok");
    if (!c) throw new Error("a IA não devolveu a legenda");
    // rede de segurança: fora hashtag da marca (o dono não quer pirraia/pirraiashop no TikTok)
    const tags = (c.hashtags ?? [])
      .map((h) => String(h).replace(/^#/, "").trim())
      .filter((h) => h && !/pirraia/i.test(h))
      .slice(0, 8)
      .map((h) => `#${h}`)
      .join(" ");
    const legenda = [c.legenda.trim(), tags].filter(Boolean).join("\n\n");

    await supabase.from("produtos").update({ legenda_tiktok: legenda }).eq("id", id);
  } catch (e) {
    redirect("/admin/videos?tiktok_erro=" + encodeURIComponent((e as Error).message));
  }

  revalidatePath("/admin/videos");
  redirect(`/admin/videos?tiktok_legenda=${id}`);
}

/** Gera a prévia 9:16 do Reel (nome + preço Shopee + link na bio), sem postar. */
export async function previewReel(formData: FormData) {
  const id = Number(formData.get("produtoId"));
  if (!id) redirect("/admin/videos?reel_erro=" + encodeURIComponent("produto inválido"));
  try {
    await gerarVideoReel(supabaseAdmin(), id);
  } catch (e) {
    redirect("/admin/videos?reel_erro=" + encodeURIComponent((e as Error).message));
  }
  revalidatePath("/admin/videos");
  redirect(`/admin/videos?reel_preview=${id}`);
}

/**
 * Posta um REEL no Instagram (vídeo 9:16 do produto) com legenda automática e cura o
 * produto na vitrine (pra o "link na bio" achar pelo nome). ATENÇÃO: Reel vai PÚBLICO
 * na hora (não é rascunho). Renova nada — usa IG_USER_ID/TOKEN.
 */
export async function postarReel(formData: FormData) {
  const id = Number(formData.get("produtoId"));
  if (!id) redirect("/admin/videos?reel_erro=" + encodeURIComponent("produto inválido"));

  const supabase = supabaseAdmin();
  try {
    if (!instagramConfigurado()) throw new Error("Instagram não configurado no servidor");

    // vídeo 9:16 do Reel
    const videoUrl = await gerarVideoReel(supabase, id);

    // legenda (IA, canal feed) + hashtags
    const { data: p } = await supabase
      .from("produtos")
      .select("id, titulo, categoria, preco, preco_antigo, desconto_pct, loja_nome, angulo_ia, tags_ia")
      .eq("id", id)
      .maybeSingle();
    if (!p) throw new Error("produto não encontrado");
    let caption = "";
    try {
      const c = await gerarConteudo(p as ProdutoParaConteudo, "instagram_feed");
      if (c) {
        const tags = (c.hashtags ?? []).slice(0, 10).map((h) => `#${String(h).replace(/^#/, "")}`).join(" ");
        caption = [c.legenda.trim(), tags].filter(Boolean).join("\n\n");
      }
    } catch {
      /* legenda é opcional — se a IA falhar, posta sem */
    }

    // cura pra vitrine (15 dias) pra o link na bio achar pelo nome quando o Reel sair
    await curarProdutosParaVitrine(supabase, [id], 15);

    await publicarReel({ videoUrl, caption });
  } catch (e) {
    redirect("/admin/videos?reel_erro=" + encodeURIComponent((e as Error).message));
  }

  revalidatePath("/admin/videos");
  redirect("/admin/videos?reel=postado");
}

/**
 * Verifica e atualiza os preços dos produtos SHOPEE da vitrine pela API de afiliado
 * (por item_id). Processa 40 por vez (os mais antigos primeiro); roda de novo pra
 * cobrir o resto. Botão "Verificar preços" na Vitrine.
 */
export async function verificarPrecos() {
  const supabase = supabaseAdmin();
  const inicio = Date.now();
  let destino: string;
  try {
    const res = await atualizarPrecosShopee(supabase, 40);
    await supabase.from("execucoes").insert({
      job: "precos_shopee",
      ok: true,
      itens: res.atualizados,
      detalhe: {
        origem: "admin",
        verificados: res.verificados,
        atualizados: res.atualizados,
        naoEncontrados: res.naoEncontrados,
        totalShopee: res.totalShopee,
        mudancas: res.mudancas.slice(0, 30),
      },
      duracao_ms: Date.now() - inicio,
    });
    destino = `/admin?ver=vitrine&precos=${res.verificados}_${res.atualizados}_${res.totalShopee}`;
  } catch (e) {
    destino = `/admin?ver=vitrine&precos_erro=${encodeURIComponent((e as Error).message)}`;
  }
  revalidar();
  redirect(destino);
}

/** Extrai o item_id de um link Shopee (URL direta) ou resolve o short link seguindo o redirect. */
async function resolverItemIdShopee(link: string): Promise<number | null> {
  const pega = (u: string) =>
    u.match(/-i\.(\d+)\.(\d+)/) || u.match(/\/product\/(\d+)\/(\d+)/) || u.match(/\/(\d{6,})\/(\d{6,})(?:[/?#]|$)/);
  let m = pega(link);
  if (m) return Number(m[2]);
  // short link (s.shopee...) → segue o redirect pra achar o item na URL final
  try {
    const r = await fetch(link, { redirect: "follow", headers: { "user-agent": "Mozilla/5.0" } });
    m = pega(r.url);
    if (m) return Number(m[2]);
  } catch {
    /* redirect bloqueado */
  }
  return null;
}

/**
 * Importa EM MASSA vários links Shopee (um por linha) direto pra vitrine, via API de
 * afiliado (por item_id → título/preço/imagem + link de afiliado rastreável). Reusa a
 * mesma curadoria direta do "importar por link". Depois é só rodar o baixador de vídeo.
 */
export async function importarLinksEmMassa(formData: FormData) {
  const raw = String(formData.get("links") ?? "");
  const links = raw
    .split(/[\n\r]+/)
    .map((s) => s.trim())
    .filter((s) => /shopee\.com|s\.shopee/i.test(s));
  if (!links.length) {
    redirect("/admin?imp_erro=" + encodeURIComponent("cole ao menos um link da Shopee (um por linha)"));
  }

  const appId = process.env.SHOPEE_APP_ID;
  const secret = process.env.SHOPEE_SECRET;
  if (!appId || !secret) {
    redirect("/admin?imp_erro=" + encodeURIComponent("Shopee não configurada no servidor"));
  }

  const supabase = supabaseAdmin();
  const shopee = new ShopeeAffiliate({ appId: appId!, secret: secret! });
  const inicio = Date.now();
  let importados = 0;
  let falhas = 0;

  for (const link of links.slice(0, 60)) {
    try {
      const itemId = await resolverItemIdShopee(link);
      if (!itemId) {
        falhas++;
        continue;
      }
      const pg = await shopee.buscarOfertas({ itemId, limit: 1 });
      const oferta = pg.nodes[0];
      if (!oferta) {
        falhas++;
        continue;
      }
      await curarLinhaDireta(supabase, paraProduto(oferta));
      importados++;
    } catch {
      falhas++;
    }
    await new Promise((r) => setTimeout(r, 200)); // throttle (rate limit Shopee)
  }

  await supabase.from("execucoes").insert({
    job: "importar_massa",
    ok: true,
    itens: importados,
    detalhe: { origem: "admin", total: links.length, importados, falhas },
    duracao_ms: Date.now() - inicio,
  });
  revalidar();
  redirect(`/admin?ver=vitrine&massa=${importados}_${falhas}`);
}

/**
 * Processa em lote os vídeos que o script subiu (raw-{id}.mp4, video_raw_em setado)
 * e ainda não têm o 4:5 pronto (video_url null). Gera o 4:5 (com texto) de cada um.
 * 8 por vez (ffmpeg é pesado); roda de novo pra cobrir o resto.
 */
export async function processarVideosPendentes() {
  const supabase = supabaseAdmin();
  let processados = 0;
  let erros = 0;
  try {
    const { data: pend } = await supabase
      .from("produtos")
      .select("id")
      .not("video_raw_em", "is", null)
      .is("video_url", null)
      .order("video_raw_em", { ascending: true })
      .limit(8);
    for (const p of pend ?? []) {
      try {
        await processarVideoProduto(supabase, p.id as number, `raw-${p.id}.mp4`);
        processados++;
      } catch {
        erros++;
      }
    }
  } catch (e) {
    redirect("/admin/videos?video_erro=" + encodeURIComponent((e as Error).message));
  }
  revalidatePath("/admin/videos");
  redirect(`/admin/videos?processados=${processados}_${erros}`);
}

/** Número do WhatsApp pro botão "Comprar" dos produtos 3D (env com fallback). */
function whatsappNumero(): string {
  return (process.env.WHATSAPP_NUMERO || "5581992274919").replace(/\D/g, "");
}

/**
 * Arquivos do campo "foto" (1 ou mais), sem os vazios. Duck-typing em vez de
 * `instanceof File`: File não é global no Node 18 (EasyPanel), e referenciar o
 * construtor lá derruba o server action com ReferenceError.
 */
function fotosDoForm(formData: FormData) {
  return formData.getAll("foto").flatMap((f) => (typeof f !== "string" && f.size > 0 ? [f] : []));
}

/**
 * Sobe as fotos pro bucket criativos em `{prefixo}-{i}.{ext}` e devolve as URLs na
 * ordem recebida. Pula (não derruba) o que não é imagem, passa de 8 MB ou falha.
 */
async function enviarFotos3D(arquivos: ReturnType<typeof fotosDoForm>, prefixo: string): Promise<string[]> {
  const supabase = supabaseAdmin();
  const enviadas = await Promise.all(
    arquivos.map(async (foto, i): Promise<string | null> => {
      if (!foto.type.startsWith("image/") || foto.size > 8 * 1024 * 1024) return null;
      const ext = (foto.name.split(".").pop() || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "") || "jpg";
      const caminho = `${prefixo}-${i}.${ext}`;
      const bytes = Buffer.from(await foto.arrayBuffer());
      const { error } = await supabase.storage
        .from("criativos")
        .upload(caminho, bytes, { contentType: foto.type, upsert: true });
      if (error) {
        console.error("[admin] upload foto 3D:", error.message);
        return null;
      }
      return supabase.storage.from("criativos").getPublicUrl(caminho).data.publicUrl;
    }),
  );
  return enviadas.filter((u): u is string => u !== null);
}

/**
 * Cadastra um produto PRÓPRIO (3D impresso pelo dono) na vitrine /3d. Sem link de
 * afiliado: o "short_url" é o link do WhatsApp com a mensagem de encomenda pronta.
 * proprio=true separa da vitrine de achadinhos. O clique passa pelo /r/{slug}
 * (conta clique + dispara pixel Lead) e cai no WhatsApp.
 */
export async function adicionarProduto3D(formData: FormData) {
  const titulo = String(formData.get("titulo") ?? "").trim();
  const preco = Number(formData.get("preco"));
  const descricao = String(formData.get("descricao") ?? "").trim() || null;
  const slugBase = slugify(String(formData.get("slug") ?? "") || titulo);

  const supabase = supabaseAdmin();

  if (!titulo || !Number.isFinite(preco) || preco <= 0) redirect("/admin/3d?erro=1");

  // fotos do PC têm prioridade: a 1ª que subir vira a capa e as outras vão pra
  // galeria. Sem foto do PC, a capa é a URL colada (ex.: vinda do MakerWorld).
  let imagemUrl = String(formData.get("imagem_url") ?? "").trim();
  let galeria: string[] = [];
  const arquivos = fotosDoForm(formData);
  const urls = await enviarFotos3D(arquivos, `3d/${Date.now()}-${slugBase || "peca"}`);
  const falhas = arquivos.length - urls.length;
  if (arquivos.length > 0) {
    if (urls.length === 0) redirect(`/admin/3d?erro=1&falhas=${falhas}`);
    [imagemUrl, ...galeria] = urls;
  }
  if (!/^https?:\/\//i.test(imagemUrl)) redirect("/admin/3d?erro=1");

  const { data: prod, error: e1 } = await supabase
    .from("produtos")
    .insert({
      origem: "proprio",
      item_id: Date.now(),
      titulo,
      categoria: "3D",
      preco,
      imagem_url: imagemUrl,
      // só manda a coluna quando tem extra; sem isso fica o default do banco
      ...(galeria.length > 0 ? { fotos: galeria } : {}),
      descricao,
      proprio: true,
      status: "curado",
    })
    .select("id")
    .single();
  if (e1 || !prod) {
    console.error("[admin] adicionar 3D:", e1?.message);
    redirect("/admin/3d?erro=1");
  }

  // slug único
  let slug = slugBase || `produto-3d-${prod.id}`;
  const raiz = slug;
  for (let i = 2; i < 60; i++) {
    const { data: existe } = await supabase.from("links").select("id").eq("slug", slug).maybeSingle();
    if (!existe) break;
    slug = `${raiz}-${i}`;
  }
  const { data: ult } = await supabase.from("links").select("ordem").order("ordem", { ascending: false }).limit(1).maybeSingle();
  const ordem = (ult?.ordem ?? -1) + 1;

  // link do WhatsApp com a mensagem de encomenda
  const msg = `Oi! Quero encomendar em 3D: ${titulo}. Vim pelo pirraiashop.`;
  const shortUrl = `https://wa.me/${whatsappNumero()}?text=${encodeURIComponent(msg)}`;

  await supabase.from("links").insert({ produto_id: prod.id, slug, short_url: shortUrl, ativo: true, ordem });

  revalidatePath("/admin/3d");
  revalidatePath("/3d");
  revalidatePath("/");
  redirect(`/admin/3d?ok=1${falhas > 0 ? `&falhas=${falhas}` : ""}`);
}

/** Remove um produto 3D da vitrine (desativa o link). */
export async function removerProduto3D(formData: FormData) {
  const produtoId = Number(formData.get("produtoId"));
  if (!produtoId) return;
  const supabase = supabaseAdmin();
  await supabase.from("links").update({ ativo: false }).eq("produto_id", produtoId);
  await supabase.from("produtos").update({ status: "descartado" }).eq("id", produtoId);
  revalidatePath("/admin/3d");
  revalidatePath("/3d");
  redirect("/admin/3d?removido=1");
}

/**
 * Edita os campos centrais de uma peça 3D já na /3d: título, preço, preço antigo
 * (calcula o desconto), descrição e a capa (upload do PC ou URL colada; em branco
 * mantém a atual). Como a mensagem de encomenda do WhatsApp embute o título, o
 * short_url do link é regerado com o novo nome. Mesmo duck-typing de File das
 * outras actions (File não é global no Node 18 do EasyPanel).
 */
export async function editarProduto3D(formData: FormData) {
  const produtoId = Number(formData.get("produtoId"));
  const titulo = String(formData.get("titulo") ?? "").trim();
  const preco = Number(formData.get("preco"));
  const precoAntigoRaw = String(formData.get("preco_antigo") ?? "").trim();
  const precoAntigo = precoAntigoRaw ? Number(precoAntigoRaw) : null;
  const descricao = String(formData.get("descricao") ?? "").trim() || null;

  const supabase = supabaseAdmin();

  // capa: upload do PC tem prioridade; senão a URL colada; em branco mantém a atual
  let imagemUrl = String(formData.get("imagem_url") ?? "").trim();
  const foto = formData.get("foto");
  if (foto && typeof foto !== "string" && foto.size > 0) {
    if (!foto.type.startsWith("image/") || foto.size > 8 * 1024 * 1024) {
      redirect("/admin/3d?erro=1"); // não é imagem ou passou de 8 MB
    }
    const ext = (foto.name.split(".").pop() || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "") || "jpg";
    const caminho = `3d/${Date.now()}-${slugify(titulo) || "peca"}.${ext}`;
    const bytes = Buffer.from(await foto.arrayBuffer());
    const { error: upErr } = await supabase.storage
      .from("criativos")
      .upload(caminho, bytes, { contentType: foto.type, upsert: true });
    if (upErr) {
      console.error("[admin] upload capa 3D:", upErr.message);
      redirect("/admin/3d?erro=1");
    }
    imagemUrl = supabase.storage.from("criativos").getPublicUrl(caminho).data.publicUrl;
  }

  if (!produtoId || !titulo || !Number.isFinite(preco) || preco <= 0 || !imagemUrl || !/^https?:\/\//i.test(imagemUrl)) {
    redirect("/admin/3d?erro=1");
  }

  const desconto = precoAntigo && precoAntigo > preco ? Math.round((1 - preco / precoAntigo) * 100) : null;

  await supabase
    .from("produtos")
    .update({ titulo, preco, preco_antigo: precoAntigo, desconto_pct: desconto, descricao, imagem_url: imagemUrl })
    .eq("id", produtoId);

  // a mensagem de encomenda do WhatsApp embute o título → regera com o novo nome
  const { data: link } = await supabase.from("links").select("id").eq("produto_id", produtoId).eq("ativo", true).maybeSingle();
  if (link) {
    const msg = `Oi! Quero encomendar em 3D: ${titulo}. Vim pelo pirraiashop.`;
    const shortUrl = `https://wa.me/${whatsappNumero()}?text=${encodeURIComponent(msg)}`;
    await supabase.from("links").update({ short_url: shortUrl }).eq("id", link.id);
  }

  revalidatePath("/admin/3d");
  revalidatePath("/3d");
  revalidatePath("/");
  redirect("/admin/3d?ok=1");
}

/**
 * Gera (ou regenera) a legenda de Instagram de uma peça 3D com a IA e salva como
 * rascunho no canal 'instagram_3d' (1 por produto). Framing de encomenda/WhatsApp,
 * não de achadinho. O dono revisa/edita antes de publicar.
 */
export async function gerarLegenda3D(formData: FormData) {
  const produtoId = Number(formData.get("produtoId"));
  if (!produtoId) return;
  const supabase = supabaseAdmin();
  const { data: p } = await supabase
    .from("produtos")
    .select("id, titulo, categoria, preco, descricao")
    .eq("id", produtoId)
    .maybeSingle();
  if (!p) return;
  try {
    const { legenda, hashtags } = await gerarLegenda3DIA({
      titulo: p.titulo as string,
      categoria: (p.categoria as string) ?? null,
      preco: p.preco as number,
      descricao: (p.descricao as string) ?? null,
    });
    const { data: existe } = await supabase
      .from("posts")
      .select("id")
      .eq("produto_id", produtoId)
      .eq("canal", "instagram_3d")
      .maybeSingle();
    if (existe) {
      await supabase.from("posts").update({ legenda, hashtags, status: "rascunho" }).eq("id", existe.id);
    } else {
      await supabase.from("posts").insert({
        produto_id: produtoId,
        canal: "instagram_3d",
        legenda,
        hashtags,
        roteiro: "",
        status: "rascunho",
      });
    }
  } catch (e) {
    console.error("[admin] legenda 3D:", (e as Error).message);
  }
  revalidatePath("/admin/3d");
}

/** Salva a edição manual da legenda/hashtags de um post 3D. */
export async function salvarLegenda3D(formData: FormData) {
  const postId = Number(formData.get("postId"));
  if (!postId) return;
  const legenda = String(formData.get("legenda") ?? "").trim();
  const hashtags = String(formData.get("hashtags") ?? "")
    .split(/[\s,]+/)
    .map((h) => h.replace(/^#+/, "").toLowerCase().trim())
    .filter(Boolean)
    .slice(0, 12);
  await supabaseAdmin().from("posts").update({ legenda, hashtags }).eq("id", postId);
  revalidatePath("/admin/3d");
}

/**
 * Publica a peça 3D no feed do Instagram: arte via /api/criativo3d/{id} (JPEG) +
 * legenda do rascunho. Marca 'publicado' e loga em execucoes. Gated em IG_*.
 */
export async function publicarNoFeed3D(formData: FormData) {
  const creds3d = credsPirraia3d();
  if (!creds3d) throw new Error("Instagram 3D não configurado (IG_USER_ID_3D / IG_ACCESS_TOKEN_3D)");
  const postId = Number(formData.get("postId"));
  const produtoId = Number(formData.get("produtoId"));
  if (!postId || !produtoId) return;
  const supabase = supabaseAdmin();
  const inicio = Date.now();
  const site = process.env.NEXT_PUBLIC_SITE_URL || "https://pirraiashop.com.br";

  const { data: post } = await supabase.from("posts").select("legenda, hashtags").eq("id", postId).maybeSingle();
  const tags = ((post?.hashtags as string[]) ?? []).map((h) => "#" + h).join(" ");
  const caption = [post?.legenda?.trim(), tags].filter(Boolean).join("\n\n");
  const imageUrl = `${site}/api/criativo3d/${produtoId}`;

  try {
    const res = await publicarFotoFeed({ imageUrl, caption, creds: creds3d });
    await supabase.from("posts").update({ status: "publicado", publicado_em: new Date().toISOString() }).eq("id", postId);
    await supabase.from("execucoes").insert({
      job: "publicar_ig_3d",
      ok: true,
      itens: 1,
      detalhe: { postId, produtoId, ig_media_id: res.id },
      duracao_ms: Date.now() - inicio,
    });
  } catch (e) {
    await supabase.from("execucoes").insert({
      job: "publicar_ig_3d",
      ok: false,
      itens: 0,
      detalhe: { postId, produtoId, erro: (e as Error).message },
      duracao_ms: Date.now() - inicio,
    });
  }
  revalidatePath("/admin/3d");
}

/**
 * Precifica uma peça 3D importada (status 'novo', sem preço) e a coloca na /3d:
 * grava o preço, cria o link do WhatsApp e muda o status pra 'curado'. É o passo
 * que falta depois do import em lote da coleção.
 */
export async function precificarImportado3D(formData: FormData) {
  const produtoId = Number(formData.get("produtoId"));
  const preco = Number(formData.get("preco"));
  if (!produtoId || !Number.isFinite(preco) || preco <= 0) return;
  const supabase = supabaseAdmin();

  const { data: p } = await supabase.from("produtos").select("id, titulo").eq("id", produtoId).maybeSingle();
  if (!p) return;

  await supabase.from("produtos").update({ preco, status: "curado" }).eq("id", produtoId);

  // cria o link do WhatsApp se ainda não existe
  const { data: linkExiste } = await supabase.from("links").select("id").eq("produto_id", produtoId).maybeSingle();
  if (!linkExiste) {
    let slug = slugify(String(p.titulo)) || `produto-3d-${produtoId}`;
    const raiz = slug;
    for (let i = 2; i < 60; i++) {
      const { data: existe } = await supabase.from("links").select("id").eq("slug", slug).maybeSingle();
      if (!existe) break;
      slug = `${raiz}-${i}`;
    }
    const { data: ult } = await supabase.from("links").select("ordem").order("ordem", { ascending: false }).limit(1).maybeSingle();
    const ordem = (ult?.ordem ?? -1) + 1;
    const msg = `Oi! Quero encomendar em 3D: ${p.titulo}. Vim pelo pirraiashop.`;
    const shortUrl = `https://wa.me/${whatsappNumero()}?text=${encodeURIComponent(msg)}`;
    await supabase.from("links").insert({ produto_id: produtoId, slug, short_url: shortUrl, ativo: true, ordem });
  } else {
    await supabase.from("links").update({ ativo: true }).eq("produto_id", produtoId);
  }

  revalidatePath("/admin/3d");
  revalidatePath("/3d");
  revalidatePath("/");
}

/** Descarta uma peça 3D importada que você não vai vender (tira da fila). */
export async function descartarImportado3D(formData: FormData) {
  const produtoId = Number(formData.get("produtoId"));
  if (!produtoId) return;
  await supabaseAdmin().from("produtos").update({ status: "descartado" }).eq("id", produtoId);
  revalidatePath("/admin/3d");
}

/**
 * Sobe 1 ou mais fotos pra galeria de uma peça 3D (append em produtos.fotos, na
 * ordem em que foram selecionadas). A capa continua sendo imagem_url; estas são as
 * fotos extras da página do produto. Arquivo inválido ou que falhar no upload é
 * pulado sem derrubar os outros — a tela mostra quantas entraram e quantas não.
 */
export async function adicionarFotos3D(formData: FormData) {
  const produtoId = Number(formData.get("produtoId"));
  const arquivos = fotosDoForm(formData);
  if (!produtoId || arquivos.length === 0) {
    redirect("/admin/3d?fotos=0");
  }
  const urls = await enviarFotos3D(arquivos, `3d/galeria/${produtoId}-${Date.now()}`);
  const supabase = supabaseAdmin();

  if (urls.length > 0) {
    // Se a leitura falhar, não grava: sobrescreveria a galeria existente.
    const { data: prod, error: lerErr } = await supabase.from("produtos").select("fotos").eq("id", produtoId).single();
    const { error: gravarErr } = lerErr
      ? { error: lerErr }
      : await supabase
          .from("produtos")
          .update({ fotos: [...((prod?.fotos as string[]) ?? []), ...urls] })
          .eq("id", produtoId);
    if (gravarErr) {
      console.error("[admin] salvar galeria 3D:", gravarErr.message);
      redirect(`/admin/3d?fotos=0&falhas=${arquivos.length}`);
    }
  }
  revalidatePath("/admin/3d");
  revalidatePath("/3d");
  redirect(`/admin/3d?fotos=${urls.length}&falhas=${arquivos.length - urls.length}`);
}

/** Remove uma URL da galeria (produtos.fotos) de uma peça 3D. */
export async function removerFoto3D(formData: FormData) {
  const produtoId = Number(formData.get("produtoId"));
  const url = String(formData.get("url") ?? "");
  if (!produtoId || !url) return;
  const supabase = supabaseAdmin();
  const { data: prod } = await supabase.from("produtos").select("fotos").eq("id", produtoId).single();
  const fotos = ((prod?.fotos as string[]) ?? []).filter((u) => u !== url);
  await supabase.from("produtos").update({ fotos }).eq("id", produtoId);
  revalidatePath("/admin/3d");
  revalidatePath("/3d");
  redirect("/admin/3d?ok=1");
}

/** Grava as cores disponíveis de uma peça 3D (chaves marcadas do PALETTE). */
export async function salvarCores3D(formData: FormData) {
  const produtoId = Number(formData.get("produtoId"));
  if (!produtoId) return;
  const cores = formData.getAll("cores").map(String).filter(Boolean);
  await supabaseAdmin().from("produtos").update({ cores }).eq("id", produtoId);
  revalidatePath("/admin/3d");
  revalidatePath("/3d");
  redirect("/admin/3d?ok=1");
}

/** Define a categoria de uma peça 3D (muda o filtro na /3d). */
export async function definirCategoria3D(formData: FormData) {
  const produtoId = Number(formData.get("produtoId"));
  if (!produtoId) return;
  const categoria = String(formData.get("categoria") ?? "").trim() || "3D";
  await supabaseAdmin().from("produtos").update({ categoria }).eq("id", produtoId);
  revalidatePath("/admin/3d");
  revalidatePath("/3d");
  redirect("/admin/3d?ok=1");
}

/**
 * Upsert do banner ativo da home /3d (MVP: 1 banner ativo). Imagem é opcional via
 * upload no Storage criativos; se não subir, mantém a imagem_url atual (hidden do form).
 * Mesmo duck-typing de File das outras actions.
 */
export async function salvarBanner(formData: FormData) {
  const supabase = supabaseAdmin();
  const titulo = String(formData.get("titulo") ?? "").trim() || null;
  const subtitulo = String(formData.get("subtitulo") ?? "").trim() || null;
  const link = String(formData.get("link") ?? "").trim() || null;
  let imagemUrl = String(formData.get("imagem_url") ?? "").trim() || null;

  const foto = formData.get("foto");
  if (foto && typeof foto !== "string" && foto.size > 0) {
    if (!foto.type.startsWith("image/") || foto.size > 8 * 1024 * 1024) {
      redirect("/admin/3d?erro=1");
    }
    const ext = (foto.name.split(".").pop() || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "") || "jpg";
    const caminho = `3d/banner/${Date.now()}.${ext}`;
    const bytes = Buffer.from(await foto.arrayBuffer());
    const { error: upErr } = await supabase.storage
      .from("criativos")
      .upload(caminho, bytes, { contentType: foto.type, upsert: true });
    if (upErr) {
      console.error("[admin] upload banner 3D:", upErr.message);
      redirect("/admin/3d?erro=1");
    }
    imagemUrl = supabase.storage.from("criativos").getPublicUrl(caminho).data.publicUrl;
  }

  const { data: existente } = await supabase
    .from("banners")
    .select("id")
    .eq("ativo", true)
    .order("ordem", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (existente) {
    await supabase.from("banners").update({ imagem_url: imagemUrl, titulo, subtitulo, link }).eq("id", existente.id);
  } else {
    await supabase.from("banners").insert({ imagem_url: imagemUrl, titulo, subtitulo, link, ativo: true });
  }
  revalidatePath("/admin/3d");
  revalidatePath("/3d");
  redirect("/admin/3d?ok=1");
}
