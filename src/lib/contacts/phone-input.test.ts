import { describe, expect, it } from 'vitest'

import {
  brazilianDigitsWithoutCountryCode,
  equivalentPhoneKeys,
  parsePhoneInput,
  phoneIdentityKey,
} from './phone-input'

const digits = (raw: string) => {
  const r = parsePhoneInput(raw)
  return r.ok ? r.digits : r.error
}

describe('parsePhoneInput — Brasil', () => {
  it.each([
    ['98900001111', '5598900001111'],
    ['(98) 90000-1111', '5598900001111'],
    ['098 90000-1111', '5598900001111'],
    ['5598900001111', '5598900001111'],
    ['+55 (98) 90000-1111', '5598900001111'],
    ['+55 (0) 98 90000-1111', '5598900001111'],
    ['0055 98 90000-1111', '5598900001111'],
    ['\u202A+55 98 90000\u20111111\u202C', '5598900001111'],
    ['(11) 3000-1111', '551130001111'],
    ['559890001111', '559890001111'],
    // DDD 55 (RS): o prefixo aqui é DDD, não DDI.
    ['55 90000-1111', '5555900001111'],
    ['55 3300-1111', '555533001111'],
    ['55 55 3300-1111', '555533001111'],
  ])('%s → %s', (raw, expected) => {
    expect(digits(raw)).toBe(expected)
  })

  it('grava com + e mostra DDI e DDD para conferência', () => {
    expect(parsePhoneInput('98 90000-1111')).toEqual({
      ok: true,
      e164: '+5598900001111',
      digits: '5598900001111',
      display: '+55 (98) 90000-1111',
    })
  })
})

describe('parsePhoneInput — internacional', () => {
  it.each([
    ['+1 (415) 555-0123', '14155550123'],
    ['+351 912 000 111', '351912000111'],
    ['+34 912 000 111', '34912000111'],
    ['0034 912 000 111', '34912000111'],
    ['+370 639 00011', '37063900011'],
  ])('preserva o DDI de %s', (raw, expected) => {
    expect(digits(raw)).toBe(expected)
  })
})

describe('parsePhoneInput — recusados', () => {
  it.each([
    ['', 'required'],
    ['   ', 'required'],
    ['abc', 'invalid_characters'],
    ['98 90000-1111 ramal 2', 'invalid_characters'],
    ['98900001111 / +5511900002222', 'invalid_characters'],
    ['()', 'invalid_characters'],
    ['123', 'invalid'],
    ['90000-1111', 'missing_area_code'],
    ['3000-1111', 'missing_area_code'],
    ['20 90000-1111', 'missing_country_code'],
    ['14155550123', 'missing_country_code'],
    ['+55 20 90000-1111', 'invalid_br'],
    ['+55 98 80000-1111', 'invalid_br'],
    ['+55 98 9000-111', 'invalid_br'],
    ['+123', 'invalid'],
    ['+1234567890123456', 'invalid'],
  ])('%j → %s', (raw, expected) => {
    expect(digits(raw)).toBe(expected)
  })
})

describe('equivalentPhoneKeys', () => {
  it('cobre nono dígito e cadastros antigos sem 55, sempre com o DDD', () => {
    expect(equivalentPhoneKeys('5598990001111').sort()).toEqual(
      [
        '98990001111',
        '559890001111',
        '9890001111',
        // zero de discagem nacional
        '55098990001111',
        '098990001111',
        '5509890001111',
        '09890001111',
      ].sort(),
    )
    expect(equivalentPhoneKeys('559890001111')).toContain('5598990001111')
  })

  it('não equipara fixo a celular nem inventa grafia para outros países', () => {
    expect(equivalentPhoneKeys('551130001111')).toEqual([
      '1130001111',
      '5501130001111',
      '01130001111',
    ])
    expect(equivalentPhoneKeys('14155550123')).toEqual([])
  })

  it('nunca reduz a comparação aos últimos 8 dígitos', () => {
    for (const key of equivalentPhoneKeys('5598990001111')) expect(key).toMatch(/^(55)?0?98/)
  })
})

describe('número sem DDI informado por pessoas ou sistemas', () => {
  it('completa o 55 só sem "+" e com DDD válido', () => {
    expect(brazilianDigitsWithoutCountryCode('(98) 90000-1111')).toBe('5598900001111')
    expect(brazilianDigitsWithoutCountryCode('098 90000-1111')).toBe('5598900001111')
    expect(brazilianDigitsWithoutCountryCode('+34 912 345 678')).toBeNull()
    expect(brazilianDigitsWithoutCountryCode('5598900001111')).toBeNull()
  })

  it('todas as grafias do mesmo número têm a mesma chave; DDD ou DDI diferente, não', () => {
    const same = ['+55 98 99000-1111', '98990001111', '559890001111', '(098) 9000-1111']
    expect(new Set(same.map(phoneIdentityKey)).size).toBe(1)
    const different = ['5598990001111', '5511990001111', '+34990001111', '+34912345678', '5534912345678']
    expect(new Set(different.map(phoneIdentityKey)).size).toBe(different.length)
  })
})
