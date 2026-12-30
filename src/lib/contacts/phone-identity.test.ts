import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { findOrCreateContact } from '@/lib/api/v1/contacts'
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation'
import { persistInboundTextMessage } from '@/lib/whatsapp/uazapi-webhook-persist'
import { resolveCsvAudience } from './csv-audience'
import { findOrCreateContactByPhone, lookupContactByPhone, lookupContactsByPhones } from './dedupe'
import { memoryDb } from './memory-db.fixture'

const ACC = 'acc'
const contact = (id: string, phone: string, account_id = ACC) => ({ id, phone, account_id, name: id })
const withContacts = (...phones: string[]) =>
  memoryDb({ contacts: phones.map((p, i) => contact(`c${i}`, p)) })

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

describe('lookupContactByPhone', () => {
  it.each([
    ['+55 (98) 99000-1111', '5598990001111', 'exact'],
    ['5598990001111', '+55 98 99000 1111', 'exact'],
    ['98 99000-1111', '5598990001111', 'equivalent'], // gravado sem DDI
    ['098990001111', '5598990001111', 'equivalent'],
    ['+55 (0)98 99000-1111', '5598990001111', 'equivalent'],
    ['5598990001111', '559890001111', 'equivalent'], // WhatsApp sem o nono dígito
    ['559890001111', '5598990001111', 'equivalent'],
    ['+34 912 000 111', '34912000111', 'exact'],
    ['98 99000-1111', '+98 990 001 111', 'exact'], // mesmos dígitos: a 022 já os trata como iguais
  ])('gravado %s, recebido %s: %s', async (stored, incoming, status) => {
    const { db } = withContacts(stored)
    expect(await lookupContactByPhone(db, ACC, incoming)).toMatchObject({ status, contact: { id: 'c0' } })
  })

  it.each([
    ['outro DDD', '5598990001111', '5511990001111'],
    ['fixo x celular', '551130001111', '5511930001111'],
    ['outro país', '34900001111', '5598900001111'],
    ['dois países, mesmo final', '351912000111', '34912000111'],
    ['gravado só com o final', '90000-1111', '5598900001111'],
    ['DDI explícito não é DDD', '+34912345678', '5534912345678'],
    ['Peru não é Porto Alegre', '5551912345678', '51912345678'],
    ['um dígito diferente', '5598990001111', '5598990001112'],
  ])('%s não corresponde', async (_n, stored, incoming) => {
    const { db } = withContacts(stored)
    expect(await lookupContactByPhone(db, ACC, incoming)).toEqual({ status: 'none' })
  })

  it('exato vence a grafia equivalente', async () => {
    const { db } = withContacts('559890001111', '5598990001111')
    expect(await lookupContactByPhone(db, ACC, '5598990001111')).toMatchObject({ status: 'exact', contact: { id: 'c1' } })
  })

  it('várias grafias equivalentes: ambíguo, sem escolher', async () => {
    const { db } = withContacts('98990001111', '559890001111')
    const match = await lookupContactByPhone(db, ACC, '5598990001111')
    expect(match.status).toBe('ambiguous')
  })

  it('nunca enxerga outra conta', async () => {
    const { db } = memoryDb({ contacts: [contact('x', '5598990001111', 'outra')] })
    expect(await lookupContactByPhone(db, ACC, '5598990001111')).toEqual({ status: 'none' })
  })

  it('falha de consulta não vira "não existe"', async () => {
    const m = withContacts('5598990001111')
    m.failOnce('contacts', 'select')
    await expect(lookupContactByPhone(m.db, ACC, '5598990001111')).rejects.toBeTruthy()
  })

  it('lote grande é dividido e mantém a ordem', async () => {
    const phones = Array.from({ length: 700 }, (_, i) => `5598990${String(i).padStart(6, '0')}`)
    const { db } = withContacts(...phones)
    const found = await lookupContactsByPhones(db, ACC, phones)
    expect(found.map((m) => (m.status === 'exact' ? m.contact.id : null))).toEqual(phones.map((_, i) => `c${i}`))
  })
})

describe('findOrCreateContactByPhone', () => {
  const input = { accountId: ACC, userId: 'u', phone: '5598990001111', name: 'Ana' }

  it('ambíguo: cria com o número exato, preserva os antigos e passa a ser determinístico', async () => {
    const m = withContacts('98990001111', '559890001111')
    const before = structuredClone(m.rows('contacts'))

    const first = await findOrCreateContactByPhone(m.db, input)
    const second = await findOrCreateContactByPhone(m.db, input)

    expect(first.status).toBe('created')
    expect(second).toMatchObject({ status: 'found', contact: { phone: '5598990001111' } })
    expect(m.rows('contacts').slice(0, 2)).toEqual(before)
    expect(m.rows('contacts')).toHaveLength(3)
  })

  it('entregas simultâneas criam um só contato', async () => {
    const m = memoryDb()
    const results = await Promise.all([1, 2, 3].map(() => findOrCreateContactByPhone(m.db, input)))
    expect(results.map((r) => r.status).sort()).toEqual(['created', 'found', 'found'])
    expect(m.rows('contacts')).toHaveLength(1)
  })

  it('repete a consulta uma vez; se falhar de novo, não cria nada', async () => {
    const m = withContacts('5598990001111')
    m.failOnce('contacts', 'select')
    expect((await findOrCreateContactByPhone(m.db, input)).status).toBe('found')
    m.failOnce('contacts', 'select')
    m.failOnce('contacts', 'select')
    expect((await findOrCreateContactByPhone(m.db, input)).status).toBe('failed')
    expect(m.writes).toEqual([])
  })
})

