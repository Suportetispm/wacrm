import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";
import { getHttpHeaders } from "./src/lib/http-headers";

const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

const nextConfig: NextConfig = {
  /**
   * Limite de workers do `next build`.
   *
   * Sem este valor, o Next usa `os.cpus().length - 1` workers nas etapas
   * "Collecting page data" e "Generating static pages". No build da
   * Hostinger a máquina expõe 64 CPUs, então o Next tentava abrir 63
   * workers e o ambiente não conseguia criar as threads ("OS can't spawn
   * worker thread ... os error 11"), abortando o build com SIGABRT.
   * Fixar em 2 só afeta o paralelismo do build; não muda nada em runtime.
   */
  experimental: {
    cpus: 2,
  },

  /**
   * Cross-origin dev access (Next.js 16).
   *
   * Next 16 blocks requests to dev-only resources (`/_next/*` internals,
   * the HMR websocket, the dev overlay) unless the browser's Origin is
   * the host the dev server booted on — `localhost` by default. Tunnels
   * like ngrok serve the app from a public HTTPS host, so without
   * allow-listing that host those dev requests come back 403: HMR stops
   * working and the dev session degrades over the tunnel (issue #365).
   *
   * Wildcards match subdomains only (Next's CSRF matcher), so the
   * randomised tunnel subdomain is covered. Add any other host via
   * `ALLOWED_DEV_ORIGINS` (comma-separated). This key is dev-only and
   * has no effect on a production build.
   */
  allowedDevOrigins: [
    "*.ngrok-free.app",
    "*.ngrok.app",
    "*.ngrok.io",
    "*.trycloudflare.com",
    "*.loca.lt",
    ...(process.env.ALLOWED_DEV_ORIGINS
      ? process.env.ALLOWED_DEV_ORIGINS.split(",")
          .map((origin) => origin.trim())
          .filter(Boolean)
      : []),
  ],

  headers: getHttpHeaders,
};

export default withNextIntl(nextConfig);
