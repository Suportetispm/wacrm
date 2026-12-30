import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

import {
  classifyWriteError,
  createContact,
  createSubmitLock,
  type CreateContactInput,
} from './create-contact'
import { parsePhoneInput } from './phone-input'

type Row = { id: string; account_id: string; phone: string; phone_normalized: string }
type DbError = { code?: string; message: string }

const only = (phone: string) => phone.replace(/\D/g, '')

/** Banco simulado: latência, filtro por conta e índice único da 022. */
function fakeDb(opts: {
  rows?: Array<{ phone: string; account?: string }>
  latency?: number
  checkError?: DbError
  insertError?: DbError
  insertThrows?: Error
  beforeInsert?: (rows: Row[]) => void
} = {}) {
  const rows: Row[] = (opts.rows ?? []).map((r, i) => ({
    id: `old-${i}`,
    account_id: r.account ?? 'acc',
    phone: r.phone,
    phone_normalized: only(r.phone),
  }))
  const calls: string[] = []
  const wait = () => new Promise((r) => setTimeout(r, opts.latency ?? 0))

  const from = () => ({
    select: () => ({
      eq: (_c: string, account: string) => ({
        in: async (_col: string, keys: string[]) => {
          calls.push('check')
          await wait()
          if (opts.checkError) return { data: null, error: opts.checkError }
          return {
            data: rows.filter((r) => r.account_id === account && keys.includes(r.phone_normalized)),
            error: null,
          }
        },
      }),
    }),
    insert: (row: { account_id: string; phone: string }) => ({
      select: () => ({
        single: async () => {
          calls.push('insert')
          await wait()
          if (opts.insertThrows) throw opts.insertThrows
          if (opts.insertError) return { data: null, error: opts.insertError }
          opts.beforeInsert?.(rows)
          const key = only(row.phone)
          if (rows.some((r) => r.account_id === row.account_id && r.phone_normalized === key)) {
            return { data: null, error: { code: '23505', message: 'duplicate key' } }
          }
          const id = `new-${rows.length}`
          rows.push({ id, ...row, phone_normalized: key })
          return { data: { id }, error: null }
        },
      }),
    }),
  })
  return { db: { from } as unknown as SupabaseClient, rows, calls }
}

function input(phone: string, extra: Partial<CreateContactInput> = {}): CreateContactInput {
  const parsed = parsePhoneInput(phone)
  if (!parsed.ok) throw new Error(parsed.error)
  return { accountId: 'acc', userId: 'user', phone: parsed, ...extra }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe.each([20, 60, 120, 250, 500, 1000])('latência de %i ms', (latency) => {
  it('verifica antes de gravar e cliques repetidos gravam uma vez só', async () => {
    const { db, rows, calls } = fakeDb({ latency })
    const run = createSubmitLock()
    const click = () =>
      run(async () => {
        await createContact(db, input('98 90000-1111'))
      })

    const clicks = [click(), click()]
    await vi.advanceTimersByTimeAsync(latency / 2)
    clicks.push(click())
    await vi.runAllTimersAsync()

    expect(await Promise.all(clicks)).toEqual([true, false, false])
    expect(calls).toEqual(['check', 'insert'])
    expect(rows.map((r) => r.phone)).toEqual(['+5598900001111'])
  })

  it('duas abas ao mesmo tempo: uma grava, a outra recebe o duplicado', async () => {
    const { db, rows } = fakeDb({ latency })
    const both = Promise.all([
      createContact(db, input('98 90000-1111')),
      createContact(db, input('+55 98 90000-1111')),
    ])
    await vi.runAllTimersAsync()

    expect((await both).map((r) => r.status).sort()).toEqual(['created', 'duplicate'])
    expect(rows).toHaveLength(1)
  })
})

async function run(p: ReturnType<typeof createContact>) {
  await vi.runAllTimersAsync()
  return p
}

describe('duplicidade', () => {
  it('reconhece o mesmo número gravado com máscara e não grava', async () => {
    const { db, calls } = fakeDb({ rows: [{ phone: '+55 (98) 90000-1111' }] })
    const res = await run(createContact(db, input('98900001111')))
    expect(res).toMatchObject({ status: 'duplicate', duplicate: { exact: true } })
    expect(calls).toEqual(['check'])
  })

  it('mesmos 8 dígitos finais em outro DDD ou país não é duplicado', async () => {
    const { db } = fakeDb({ rows: [{ phone: '5598900001111' }, { phone: '+34900001111' }] })
    expect((await run(createContact(db, input('11 90000-1111')))).status).toBe('created')
  })

  it.each(['98 9000-1111', '(98) 99000-1111', '559890001111'])(
    'grafia antiga %s pede confirmação e só grava quando confirmada',
    async (phone) => {
      const { db, rows } = fakeDb({ rows: [{ phone }] })
      const first = await run(createContact(db, input('+55 98 99000-1111')))
      expect(first).toMatchObject({ status: 'duplicate', duplicate: { exact: false } })
      expect(rows).toHaveLength(1)

      const confirmed = await run(
        createContact(db, input('+55 98 99000-1111', { allowEquivalent: true })),
      )
      expect(confirmed.status).toBe('created')
      expect(rows[0].phone).toBe(phone) // registro antigo intocado
    },
  )

  it('confirmação nunca libera um duplicado exato', async () => {
    const { db } = fakeDb({ rows: [{ phone: '5598900001111' }] })
    const res = await run(createContact(db, input('98900001111', { allowEquivalent: true })))
    expect(res.status).toBe('duplicate')
  })

  it('não enxerga contatos de outra conta', async () => {
    const { db } = fakeDb({ rows: [{ phone: '5598900001111', account: 'outra' }] })
    expect((await run(createContact(db, input('98900001111')))).status).toBe('created')
  })

  it('gravação concorrente entre a verificação e o insert vira duplicado', async () => {
    const { db } = fakeDb({
      beforeInsert: (rows) =>
        rows.push({ id: 'webhook', account_id: 'acc', phone: 'x', phone_normalized: '5598900001111' }),
    })
    const res = await run(createContact(db, input('98900001111')))
    expect(res).toMatchObject({ status: 'duplicate', duplicate: { contact: { id: 'webhook' } } })
  })
})

describe('falhas', () => {
  it('consulta de duplicidade falhou: não grava nada', async () => {
    const { db, calls } = fakeDb({ checkError: { code: '57014', message: 'timeout' } })
    expect(await run(createContact(db, input('98900001111')))).toEqual({ status: 'check_failed' })
    expect(calls).toEqual(['check'])
  })

  it('RLS nega o insert: informa falta de permissão', async () => {
    const { db } = fakeDb({ insertError: { code: '42501', message: 'row-level security' } })
    expect(await run(createContact(db, input('98900001111')))).toEqual({
      status: 'write_failed',
      reason: 'forbidden',
    })
  })

  it('rede caiu durante o insert', async () => {
    const { db } = fakeDb({ insertThrows: new TypeError('Failed to fetch') })
    expect(await run(createContact(db, input('98900001111')))).toEqual({
      status: 'write_failed',
      reason: 'network',
    })
  })

  it('erro desconhecido não vaza detalhes do banco', () => {
    expect(classifyWriteError({ code: '23502', message: 'null value in column' })).toBe('failed')
  })

  it('a trava é liberada mesmo quando a tarefa lança', async () => {
    const lock = createSubmitLock()
    await expect(lock(() => Promise.reject(new Error('x')))).rejects.toThrow('x')
    expect(await lock(async () => {})).toBe(true)
  })
})
