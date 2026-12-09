/**
 * Cálculo da próxima geração do motor de recorrência (função pura).
 *
 * Sem Nest, sem DB, sem I/O: recebe a regra (linha de `regras_recorrencia`
 * nos formatos do CRUD genérico — datas "YYYY-MM-DD", hora "HH:MM:SS") e um
 * `desde: Date` injetado (relógio do chamador) e devolve a próxima
 * ocorrência, ou `null` quando a regra está encerrada.
 *
 * Semântica (aceite — macro 4, subtarefa 1):
 * - diária: todo dia na `horaDoDia`, a partir de `dataInicio`;
 * - semanal: somente nos dias de `diasSemana` (0–6, 0 = domingo) na `horaDoDia`;
 * - mensal: 1 ocorrência por mês, no dia de `dataInicio`, com clamp ao último
 *   dia do mês quando o dia não existe (ex.: dia 31 em fevereiro);
 * - `horaDoDia` NULL = 00:00;
 * - idempotência: a ocorrência é ESTRICTAMENTE posterior a `desde` — reavaliar
 *   no próprio instante de geração não duplica (o agendador usa `proximaGeracao`
 *   como cursor; restart não gera duas instâncias para o mesmo ciclo);
 * - `dataFim` NULL = geração contínua; preenchida = a última ocorrência é a do
 *   próprio dia de `dataFim` (ou do clamp mensal nesse dia); ocorrência
 *   posterior a `dataFim` retorna `null` (encerramento).
 *
 * Datas são trabalhadas em horário LOCAL do processo (construtores locais de
 * `Date`); a suíte raiz roda com TZ=UTC (vitest.config.ts).
 *
 * Regressão 2026-12-09 (tarefa fix-recorrencia-iso-split-1, subtarefa 2): o
 * driver (mysql2 sem `dateStrings`) pode entregar as colunas como `Date` em
 * vez de string — o parse central é `parseColunaData`/`parseColunaHora` de
 * `datetime-colunas.ts` (arquivo irmão; nunca daqui para `apps/api`), que
 * aceitam string|Date|null sem `.split` cru.
 */
import type { RegraRecorrencia } from "./tipos"
import { parseColunaData, parseColunaHora } from "./datetime-colunas"

function inicioDoDia(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate())
}

function adicionarDias(d: Date, dias: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + dias)
}

/** Última data do mês de (ano, mes0): `Date(ano, mes0+1, 0)` = último dia. */
function ultimoDiaDoMes(ano: number, mes0: number): number {
  return new Date(ano, mes0 + 1, 0).getDate()
}

/**
 * Encerramento: ocorrência cujo dia ultrapassa `dataFim` → `null`.
 * Dia da ocorrência (meia-noite local) comparado com `dataFim` (meia-noite).
 * `parseColunaData` normaliza string|Date e devolve `null` para NULL/inválida
 * (regra sem fim → geração contínua, sem lançar).
 */
function encerrada(t: Date, dataFim: string | Date | null): Date | null {
  const fim = parseColunaData(dataFim)
  if (fim !== null && inicioDoDia(t) > fim) return null
  return t
}

/**
 * Próxima geração da regra a partir de `desde`.
 *
 * @param regra linha de `regras_recorrencia` (validada por `validarRegra`).
 * @param desde cursor do chamador (agora do agendador ou `proximaGeracao`
 * atual); a ocorrência retornada é estritamente posterior a `desde`.
 * @returns próxima ocorrência em horário local, ou `null` (encerrada / sem
 * dia da semana selecionado — impossível após validação).
 */
export function calcularProximaGeracao(regra: RegraRecorrencia, desde: Date): Date | null {
  // Fallback 1970-01-01 preserva os defaults do parse anterior quando a
  // coluna vem ausente/inválida (domínio exige dataInicio; o aguentar é só
  // para não lançar sobre variação do driver).
  const inicio = parseColunaData(regra.dataInicio) ?? new Date(1970, 0, 1)
  const hora = parseColunaHora(regra.horaDoDia)

  if (regra.frequencia === "diaria") {
    // Primeiro dia em {dataInicio, dia(desde)} com horário na `horaDoDia`,
    // estritamente depois de `desde`.
    let dia = inicioDoDia(desde)
    if (dia < inicio) dia = inicio
    let ocorrencia = new Date(dia.getFullYear(), dia.getMonth(), dia.getDate(), hora.h, hora.m, hora.s)
    if (ocorrencia <= desde) {
      dia = adicionarDias(dia, 1)
      ocorrencia = new Date(dia.getFullYear(), dia.getMonth(), dia.getDate(), hora.h, hora.m, hora.s)
    }
    return encerrada(ocorrencia, regra.dataFim)
  }

  if (regra.frequencia === "semanal") {
    const dias = new Set(regra.diasSemana ?? [])
    let dia = inicioDoDia(desde)
    if (dia < inicio) dia = inicio
    // No máximo 8 iterações: `dias` não vazia garante acerto em ≤7 dias.
    for (let i = 0; i < 8; i++) {
      if (dias.has(dia.getDay())) {
        const ocorrencia = new Date(dia.getFullYear(), dia.getMonth(), dia.getDate(), hora.h, hora.m, hora.s)
        if (ocorrencia > desde) return encerrada(ocorrencia, regra.dataFim)
      }
      dia = adicionarDias(dia, 1)
    }
    return null
  }

  // mensal: 1 por mês, no dia de `dataInicio`, com clamp ao último dia do mês.
  const diaInicio = inicio.getDate()
  const base = inicioDoDia(desde)
  const fimMes = new Date(base.getFullYear(), base.getMonth() + 1, 0).getDate()
  const diaNoMesDesde = Math.min(diaInicio, fimMes)
  // Se o clamp do mês corrente é ANTERIOR ao dia real no mês (ex.: desde no
  // dia 28/02 com diaInicio 31), a ocorrência do mês corrente já passou —
  // começar no próximo mês evita falso acerto.
  let ano = base.getFullYear()
  let mes0 = base.getMonth()
  const primeiroDiaCandidato = new Date(ano, mes0, diaNoMesDesde)
  if (primeiroDiaCandidato < base) {
    mes0 += 1
    if (mes0 > 11) {
      mes0 = 0
      ano += 1
    }
  }
  if (inicioDoDia(new Date(ano, mes0, 1)) < inicio) {
    ano = inicio.getFullYear()
    mes0 = inicio.getMonth()
  }
  for (let i = 0; i < 24; i++) {
    const ultimo = ultimoDiaDoMes(ano, mes0)
    const dia = Math.min(diaInicio, ultimo)
    const ocorrencia = new Date(ano, mes0, dia, hora.h, hora.m, hora.s)
    if (ocorrencia > desde) return encerrada(ocorrencia, regra.dataFim)
    mes0 += 1
    if (mes0 > 11) {
      mes0 = 0
      ano += 1
    }
  }
  return null
}
