import { describe, expect, it } from 'vitest'
import { avanzaFormat } from '../formats/avanza'
import { detectFileFormat } from '../formats'

const header = 'Datum;Konto;Typ av transaktion;Värdepapper/beskrivning;Antal;Kurs;Belopp;Courtage;Valuta;ISIN;Resultat'

describe('avanza format', () => {
  it('detects the export header and parses cash movements', () => {
    const csv = [
      header,
      '2026-11-16;1234567;Uttag;Uttag till 9751-6125212;-;-;-39 000,00;-;SEK;-;-',
      '2026-11-10;1234567;Utdelning;Cadiz AB;100;1,50;150,00;-;SEK;SE0000000001;-',
      '2026-11-05;1234567;Köp;Paradox Interactive;10;200,00;-2 001,00;1,00;SEK;SE0008294953;-',
      '2026-11-01;1234567;Övrigt;Värdepappersöverföring;10;-;-;-;SEK;-;-',
    ].join('\n')
    expect(avanzaFormat.detect(csv, 'avanza.csv')).toBe(true)
    expect(detectFileFormat(csv, 'avanza.csv')?.id).toBe('avanza')
    const result = avanzaFormat.parse(csv)
    expect(result.transactions).toHaveLength(3)
    expect(result.transactions[0]).toMatchObject({ date: '2026-11-16', amount: -39000, description: 'Uttag: Uttag till 9751-6125212' })
    expect(result.transactions[1]).toMatchObject({ amount: 150, reference: 'SE0000000001', description: 'Utdelning: Cadiz AB' })
    expect(result.transactions[2].amount).toBe(-2001)
    expect(result.stats.skipped_rows).toBe(1)
    expect(result.account?.account_number).toBe('1234567')
    expect(result.date_from).toBe('2026-11-05')
    expect(result.date_to).toBe('2026-11-16')
  })

  it('reads the depå number the fetch worker tagged onto a name-only account', () => {
    const csv = [header, '2026-11-30;Hartmark Depå (4544920);Utlåningsränta;-;-;-;-0,85;-;SEK;-;-'].join('\n')
    const result = avanzaFormat.parse(csv)
    expect(result.account?.account_number).toBe('4544920')
    expect(result.transactions[0].amount).toBe(-0.85)
  })

  it('does not read digits in an account name as its number', () => {
    const csv = [header, '2026-11-30;Markus ISK 2;Insättning;-;-;-;10,00;-;SEK;-;-'].join('\n')
    expect(avanzaFormat.parse(csv).account).toBeNull()
  })

  it('refuses a file that mixes several Avanza accounts', () => {
    const csv = [header, '2026-11-16;1234567;Insättning;-;-;-;100,00;-;SEK;-;-', '2026-11-16;7654321;Insättning;-;-;-;5,00;-;SEK;-;-'].join('\n')
    const result = avanzaFormat.parse(csv)
    expect(result.transactions).toHaveLength(0)
    expect(result.issues[0].severity).toBe('error')
  })

  it('does not claim other banks’ files', () => {
    expect(avanzaFormat.detect('Kontonummer,123\n\nBokföringsdag,Beskrivning,Belopp,Saldo,Valuta\n', 'x.csv')).toBe(false)
    expect(avanzaFormat.detect('Datum;Text;Belopp\n', 'x.csv')).toBe(false)
  })
})