describe('recebimento pela UAZAPI', () => {
  const receive = (db: ReturnType<typeof memoryDb>['db'], phone: string, id = 'ext-1') =>
    persistInboundTextMessage({
      db,
      accountId: ACC,
      configOwnerUserId: 'u',
      whatsappConfigId: 'cfg',
      parsed: { externalMessageId: id, phone, name: 'Ana', text: 'oi', occurredAt: '2026-01-01T00:00:00Z' },
    })
  const seed = () =>
    memoryDb({
      whatsapp_config: [{ id: 'cfg', account_id: ACC }],
      contacts: [contact('c-98', '+55 98 99000-1111')],
      conversations: [{ id: 'conv-98', account_id: ACC, contact_id: 'c-98', whatsapp_config_id: 'cfg' }],
      messages: [{ id: 'old', conversation_id: 'conv-98', message_id: 'old-ext', sender_type: 'customer' }],
    })

  it('sem o nono dígito: continua na conversa existente e preserva o id do provedor', async () => {
    const m = seed()
    expect(await receive(m.db, '559890001111')).toMatchObject({ outcome: 'persisted', conversationId: 'conv-98' })
    expect(m.rows('contacts')).toHaveLength(1)
    expect(m.rows('messages').map((x) => [x.conversation_id, x.message_id])).toEqual([
      ['conv-98', 'old-ext'],
      ['conv-98', 'ext-1'],
    ])
  })

  it('mesmo final em outro DDD: contato e conversa próprios, histórico intacto', async () => {
    const m = seed()
    const res = await receive(m.db, '5511990001111')
    expect(res).toMatchObject({ outcome: 'persisted', isFirstInboundMessage: true })
    expect(m.rows('contacts').map((c) => c.phone)).toEqual(['+55 98 99000-1111', '5511990001111'])
    expect(m.rows('messages').filter((x) => x.conversation_id === 'conv-98')).toHaveLength(1)
  })

  it('banco indisponível: devolve erro para a UAZAPI reenviar', async () => {
    const m = seed()
    m.failOnce('contacts', 'select')
    m.failOnce('contacts', 'select')
    expect(await receive(m.db, '5598990001111')).toEqual({ outcome: 'error', code: 'contact_failed' })
  })
})

describe('API pública', () => {
  const find = (db: ReturnType<typeof memoryDb>['db'], phone: string) => findOrCreateContact(db, ACC, 'u', { phone })

  it('aceita o número sem DDI para achar um contato existente', async () => {
    const { db } = withContacts('5598990001111')
    expect(await find(db, '(98) 99000-1111')).toEqual({ id: 'c0', created: false })
  })

  it('com "+" o DDI é respeitado', async () => {
    const { db } = withContacts('5534912345678')
    expect((await find(db, '+34 912 345 678')).created).toBe(true)
  })

  it('envio por número com mesmo final em outro DDD abre outra conversa', async () => {
    const m = memoryDb({
      whatsapp_config: [{ id: 'cfg', account_id: ACC, user_id: 'u' }],
      contacts: [contact('c-98', '5598990001111')],
      conversations: [{ id: 'conv-98', account_id: ACC, contact_id: 'c-98' }],
    })
    expect(await resolveConversationByPhone(m.db, ACC, '+55 98 9000-1111')).toMatchObject({ conversationId: 'conv-98' })
    const other = await resolveConversationByPhone(m.db, ACC, '+55 11 99000-1111')
    expect(other.contactCreated).toBe(true)
    expect(other.conversationId).not.toBe('conv-98')
  })
})

describe('campanha por CSV', () => {
  it('reaproveita contatos da conta em qualquer grafia e cria só os que faltam', async () => {
    const m = withContacts('+55 98 99000-1111')
    const audience = await resolveCsvAudience(m.db, {
      accountId: ACC,
      userId: 'outro-usuario',
      rows: [
        { phone: '5511990001111', name: 'SP' },
        { phone: '(98) 9000-1111' },
        { phone: '55 98 99000-1111' }, // mesma pessoa: uma mensagem só
      ],
    })
    expect(audience.map((c) => c.phone)).toEqual(['5511990001111', '+55 98 99000-1111'])
    expect(m.rows('contacts')).toHaveLength(2)
  })

  it('falha na consulta interrompe sem criar contatos', async () => {
    const m = memoryDb()
    m.failOnce('contacts', 'select')
    await expect(
      resolveCsvAudience(m.db, { accountId: ACC, userId: 'u', rows: [{ phone: '5511990001111' }] }),
    ).rejects.toThrow('Failed to look up CSV contacts')
    expect(m.writes).toEqual([])
  })
})
