/**
 * Utilitário de semana ISO (macro #11, guard-rails, subtarefa 1).
 *
 * Orçamento por semana ISO (REQ-F-010): `orcamentos.semana_iso` no formato
 * canônico `AAAA-WSS` (ex.: `2026-W49`) e a janela [início, fim] da semana
 * para as somas de `custo_real` que compõem `gasto_atual`.
 *
 * Regras (ISO-8601): semana começa na segunda-feira, termina no domingo;
 * a W01 de um ano ISO é a semana que contém a primeira quinta-feira do ano
 * gregoriano. Implementação 100% em UTC — independente do fuso do processo
 * (os specs do repo rodam com TZ=UTC; aqui nem isso é necessário).
 */
import type { JanelaSemanaIso } from "./tipos"

const MS_DIA = 86_400_000
const MS_SEMANA = 7 * MS_DIA
const FORMATO_SEMANA_ISO = /^(\d{4})-W(\d{2})$/

/** Dia da semana ISO: segunda=0 … domingo=6 (a partir do dia da semana JS). */
function diaSemanaIso(utc: Date): number {
  return (utc.getUTCDay() + 6) % 7
}

/**
 * Data → identificador da semana ISO a que ela pertence, ex.:
 * `semanaIsoDe(new Date("2026-12-05T12:00:00Z")) === "2026-W49"`.
 *
 * Aceita qualquer `Date` válida; o dia considerado é o dia UTC.
 */
export function semanaIsoDe(data: Date): string {
  if (!(data instanceof Date) || Number.isNaN(data.getTime())) {
    throw new TypeError(
      `semanaIsoDe exige uma Date válida (recebeu: ${String(data)})`,
    )
  }
  // Quarta-feira da semana corrente = quinta mais próxima do início da semana;
  // o ano ISO é o ano gregoriano dessa quinta.
  const quinta = new Date(
    Date.UTC(data.getUTCFullYear(), data.getUTCMonth(), data.getUTCDate()),
  )
  quinta.setUTCDate(quinta.getUTCDate() - diaSemanaIso(quinta) + 3)
  const anoIso = quinta.getUTCFullYear()

  // Primeira quinta-feira do ano ISO = quinta da semana de 4 de janeiro.
  const quatroJaneiro = new Date(Date.UTC(anoIso, 0, 4))
  const primeiraQuinta = new Date(
    Date.UTC(
      anoIso,
      0,
      quatroJaneiro.getUTCDate() - diaSemanaIso(quatroJaneiro) + 3,
    ),
  )

  const semana = 1 + Math.round((quinta.getTime() - primeiraQuinta.getTime()) / MS_SEMANA)
  return `${anoIso}-W${String(semana).padStart(2, "0")}`
}

/**
 * `AAAA-WSS` → `{ ano, semana }`. Rejeita formato inválido ou semana fora
 * de 1..53 (a existência exata da semana é conferida no round-trip de
 * `janelaDaSemanaIso`).
 */
export function parseSemanaIso(semanaIso: string): { ano: number; semana: number } {
  const m = FORMATO_SEMANA_ISO.exec(semanaIso ?? "")
  if (!m) {
    throw new Error(
      `Semana ISO inválida: "${semanaIso}" (esperado AAAA-WSS, ex.: 2026-W49)`,
    )
  }
  const ano = Number(m[1])
  const semana = Number(m[2])
  if (semana < 1 || semana > 53) {
    throw new Error(`Semana ISO fora de 1..53: "${semanaIso}"`)
  }
  return { ano, semana }
}

/**
 * Identificador da semana → janela [início, fim] em UTC:
 * `inicio` = segunda 00:00:00.000 (inclusivo),
 * `fim` = domingo 23:59:59.999 (inclusivo; seguro para `BETWEEN`).
 *
 * Valida existência da semana pelo round-trip: `2026-W54` (ano de 53
 * semanas) e `2025-W53` (inexistente) são rejeitados.
 */
export function janelaDaSemanaIso(semanaIso: string): JanelaSemanaIso {
  const { ano, semana } = parseSemanaIso(semanaIso)
  const quatroJaneiro = new Date(Date.UTC(ano, 0, 4))
  const segundaW01 = Date.UTC(
    ano,
    0,
    quatroJaneiro.getUTCDate() - diaSemanaIso(quatroJaneiro),
  )
  const inicio = new Date(segundaW01 + (semana - 1) * MS_SEMANA)
  const fim = new Date(inicio.getTime() + MS_SEMANA - 1)

  if (semanaIsoDe(inicio) !== semanaIso) {
    throw new Error(`Semana ISO inexistente: "${semanaIso}"`)
  }
  return { semanaIso, inicio, fim }
}

/** Conveniência: data → janela da semana ISO que a contém. */
export function janelaDaSemanaDe(data: Date): JanelaSemanaIso {
  return janelaDaSemanaIso(semanaIsoDe(data))
}
