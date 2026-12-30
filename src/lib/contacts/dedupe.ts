import type { SupabaseClient } from "@supabase/supabase-js";
import {
  brazilianDigitsWithoutCountryCode,
  equivalentPhoneKeys,
  phoneIdentityKey,
} from "@/lib/contacts/phone-input";
import { normalizePhone } from "@/lib/whatsapp/phone-utils";

/**
 * Identificação de contatos por telefone — regra única para webhooks
 * (Meta e UAZAPI), API pública, campanhas, CSV e cadastro manual:
 *
 *   1. mesmos dígitos (contacts.phone_normalized, migration 022);
 *   2. senão, outra grafia do mesmo número brasileiro, no mesmo DDD
 *      (equivalentPhoneKeys);
 *   3. senão, não é o mesmo contato.
 *
 * O final do número sozinho nunca identifica ninguém. Quando mais de um
 * contato serve no passo 2, o resultado é "ambiguous" e nenhum é escolhido.
 */

/** Canonical de-dup key for a phone string (digits only). */
export function normalizeKey(phone: string): string {
  return normalizePhone(phone);
}

/** Minimal shape we need back from a contacts lookup. */
export interface ExistingContact {
  id: string;
  phone: string;
  name?: string | null;
  [key: string]: unknown;
}

export type PhoneMatch =
  | { status: "exact" | "equivalent"; contact: ExistingContact }
  | { status: "ambiguous"; contacts: ExistingContact[] }
  | { status: "none" };

export interface PhoneLookupOptions {
  /**
   * O telefone foi informado por alguém que pode ter omitido o 55 (API,
   * CSV). Nunca usar com números entregues pelo WhatsApp.
   */
  mayOmitCountryCode?: boolean;
}

// Mantém a URL do PostgREST abaixo de ~8 KB. O índice único por conta
// garante no máximo uma linha por chave, longe do limite de 1.000.
const KEYS_PER_QUERY = 300;
const PARALLEL_QUERIES = 4;

function equivalentKeysOf(phone: string, options: PhoneLookupOptions): string[] {
  const digits = normalizePhone(phone);
  const completed = options.mayOmitCountryCode
    ? brazilianDigitsWithoutCountryCode(phone)
    : null;
  return completed
    ? [completed, ...equivalentPhoneKeys(completed)].filter((k) => k !== digits)
    : equivalentPhoneKeys(digits);
}

/** "+98…" foi gravado com DDI explícito: não é um DDD 98 sem o 55. */
function hasOtherCountryCode(row: ExistingContact): boolean {
  return /^\s*\+(?!55)/.test(row.phone);
}

/**
 * Procura vários telefones de uma vez; o resultado segue a ordem de
 * `phones`. Lança se a consulta falhar: "não consegui verificar" nunca
 * pode virar "não existe".
 */
export async function lookupContactsByPhones(
  db: SupabaseClient,
  accountId: string,
  phones: string[],
  options: PhoneLookupOptions = {},
): Promise<PhoneMatch[]> {
  const wanted = phones.map((phone) => ({
    digits: normalizePhone(phone),
    equivalents: equivalentKeysOf(phone, options),
  }));
  const keys = [
    ...new Set(wanted.flatMap((w) => (w.digits ? [w.digits, ...w.equivalents] : []))),
  ];

  const chunks: string[][] = [];
  for (let i = 0; i < keys.length; i += KEYS_PER_QUERY) {
    chunks.push(keys.slice(i, i + KEYS_PER_QUERY));
  }

  const byKey = new Map<string, ExistingContact>();
  for (let i = 0; i < chunks.length; i += PARALLEL_QUERIES) {
    const results = await Promise.all(
      chunks.slice(i, i + PARALLEL_QUERIES).map((chunk) =>
        db
          .from("contacts")
          .select("*")
          .eq("account_id", accountId)
          .in("phone_normalized", chunk),
      ),
    );
    for (const { data, error } of results) {
      if (error) throw error;
      for (const row of (data ?? []) as ExistingContact[]) {
        byKey.set(String(row.phone_normalized ?? normalizePhone(row.phone)), row);
      }
    }
  }

  return wanted.map(({ digits, equivalents }): PhoneMatch => {
    const exact = digits ? byKey.get(digits) : undefined;
    if (exact) return { status: "exact", contact: exact };

    const rows = equivalents
      .map((key) => byKey.get(key))
      .filter((row): row is ExistingContact => !!row && !hasOtherCountryCode(row));
    if (rows.length === 0) return { status: "none" };
    if (rows.length === 1) return { status: "equivalent", contact: rows[0] };
    return { status: "ambiguous", contacts: rows };
  });
}

