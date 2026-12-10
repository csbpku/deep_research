import type { NextConfig } from 'next';
import path from 'node:path';

// AI engine 仅供 Web BFF 内网调用；nginx 对公开 /ai/* 返回 404。
// dev 模式由服务端使用 .env 的 AI_ENGINE_URL，前端只访问 BFF，
// 不在这里配置直达 AI engine 的 rewrites。
// 详见 docs/decisions/2026-07-17-no-double-proxy.md。
const config: NextConfig = {
  reactStrictMode: true,
  // Nginx owns wire compression; avoid spending the small Web CPU budget twice.
  compress: false,
  transpilePackages: ['@deep-research/design-system'],
  // Production containers only need the traced server bundle instead of the
  // full workspace node_modules tree.
  output: 'standalone',
  // The Next.js dev tools button sits at the bottom-left by default. It can
  // overlap real controls in narrow Playwright viewports, so keep it out of
  // browser acceptance runs without changing the normal local dev experience.
  ...(process.env.E2E === '1' ? { devIndicators: false } : {}),
  // Keep development output separate from production builds and stale/corrupt
  // artifacts. NEXT_DIST_DIR remains available for CI and isolated builds.
  distDir: process.env.NEXT_DIST_DIR ?? (process.env.NODE_ENV === 'development' ? '.next-dev' : '.next'),
  outputFileTracingRoot: path.join(__dirname, '../..'),
  // No current client iframes this app (the extension no longer embeds
  // /reading/panel; the only <iframe> in web is a sandboxed srcDoc preview),
  // so framing is limited to same-origin everywhere.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Content-Security-Policy', value: "frame-ancestors 'self'" },
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
        ],
      },
      {
        source: '/radar',
        headers: [
          { key: 'Cache-Control', value: 'private, no-store' },
          { key: 'Vary', value: 'Cookie' },
        ],
      },
      {
        source: '/researches/:path*',
        headers: [
          { key: 'Cache-Control', value: 'private, no-store' },
          { key: 'Vary', value: 'Cookie' },
        ],
      },
    ];
  },
  experimental: {
    optimizePackageImports: [
      '@mui/material',
      'lucide-react',
      '@deep-research/design-system',
      '@deep-research/shared',
    ],
    // Server Actions 默认开启
    serverActions: {
      bodySizeLimit: '5mb', // P0 文件导入限制
    },
  },
};

export default config;
