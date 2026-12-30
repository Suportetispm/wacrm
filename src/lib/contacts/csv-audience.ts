import type { SupabaseClient } from '@supabase/supabase-js';

import { dedupeByPhone, lookupContactsByPhones, normalizeKey } from '@/lib/contacts/dedupe';
import type { Contact } from '@/types';

const INSERT_CHUNK = 200;

/**
 * Contatos de uma campanha enviada por CSV: reaproveita os que já existem
 * na conta e cria os que faltam, na ordem do arquivo. Um número ambíguo
 * recebe um contato próprio, com o número exato do arquivo.
 */
export async function resolveCsvAudience(
  db: SupabaseClient,
  input: {
    accountId: string;
    userId: string;
    rows: { phone: string; name?: string }[];
  },
): Promise<Contact[]> {
  const { accountId, userId } = input;
  const { unique } = dedupeByPhone(input.rows);

  const matches = await lookupContactsByPhones(
    db,
    accountId,
    unique.map((row) => row.phone),
    { mayOmitCountryCode: true },
  ).catch((err: { message?: string }) => {
    throw new Error(`Failed to look up CSV contacts: ${err.message}`);
  });

  const resolved = matches.map((m) =>
    m.status === 'exact' || m.status === 'equivalent'
      ? (m.contact as unknown as Contact)
      : null,
  );
  const missing = unique.filter((_, i) => !resolved[i]);

  const created = new Map<string, Contact>();
  for (let i = 0; i < missing.length; i += INSERT_CHUNK) {
    const { data, error } = await db
      .from('contacts')
      .insert(
        missing.slice(i, i + INSERT_CHUNK).map((row) => ({
          user_id: userId,
          account_id: accountId,
          phone: row.phone,
          name: row.name ?? null,
        })),
      )
      .select();
    if (error) throw new Error(`Failed to create CSV contacts: ${error.message}`);
    for (const c of (data ?? []) as Contact[]) created.set(normalizeKey(c.phone), c);
  }

  return unique
    .map((row, i) => resolved[i] ?? created.get(normalizeKey(row.phone)))
    .filter((c): c is Contact => !!c);
}
