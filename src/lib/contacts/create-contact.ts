// ============================================================
// Cadastro manual de contato: verifica duplicidade e só então grava.
//
// Fica fora do componente para ser testável sem DOM. Usa sempre o
// client do próprio usuário: RLS (contacts_insert) e o índice único
// (account_id, phone_normalized) da 022 continuam sendo a autoridade.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { isUniqueViolation, type ExistingContact } from '@/lib/contacts/dedupe';
import { equivalentPhoneKeys } from '@/lib/contacts/phone-input';

export interface PhoneDuplicate {
  contact: ExistingContact;
  /** true = mesmos dígitos; false = outra grafia do mesmo número. */
  exact: boolean;
}

/**
 * Procura quem já usa este número na conta. Lança em caso de falha:
 * "não consegui verificar" nunca pode virar "não existe".
 */
export async function findPhoneDuplicate(
  db: SupabaseClient,
  accountId: string,
  digits: string,
): Promise<PhoneDuplicate | null> {
  const { data, error } = await db
    .from('contacts')
    .select('id, name, phone, phone_normalized')
    .eq('account_id', accountId)
    .in('phone_normalized', [digits, ...equivalentPhoneKeys(digits)]);
  if (error) throw error;

  const rows = (data ?? []) as ExistingContact[];
  const exact = rows.find((r) => r.phone_normalized === digits);
  if (exact) return { contact: exact, exact: true };
  return rows[0] ? { contact: rows[0], exact: false } : null;
}

export type ContactWriteError = 'forbidden' | 'network' | 'failed';

/** Chaves de mensagem em `Contacts.form`. */
export const WRITE_ERROR_MESSAGE_KEY = {
  forbidden: 'toastForbidden',
  network: 'toastNetwork',
  failed: 'toastError',
} as const satisfies Record<ContactWriteError, string>;

export function classifyWriteError(error: unknown): ContactWriteError {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  if (code === '42501') return 'forbidden';
  if (!code && /fetch|network|load failed/i.test(message ?? '')) return 'network';
  return 'failed';
}

export type CreateContactResult =
  | { status: 'created'; id: string }
  | { status: 'duplicate'; duplicate: PhoneDuplicate | null }
  | { status: 'check_failed' }
  | { status: 'write_failed'; reason: ContactWriteError };

export interface CreateContactInput {
  accountId: string;
  userId: string;
  phone: { e164: string; digits: string };
  name?: string | null;
  email?: string | null;
  company?: string | null;
  /** O usuário já viu o aviso de grafia equivalente e confirmou. */
  allowEquivalent?: boolean;
}

export async function createContact(
  db: SupabaseClient,
  input: CreateContactInput,
): Promise<CreateContactResult> {
  const { accountId, userId, phone } = input;

  let duplicate: PhoneDuplicate | null;
  try {
    duplicate = await findPhoneDuplicate(db, accountId, phone.digits);
  } catch (err) {
    console.error('[contacts] duplicate check failed:', (err as { code?: string })?.code);
    return { status: 'check_failed' };
  }
  if (duplicate && (duplicate.exact || !input.allowEquivalent)) {
    return { status: 'duplicate', duplicate };
  }

  let failure: unknown;
  try {
    const { data, error } = await db
      .from('contacts')
      .insert({
        user_id: userId,
        account_id: accountId,
        name: input.name?.trim() || null,
        phone: phone.e164,
        email: input.email?.trim() || null,
        company: input.company?.trim() || null,
      })
      .select('id')
      .single();
    if (!error && data) return { status: 'created', id: data.id as string };
    failure = error;
  } catch (err) {
    failure = err;
  }

  // Outra aba ou atendente gravou entre a verificação e o insert.
  if (isUniqueViolation(failure)) {
    const raced = await findPhoneDuplicate(db, accountId, phone.digits).catch(() => null);
    return { status: 'duplicate', duplicate: raced };
  }

  console.error('[contacts] insert failed:', (failure as { code?: string })?.code);
  return { status: 'write_failed', reason: classifyWriteError(failure) };
}

/**
 * Trava síncrona contra envios simultâneos. O `disabled` do botão só
 * vale após o próximo render; dois cliques no mesmo instante passariam.
 */
export function createSubmitLock() {
  let busy = false;
  return async function runExclusive(task: () => Promise<void>): Promise<boolean> {
    if (busy) return false;
    busy = true;
    try {
      await task();
      return true;
    } finally {
      busy = false;
    }
  };
}
