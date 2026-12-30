import { describe, expect, it } from 'vitest'

import { buildAuthRedirectLocation, resolveTrustedOrigin } from './site-url'

describe('resolveTrustedOrigin', () => {
  it('prefers NEXT_PUBLIC_SITE_URL when set', () => {
    expect(resolveTrustedOrigin('https://browser.example', 'https://canonical.example')).toBe(
      'https://canonical.example',
    )
  })

  it('strips a trailing slash from the configured site URL', () => {
    expect(resolveTrustedOrigin('https://browser.example', 'https://canonical.example/')).toBe(
      'https://canonical.example',
    )
  })

  it('falls back to the browser origin when unset', () => {
    expect(resolveTrustedOrigin('https://browser.example', undefined)).toBe(
      'https://browser.example',
    )
  })

  it('falls back to the browser origin when blank/whitespace', () => {
    expect(resolveTrustedOrigin('https://browser.example', '   ')).toBe('https://browser.example')
  })

  it('never hardcodes localhost — the fallback is always the passed-in origin', () => {
    expect(resolveTrustedOrigin('https://app.production.example', undefined)).not.toContain(
      'localhost',
    )
  })
})

describe('buildAuthRedirectLocation', () => {
  it('uses only the origin of the configured site URL', () => {
    expect(buildAuthRedirectLocation('/login', ' https://app.example/base/?x=1 ')).toBe(
      'https://app.example/login',
    )
  })

  it('accepts plain http only for local development', () => {
    expect(buildAuthRedirectLocation('/login', 'http://localhost:3000')).toBe(
      'http://localhost:3000/login',
    )
    expect(buildAuthRedirectLocation('/login', 'http://app.example')).toBe('/login')
  })

  it.each(['//evil.example', '/\\evil.example', 'https://evil.example', 'login', ''])(
    'refuses the non-internal path %j',
    (path) => {
      expect(() => buildAuthRedirectLocation(path, undefined)).toThrow()
    },
  )
})
