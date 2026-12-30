// ============================================================
// Validação e normalização do telefone DIGITADO em um cadastro
// (formulário de Contato e "Nova conversa").
//
// Também define quais grafias representam o mesmo número; a busca de
// contatos por telefone (dedupe.ts) usa essas regras em todos os canais.
//
// Regras:
//   - com "+" ou "00": o DDI informado é respeitado, nunca trocado;
//   - sem DDI: só aceita número brasileiro com DDD válido, e o 55 é
//     acrescentado (a tela mostra o resultado antes de salvar);
//   - qualquer outro caso é recusado com um motivo específico, em vez
//     de adivinhar o país.
// ============================================================

import { isValidE164 } from '@/lib/whatsapp/phone-utils';

/** DDDs em uso no Brasil (Anatel). */
const BR_AREA_CODES = new Set(
  (
    '11 12 13 14 15 16 17 18 19 21 22 24 27 28 31 32 33 34 35 37 38 ' +
    '41 42 43 44 45 46 47 48 49 51 53 54 55 61 62 63 64 65 66 67 68 69 ' +
    '71 73 74 75 77 79 81 82 83 84 85 86 87 88 89 91 92 93 94 95 96 97 98 99'
  ).split(' '),
);

export type PhoneInputError =
  | 'required'
  | 'invalid_characters'
  | 'missing_area_code'
  | 'missing_country_code'
  | 'invalid_br'
  | 'invalid';

/** Chaves de mensagem em `Contacts.form`. */
export const PHONE_ERROR_MESSAGE_KEY = {
  required: 'phoneRequired',
  invalid_characters: 'phoneInvalidCharacters',
  missing_area_code: 'phoneMissingAreaCode',
  missing_country_code: 'phoneMissingCountryCode',
  invalid_br: 'phoneInvalidBr',
  invalid: 'phoneInvalid',
} as const satisfies Record<PhoneInputError, string>;

export type PhoneInputResult =
  | {
      ok: true;
      /** Forma gravada: "+" seguido de DDI, DDD e número. */
      e164: string;
      /** Só dígitos, como em contacts.phone_normalized (022). */
      digits: string;
      /** Forma legível para conferência na tela. */
      display: string;
    }
  | { ok: false; error: PhoneInputError };

/** DDD + número (10 ou 11 dígitos), sem DDI. */
function isBrazilianNational(national: string): boolean {
  if (!BR_AREA_CODES.has(national.slice(0, 2))) return false;
  // Celular com nono dígito, ou número de 8 dígitos (fixo, ou celular
  // na forma antiga, que o WhatsApp ainda usa em alguns DDDs).
  return /^\d{2}(9\d{8}|[2-9]\d{7})$/.test(national);
}

function accept(digits: string): PhoneInputResult {
  let display = `+${digits}`;
  if (digits.startsWith('55')) {
    const ddd = digits.slice(2, 4);
    const line = digits.slice(4);
    display = `+55 (${ddd}) ${line.slice(0, -4)}-${line.slice(-4)}`;
  }
  return { ok: true, e164: `+${digits}`, digits, display };
}

export function parsePhoneInput(raw: string): PhoneInputResult {
  // Números colados do WhatsApp trazem marcas invisíveis de direção.
  const text = raw.replace(/[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g, '').trim();
  if (!text) return { ok: false, error: 'required' };
  if (!/^\+?[\d\s().\-/\u2010-\u2015]+$/.test(text)) {
    return { ok: false, error: 'invalid_characters' };
  }

  let digits = text.replace(/\D/g, '');
  if (!digits) return { ok: false, error: 'invalid_characters' };

  let hasCountryCode = text.startsWith('+');
  if (!hasCountryCode && digits.startsWith('00')) {
    hasCountryCode = true;
    digits = digits.slice(2);
  }

  if (hasCountryCode) {
    if (digits.startsWith('55')) {
      // "+55 (0) 98 …": o zero de discagem nacional não faz parte do número.
      const national = digits.slice(2).replace(/^0/, '');
      return isBrazilianNational(national)
        ? accept(`55${national}`)
        : { ok: false, error: 'invalid_br' };
    }
    return isValidE164(digits) ? accept(digits) : { ok: false, error: 'invalid' };
  }

  // "55" seguido de DDD + número. Com 10/11 dígitos, 55 é o próprio DDD (RS).
  if (
    (digits.length === 12 || digits.length === 13) &&
    digits.startsWith('55') &&
    isBrazilianNational(digits.slice(2))
  ) {
    return accept(digits);
  }

  const national = digits.replace(/^0/, '');
  if (isBrazilianNational(national)) return accept(`55${national}`);
  if (national.length === 8 || national.length === 9) {
    return { ok: false, error: 'missing_area_code' };
  }
  return { ok: false, error: national.length < 8 ? 'invalid' : 'missing_country_code' };
}

/** Celulares ganharam o nono dígito; fixo (2–5) nunca é equiparado. */
function ninthDigitVariant(line: string): string | null {
  if (/^9[6-9]\d{7}$/.test(line)) return line.slice(1);
  if (/^[6-9]\d{7}$/.test(line)) return `9${line}`;
  return null;
}

/**
 * Outras grafias, já gravadas, que representam o MESMO número: com ou
 * sem o nono dígito, com ou sem o 55 (cadastros antigos) e com o zero
 * de discagem nacional. O DDD sempre participa — nunca compara só o
 * final do número. Números de outros países não têm grafia alternativa.
 */
export function equivalentPhoneKeys(digits: string): string[] {
  if (!digits.startsWith('55') || !isBrazilianNational(digits.slice(2))) return [];
  const ddd = digits.slice(2, 4);
  const line = digits.slice(4);
  const variant = ninthDigitVariant(line);

  const nationals = [ddd + line, ...(variant ? [ddd + variant] : [])];
  return nationals
    .flatMap((n) => [`55${n}`, n, `550${n}`, `0${n}`])
    .filter((key) => key !== digits);
}

/**
 * Interpreta `raw` como número brasileiro sem DDI, devolvendo-o com o
 * 55, ou null. Só para texto informado por pessoas ou sistemas externos
 * (CSV, API): o número entregue pelo WhatsApp sempre traz o DDI, e ali
 * "51 9…" é Peru, não Porto Alegre.
 */
export function brazilianDigitsWithoutCountryCode(raw: string): string | null {
  if (raw.trim().startsWith('+')) return null;
  const national = raw.replace(/\D/g, '').replace(/^0(?!0)/, '');
  return isBrazilianNational(national) ? `55${national}` : null;
}

/** Mesma chave para todas as grafias do mesmo número em um arquivo CSV. */
export function phoneIdentityKey(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  const full = brazilianDigitsWithoutCountryCode(raw) ?? digits;
  return [full, ...equivalentPhoneKeys(full)].sort()[0];
}
