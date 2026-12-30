import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  exchangeCodeForSession: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { exchangeCodeForSession: mocks.exchangeCodeForSession },
  }),
}))

import { GET } from './route'

// Endereço que o Next recebe na Hostinger, atrás do proxy — nunca pode
// aparecer em um redirect.
const INTERNAL_ORIGIN = 'https://0.0.0.0:3000'

function req(query: string, headers?: Record<string, string>) {
  return new Request(`${INTERNAL_ORIGIN}${query}`, { headers })
}

beforeEach(() => {
  mocks.exchangeCodeForSession.mockReset()
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://app.example')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET /auth/callback', () => {
  it('valid code + allowed next: exchanges the code and redirects to /reset-password with the recovery cookie set', async () => {
    mocks.exchangeCodeForSession.mockResolvedValue({ error: null })
    const res = await GET(req('/auth/callback?code=abc123&next=/reset-password'))

    expect(mocks.exchangeCodeForSession).toHaveBeenCalledWith('abc123')
    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toBe('https://app.example/reset-password')
    // never forwards the code/tokens into the final URL
    expect(res.headers.get('location')).not.toContain('code=')
    expect(res.cookies.get('sb-recovery-pending')?.value).toBe('1')
  })

  it('missing code: redirects to the generic error page without exchanging anything', async () => {
    const res = await GET(req('/auth/callback?next=/reset-password'))

    expect(mocks.exchangeCodeForSession).not.toHaveBeenCalled()
    expect(res.headers.get('location')).toBe('https://app.example/forgot-password?error=invalid_link')
    expect(res.cookies.get('sb-recovery-pending')).toBeUndefined()
  })

  it('exchange error: redirects to the generic error page, not the requested next', async () => {
    mocks.exchangeCodeForSession.mockResolvedValue({ error: { message: 'invalid grant' } })
    const res = await GET(req('/auth/callback?code=bad&next=/reset-password'))

    expect(res.headers.get('location')).toBe('https://app.example/forgot-password?error=invalid_link')
    expect(res.cookies.get('sb-recovery-pending')).toBeUndefined()
  })

  it('external next is rejected — falls back to /login, not the attacker URL', async () => {
    mocks.exchangeCodeForSession.mockResolvedValue({ error: null })
    const res = await GET(req('/auth/callback?code=abc123&next=https://evil.example'))

    expect(res.headers.get('location')).toBe('https://app.example/login')
    expect(res.cookies.get('sb-recovery-pending')).toBeUndefined()
  })

  it('protocol-relative next is rejected', async () => {
    mocks.exchangeCodeForSession.mockResolvedValue({ error: null })
    const res = await GET(req('/auth/callback?code=abc123&next=%2F%2Fevil.example'))

    expect(res.headers.get('location')).toBe('https://app.example/login')
  })

  it('javascript: next is rejected', async () => {
    mocks.exchangeCodeForSession.mockResolvedValue({ error: null })
    const res = await GET(req('/auth/callback?code=abc123&next=javascript%3Aalert(1)'))

    expect(res.headers.get('location')).toBe('https://app.example/login')
  })

  it('expired link (Supabase returns error params and no code): asks for a new link', async () => {
    const res = await GET(
      req('/auth/callback?next=/reset-password&error=access_denied&error_code=otp_expired'),
    )

    expect(mocks.exchangeCodeForSession).not.toHaveBeenCalled()
    expect(res.headers.get('location')).toBe('https://app.example/forgot-password?error=invalid_link')
  })

  it.each([undefined, '', 'nao-e-url', 'https://0.0.0.0:3000', 'http://app.example'])(
    'site URL %j: stays relative, so the browser keeps its own public address',
    async (siteUrl) => {
      vi.stubEnv('NEXT_PUBLIC_SITE_URL', siteUrl)
      mocks.exchangeCodeForSession.mockResolvedValue({ error: null })

      const ok = await GET(req('/auth/callback?code=abc123&next=/reset-password'))
      expect(ok.status).toBe(307)
      expect(ok.headers.get('location')).toBe('/reset-password')
      expect(ok.cookies.get('sb-recovery-pending')?.value).toBe('1')

      const bad = await GET(req('/auth/callback'))
      expect(bad.headers.get('location')).toBe('/forgot-password?error=invalid_link')
    },
  )

  it.each(['https://app.example', undefined])(
    'forged Host / X-Forwarded-Host never reach the redirect (site URL %j)',
    async (siteUrl) => {
      vi.stubEnv('NEXT_PUBLIC_SITE_URL', siteUrl)
      mocks.exchangeCodeForSession.mockResolvedValue({ error: null })
      const res = await GET(
        req('/auth/callback?code=abc123&next=/reset-password', {
          host: 'evil.example',
          'x-forwarded-host': 'evil.example',
          'x-forwarded-proto': 'http',
        }),
      )

      expect(res.headers.get('location')).toBe(`${siteUrl ?? ''}/reset-password`)
    },
  )

  it('no next param at all defaults to /login', async () => {
    mocks.exchangeCodeForSession.mockResolvedValue({ error: null })
    const res = await GET(req('/auth/callback?code=abc123'))

    expect(res.headers.get('location')).toBe('https://app.example/login')
    expect(res.cookies.get('sb-recovery-pending')).toBeUndefined()
  })
})