export async function lookupContactByPhone(
  db: SupabaseClient,
  accountId: string,
  phone: string,
  options: PhoneLookupOptions = {},
): Promise<PhoneMatch> {
  const [match] = await lookupContactsByPhones(db, accountId, [phone], options);
  return match;
}

export type FindOrCreateContactResult =
  | { status: "found" | "created"; contact: ExistingContact }
  | { status: "failed"; error: unknown };

/**
 * Encontra ou cria o contato de um número, para os canais sem uma pessoa
 * na tela que possa decidir (webhooks e API).
 *
 * Se for ambíguo, cria um contato com o número exato recebido: a
 * mensagem não se perde nem vai para um contato escolhido ao acaso, e as
 * próximas caem nele por correspondência exata. Nenhum contato existente
 * é unido, alterado ou excluído.
 */
export async function findOrCreateContactByPhone(
  db: SupabaseClient,
  input: {
    accountId: string;
    userId: string;
    /** Texto original; é gravado só com dígitos. */
    phone: string;
    name: string;
    email?: string | null;
    company?: string | null;
  },
  options: PhoneLookupOptions = {},
): Promise<FindOrCreateContactResult> {
  const { accountId, userId, phone, name, ...extra } = input;
  const digits = normalizePhone(phone);
  if (!digits) return { status: "failed", error: new Error("empty phone") };
  const lookup = () => lookupContactByPhone(db, accountId, phone, options);

  let match: PhoneMatch;
  try {
    // Uma segunda tentativa: a Meta já recebeu 200 e não reenviaria.
    match = await lookup().catch(lookup);
  } catch (error) {
    return { status: "failed", error };
  }
  if (match.status === "exact" || match.status === "equivalent") {
    return { status: "found", contact: match.contact };
  }
  if (match.status === "ambiguous") {
    console.warn(
      "[contacts] ambiguous phone match, using the exact number instead:",
      match.contacts.map((c) => c.id),
    );
  }

  const { data, error } = await db
    .from("contacts")
    .insert({ account_id: accountId, user_id: userId, phone: digits, name, ...extra })
    .select()
    .single();
  if (!error && data) return { status: "created", contact: data as ExistingContact };

  // Outra entrega simultânea criou o mesmo número entre a busca e o insert.
  if (isUniqueViolation(error)) {
    const raced = await lookup().catch(() => null);
    if (raced?.status === "exact") return { status: "found", contact: raced.contact };
  }
  return { status: "failed", error };
}

/**
 * True for a Postgres unique-constraint violation (SQLSTATE 23505).
 * Used as the backstop when the DB unique index rejects a racing or
 * format-equal insert that slipped past the in-app check.
 */
export function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return (error as { code?: string }).code === "23505";
}

/**
 * De-duplicate parsed CSV rows by phone, keeping the first occurrence of
 * each — including other spellings of the same Brazilian number. Rows
 * with no digits are dropped (they can't be a valid contact). Returns
 * the unique rows plus the count removed as in-file duplicates.
 */
export function dedupeByPhone<T extends { phone: string }>(
  rows: T[],
): { unique: T[]; duplicates: number } {
  const seen = new Set<string>();
  const unique: T[] = [];

  for (const row of rows) {
    if (!normalizeKey(row.phone)) continue;
    const key = phoneIdentityKey(row.phone);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(row);
  }

  return { unique, duplicates: rows.length - unique.length };
}
