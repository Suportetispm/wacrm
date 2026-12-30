import type { SupabaseClient } from '@supabase/supabase-js'

// Banco em memória só para testes: o subconjunto do PostgREST usado na
// identificação de contatos, com os índices únicos das migrations 022
// (conta + telefone) e 036 (conta + contato).

export type MemoryRow = Record<string, unknown> & { id: string }
type Tables = Record<string, MemoryRow[]>

const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '')

export function memoryDb(seed: Record<string, Record<string, unknown>[]> = {}) {
  const tables: Tables = {}
  const writes: { table: string; op: string; payload: unknown }[] = []
  const failures: { table: string; op: string; error: unknown }[] = []
  let seq = 0

  const table = (name: string) => (tables[name] ??= [])
  const add = (name: string, raw: Record<string, unknown>): MemoryRow => {
    const row = { created_at: String(seq).padStart(6, '0'), ...raw, id: (raw.id as string) ?? `${name}-${++seq}` }
    if (name === 'contacts') Object.assign(row, { phone_normalized: digits(raw.phone) })
    table(name).push(row)
    return row
  }
  const violates = (name: string, raw: Record<string, unknown>) =>
    table(name).some(
      (r) =>
        r.account_id === raw.account_id &&
        ((name === 'contacts' && r.phone_normalized === digits(raw.phone)) ||
          (name === 'conversations' && r.contact_id === raw.contact_id)),
    )
  for (const [name, rows] of Object.entries(seed)) rows.forEach((r) => add(name, r))

  function from(name: string) {
    const filters: ((r: MemoryRow) => boolean)[] = []
    let op: 'select' | 'insert' | 'update' = 'select'
    let payload: unknown
    let max = Infinity

    const run = () => {
      const failAt = failures.findIndex((f) => f.table === name && f.op === op)
      if (failAt >= 0) return { data: null, error: failures.splice(failAt, 1)[0].error, count: null }
      if (op === 'insert') {
        const rows = [payload].flat() as Record<string, unknown>[]
        if (rows.some((r) => violates(name, r))) return { data: null, error: { code: '23505' }, count: null }
        writes.push({ table: name, op, payload })
        return { data: rows.map((r) => ({ ...add(name, r) })), error: null, count: null }
      }
      const rows = table(name).filter((r) => filters.every((f) => f(r))).slice(0, max)
      if (op === 'update') {
        writes.push({ table: name, op, payload })
        rows.forEach((r) => Object.assign(r, payload))
      }
      return { data: rows.map((r) => ({ ...r })), error: null, count: rows.length }
    }
    const one = async () => {
      const r = run()
      return { ...r, data: r.data?.[0] ?? null }
    }
    const q = {
      select: () => q,
      order: () => q,
      insert: (p: unknown) => ((op = 'insert'), (payload = p), q),
      update: (p: unknown) => ((op = 'update'), (payload = p), q),
      eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
      is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), q),
      in: (c: string, v: unknown[]) => (filters.push((r) => v.includes(r[c])), q),
      limit: (n: number) => ((max = n), q),
      single: one,
      maybeSingle: one,
      then: (ok: (v: unknown) => unknown, fail?: (e: unknown) => unknown) =>
        Promise.resolve().then(run).then(ok, fail),
    }
    return q
  }

  async function rpc(name: string, args: Record<string, unknown>) {
    if (name === 'uazapi_persist_inbound_text_message') {
      if (table('messages').some((m) => m.message_id === args.p_message_id)) return { data: 'duplicate', error: null }
      add('messages', { conversation_id: args.p_conversation_id, message_id: args.p_message_id, sender_type: 'customer' })
      return { data: 'persisted', error: null }
    }
    return { data: table('conversations').find((c) => c.id === args.p_conversation_id) ?? null, error: null }
  }

  return {
    db: { from, rpc } as unknown as SupabaseClient,
    rows: table,
    writes,
    /** Faz a próxima operação `op` em `table` falhar uma vez. */
    failOnce: (t: string, o: string, error: unknown = { code: '57014' }) => failures.push({ table: t, op: o, error }),
  }
}
