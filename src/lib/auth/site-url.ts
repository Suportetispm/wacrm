// ============================================================
// Trusted origin resolvers for auth redirect links: the browser-issued
// `redirectTo` (resolveTrustedOrigin) and the server-side redirects of
// /auth/callback (buildAuthRedirectLocation, end of file).
//
// Resolution order:
//   1. `NEXT_PUBLIC_SITE_URL` — operator's explicit config, always
//      wins when set, so links point at the canonical domain even
//      behind a proxy that rewrites what the browser sees.
//   2. The page's own `window.location.origin` — safe here (unlike
//      a server trusting a request's Host/Origin header) because it
//      reflects the actual address bar of the page running this
//      code, not something an attacker can set from outside.
//
// Never hardcodes localhost or any other default — a missing env
// var just falls through to the real browser origin.
// ============================================================

export function resolveTrustedOrigin(
  windowOrigin: string,
  envSiteUrl: string | undefined,
): string {
  const explicit = envSiteUrl?.trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  return windowOrigin.replace(/\/+$/, '');
}

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/**
 * Monta o `Location` de um redirect feito no servidor.
 *
 * Atrás do proxy da Hostinger, `request.url` traz o endereço de escuta
 * do processo (`https://0.0.0.0:3000`), que o navegador não abre. E
 * Host/X-Forwarded-Host podem ser forjados por quem faz a requisição.
 * Por isso nenhum dos dois é consultado: usa-se a origem configurada em
 * NEXT_PUBLIC_SITE_URL ou, se ausente/inválida, um caminho relativo — o
 * navegador o resolve contra o endereço público que ele mesmo acessou.
 *
 * `path` deve ser um caminho interno já validado (resolveSafeNextPath).
 */
export function buildAuthRedirectLocation(
  path: string,
  envSiteUrl: string | undefined,
): string {
  if (!/^\/(?![/\\])/.test(path)) {
    throw new Error('Auth redirect path must be internal');
  }
  try {
    const site = new URL(envSiteUrl?.trim() ?? '');
    const isPublicHttps =
      site.protocol === 'https:' && site.hostname !== '0.0.0.0' && site.hostname !== '[::]';
    const isLocalDev = site.protocol === 'http:' && LOOPBACK_HOSTS.includes(site.hostname);
    if (isPublicHttps || isLocalDev) return `${site.origin}${path}`;
  } catch {
    // Ausente ou malformada: segue com o caminho relativo.
  }
  return path;
}
