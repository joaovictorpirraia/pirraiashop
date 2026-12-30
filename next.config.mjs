/** @type {import('next').NextConfig} */
const nextConfig = {
  // www → apex: uma URL só (mesmo cookie do pixel, métricas não se dividem).
  // Permanente (308); path e query string (utm_*) são preservados.
  async redirects() {
    return [
      {
        source: "/:path*",
        has: [{ type: "host", value: "www.pirraiashop.com.br" }],
        destination: "https://pirraiashop.com.br/:path*",
        permanent: true,
      },
    ];
  },
  // "Monte sua caneca": página estática gerada no projeto pirraia3d (npm run build:caneca)
  // e copiada para public/montar-caneca. Não editar lá na mão.
  async rewrites() {
    return {
      beforeFiles: [{ source: "/3d/caneca", destination: "/montar-caneca/caneca.html" }],
    };
  },
  async headers() {
    return [
      {
        // nomes com hash: mudou o conteúdo, muda o nome. O modelo 3D (3,6 MB) baixa uma vez só.
        source: "/montar-caneca/assets/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
    ];
  },
  images: {
    // Guarda a versão reduzida por 30 dias. O padrão é 60 s: cada visita à /3d rebaixava
    // as fotos originais do Supabase e estourou a cota. Trocou uma arte em public/?
    // Use um nome de arquivo novo, senão o visitante vê a antiga por até 30 dias.
    minimumCacheTTL: 60 * 60 * 24 * 30,
    // menos tamanhos = menos downloads da original (cada largura baixa uma vez)
    deviceSizes: [640, 828, 1200, 1920],
    imageSizes: [64, 128, 256, 384],
    remotePatterns: [
      // CDN da Shopee (produção)
      { protocol: "https", hostname: "cf.shopee.com.br" },
      { protocol: "https", hostname: "down-br.img.susercontent.com" },
      { protocol: "https", hostname: "**.susercontent.com" },
      // CDN do Mercado Livre
      { protocol: "https", hostname: "**.mlstatic.com" },
      // CDN da AliExpress
      { protocol: "https", hostname: "**.alicdn.com" },
      { protocol: "https", hostname: "**.aliexpress-media.com" },
      // MakerWorld (capa og dos modelos 3D — via bookmarklet)
      { protocol: "https", hostname: "makerworld.bblmw.com" },
      { protocol: "https", hostname: "**.bblmw.com" },
      // Supabase Storage (fotos dos produtos 3D enviadas do PC, bucket criativos)
      { protocol: "https", hostname: "wxrmjkxiuflvbqspauao.supabase.co" },
      // placeholder dos produtos falsos do seed — remover quando entrar catálogo real
      { protocol: "https", hostname: "picsum.photos" },
    ],
  },
};

export default nextConfig;
