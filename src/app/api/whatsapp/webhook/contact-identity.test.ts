import { beforeEach, describe, expect, it, vi } from 'vitest'

import { memoryDb } from '@/lib/contacts/memory-db.fixture'

// Recebimento pela Meta de ponta a ponta (POST → banco em memória).

const h = vi.hoisted(() => ({
  db: null as unknown as { from: (t: string) => unknown; rpc: (...a: unknown[]) => unknown },
  after: null as (() => Promise<void>) | null,
}))

vi.mock('next/server', () => ({
  NextResponse: { json: (b: unknown, init?: ResponseInit) => new Response(JSON.stringify(b), init) },
  after: (cb: () => Promise<void>) => {
    h.after = cb
  },
}))
vi.mock('@/lib/whatsapp/webhook-signature', () => ({ verifyMetaWebhookSignature: () => true }))
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (t: string) => h.db.from(t),
    rpc: (...a: unknown[]) => h.db.rpc(...a),
  }),
}))
vi.mock('@/lib/automations/engine', () => ({ runAutomationsForTrigger: vi.fn(async () => {}) }))
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: vi.fn(async () => ({ consumed: false })) }))
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: vi.fn(async () => {}) }))
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: vi.fn(async () => {}) }))

import { encrypt } from '@/lib/whatsapp/encryption'
import { POST } from './route'

async function receive(from: string, id = 'wamid.new') {
  await POST(
    new Request('http://localhost/api/whatsapp/webhook', {
      method: 'POST',
      headers: { 'x-hub-signature-256': 'x' },
      body: JSON.stringify({
        entry: [
          {
            id: 'e',
            changes: [
              {
                field: 'messages',
                value: {
                  metadata: { phone_number_id: 'PN' },
                  contacts: [{ profile: { name: 'Ana' }, wa_id: from }],
                  messages: [{ id, from, timestamp: '1767225600', type: 'text', text: { body: 'oi' } }],
                },
              },
            ],
          },
        ],
      }),
    }),
  )
  await h.after!()
}

let m: ReturnType<typeof memoryDb>
beforeEach(() => {
  m = memoryDb({
    accounts: [{ id: 'acc', is_active: true }],
    whatsapp_config: [
      { id: 'cfg', account_id: 'acc', user_id: 'u', phone_number_id: 'PN', access_token: encrypt('t') },
    ],
    contacts: [
      { id: 'c-98', account_id: 'acc', phone: '+55 98 99000-1111', name: 'Ana' },
      { id: 'c-outra', account_id: 'outra', phone: '5511990001111', name: 'Outra conta' },
    ],
    conversations: [{ id: 'conv-98', account_id: 'acc', contact_id: 'c-98', whatsapp_config_id: 'cfg' }],
    messages: [{ id: 'm-old', conversation_id: 'conv-98', message_id: 'wamid.old', sender_type: 'customer' }],
    broadcast_recipients: [
      { id: 'r-98', contact_id: 'c-98', 'broadcasts.account_id': 'acc', status: 'delivered' },
    ],
  })
  h.db = m.db as unknown as typeof h.db
})

describe('Meta: identificação do remetente', () => {
  it('sem o nono dígito: mesma conversa, id da Meta preservado e campanha marcada como respondida', async () => {
    await receive('559890001111')

    expect(m.rows('contacts')).toHaveLength(2)
    expect(m.rows('contacts')[0].phone).toBe('+55 98 99000-1111')
    expect(m.rows('messages').at(-1)).toMatchObject({ conversation_id: 'conv-98', message_id: 'wamid.new' })
    expect(m.rows('broadcast_recipients')[0].status).toBe('replied')
  })

  it('mesmo final em outro DDD: novo contato na própria conta; histórico e campanha do outro intactos', async () => {
    await receive('5511990001111')

    const created = m.rows('contacts').at(-1)!
    expect(created).toMatchObject({ account_id: 'acc', phone: '5511990001111' })
    const conversation = m.rows('conversations').at(-1)!
    expect(conversation).toMatchObject({ contact_id: created.id, whatsapp_config_id: 'cfg' })
    expect(m.rows('messages').at(-1)!.conversation_id).toBe(conversation.id)
    expect(m.rows('messages').filter((x) => x.conversation_id === 'conv-98')).toHaveLength(1)
    expect(m.rows('broadcast_recipients')[0].status).toBe('delivered')
  })

  it('mensagens seguintes do novo número ficam na mesma conversa', async () => {
    await receive('5511990001111', 'a')
    await receive('5511990001111', 'b')
    expect(m.rows('contacts')).toHaveLength(3)
    expect(m.rows('conversations')).toHaveLength(2)
  })
})
