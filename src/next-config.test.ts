import { describe, expect, it } from "vitest";
import { getPathMatch } from "next/dist/shared/lib/router/utils/path-match";
import { modifyRouteRegex } from "next/dist/lib/redirect-status";

import { getHttpHeaders } from "./lib/http-headers";

// Resolves the Cache-Control values our `headers()` rules apply to a
// pathname, matching `source` the same way Next's router does
// (strict path-match + modifyRouteRegex, see filesystem.js
// buildCustomRoute). Next does not override a Cache-Control set here,
// so this is the value the browser / edge actually receives.
async function cacheControlFor(pathname: string): Promise<string[]> {
  const rules = await getHttpHeaders();
  const values: string[] = [];
  for (const rule of rules) {
    const match = getPathMatch(rule.source, {
      strict: true,
      removeUnnamedParams: true,
      regexModifier: (regex: string) => modifyRouteRegex(regex),
    });
    if (!match(pathname)) continue;
    for (const h of rule.headers) {
      if (h.key.toLowerCase() === "cache-control") values.push(h.value);
    }
  }
  return values;
}

const PAGE_POLICY = "private, no-cache, no-store, max-age=0, must-revalidate";

describe("next.config headers — Cache-Control", () => {
  it.each(["/", "/login", "/inbox", "/flows/abc/runs", "/dashboard"])(
    "page %s is private/no-store (never shared-cacheable)",
    async (pathname) => {
      expect(await cacheControlFor(pathname)).toEqual([PAGE_POLICY]);
    },
  );

  it("no rule marks any page as public / s-maxage", async () => {
    const rules = await getHttpHeaders();
    for (const rule of rules) {
      for (const h of rule.headers) {
        if (h.key.toLowerCase() !== "cache-control") continue;
        expect(h.value).not.toMatch(/public|s-maxage|stale-while-revalidate/);
      }
    }
  });

  it.each(["/api/flows", "/api/whatsapp/webhook"])(
    "%s keeps only the /api no-store rule, not the page rule",
    async (pathname) => {
      expect(await cacheControlFor(pathname)).toEqual(["no-store"]);
    },
  );

  it.each([
    "/_next/static/chunks/main-abc123.js",
    "/_next/static/css/827658ac991ae42e.css",
    "/_next/image",
  ])("%s gets no Cache-Control from us (Next's native policy)", async (pathname) => {
    expect(await cacheControlFor(pathname)).toEqual([]);
  });
});


describe("HTTP security headers", () => {
  it.each([
    "/login",
    "/inbox",
    "/api/whatsapp/webhook",
    "/_next/static/chunks/main-abc123.js",
  ])("preserves security headers on %s", async (pathname) => {
    const rules = await getHttpHeaders();
    const headers: Record<string, string> = {};

    for (const rule of rules) {
      const match = getPathMatch(rule.source, {
        strict: true,
        removeUnnamedParams: true,
        regexModifier: (regex: string) => modifyRouteRegex(regex),
      });

      if (!match(pathname)) continue;

      for (const header of rule.headers) {
        headers[header.key.toLowerCase()] = header.value;
      }
    }

    expect(headers["strict-transport-security"]).toBe(
      "max-age=63072000; includeSubDomains; preload",
    );
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["x-frame-options"]).toBe("DENY");
    expect(headers["referrer-policy"]).toBe(
      "strict-origin-when-cross-origin",
    );
    expect(headers["permissions-policy"]).toBe(
      "camera=(), microphone=(self), geolocation=(), payment=(), usb=()",
    );
    expect(headers["content-security-policy"]).toBeUndefined();
    expect(headers["content-security-policy-report-only"]).toBe(
      [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https:",
        "media-src 'self' blob: https://*.supabase.co",
        "font-src 'self' data:",
        "connect-src 'self' https://*.supabase.co wss://*.supabase.co",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join("; "),
    );
  });
});
