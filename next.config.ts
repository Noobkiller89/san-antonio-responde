import type {NextConfig} from 'next';

// URL del backend unificado en Cloud Run (producción)
// En desarrollo local sigue apuntando a Flask en :2002
const SAR_API_URL = process.env.SAR_API_URL || 'http://localhost:2002';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  eslint:    { ignoreDuringBuilds: true },
  typescript: { ignoreBuildErrors: false },
  images: {
    remotePatterns: [
      { protocol: 'https', hostname: 'picsum.photos', pathname: '/**' },
    ],
  },
  transpilePackages: ['motion'],

  // ── HEADERS ──────────────────────────────────────────────────────────────
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          {
            key: 'X-Frame-Options',
            value: 'SAMEORIGIN',
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'Referrer-Policy',
            value: 'origin-when-cross-origin',
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
          {
            key: 'Content-Security-Policy',
            value: "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline' https://unpkg.com https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https://unpkg.com https://*.tile.openstreetmap.org https://*.tile.thunderforest.com https://*.basemaps.cartocdn.com https://picsum.photos; connect-src 'self' ws: wss: https://*.tile.openstreetmap.org https://*.tile.thunderforest.com https://*.basemaps.cartocdn.com https://fonts.googleapis.com https://fonts.gstatic.com;",
          },
        ],
      },
    ];
  },

  // ── REWRITES ─────────────────────────────────────────────────────────────
  // En producción Firebase Hosting maneja /api/** → Cloud Run sarapi.
  // En desarrollo local estos rewrites proxyan al Flask local.
  async rewrites() {
    return [
      // Rutas de datos de competencias (archivos estáticos, no necesitan proxy)
      { source: '/boundary', destination: '/data/processed/san_antonio_boundary.json' },
      { source: '/roads',    destination: '/data/processed/san_antonio_roads.json' },
      { source: '/rules',    destination: '/data/processed/competencia_rules.json' },

      // API unificada → Backend (Flask local en dev, Cloud Run en prod via Firebase)
      { source: '/api/seguridad/:path*',   destination: `${SAR_API_URL}/api/seguridad/:path*` },
      { source: '/api/bomberos/:path*',    destination: `${SAR_API_URL}/api/bomberos/:path*` },
      { source: '/api/vif/:path*',         destination: `${SAR_API_URL}/api/vif/:path*` },
      { source: '/api/competencias/:path*',destination: `${SAR_API_URL}/api/competencias/:path*` },
      { source: '/api/incidentes/:path*',  destination: `${SAR_API_URL}/api/incidentes/:path*` },
      { source: '/api/incidentes',         destination: `${SAR_API_URL}/api/incidentes` },
      { source: '/api/organize',           destination: `${SAR_API_URL}/api/organize` },
      { source: '/api/ia/:path*',          destination: `${SAR_API_URL}/api/ia/:path*` },
      { source: '/webhook',                destination: `${SAR_API_URL}/webhook` },

      // Páginas estáticas con URL limpia
      { source: '/competencias', destination: '/competencias.html' },
      { source: '/admin',        destination: '/admin.html' },
    ];
  },

  webpack: (config, {dev}) => {
    if (dev && process.env.DISABLE_HMR === 'true') {
      config.watchOptions = { ignored: /.*/ };
    }
    return config;
  },
};

export default nextConfig;
