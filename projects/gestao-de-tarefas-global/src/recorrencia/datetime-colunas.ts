/**
 * Helper canônico de colunas de data/hora (funções puras — sem Nest, sem DB).
 *
 * BUG 2026-12-09 (tarefa 1241/recorrência): `RecorrenciaAgendadorService`
 * lançava `TypeError: iso.split is not a function` a cada tick porque o
 * driver Drizzle/mysql2 entrega colunas `date`/`time` como `Date` (ou NULL)
 * em vez de string ISO — e o código fazia `iso.split(...)` direto.
 *
 * Este arquivo centraliza o parse EXPLÍCITO das três representações possíveis
 * de cada coluna (`string`, `Date`, `null`/`undefined`/inválida) e os
 * formatadores de ida para a normalização de fronteira no repositório:
 *
 * - `parseColunaData` — "YYYY-MM-DD" | "YYYY-MM-DD HH:MM:SS" | ISO com "T"
 *   | `Date` cru (mysql2) → `Date` à meia-noite LOCAL; null/inválida → null;
 * - `parseColunaHora` — "HH:MM:SS" | "HH:MM" | `Date` (horas locais)
 *   → componentes {h, m, s}; null/inválida → {0, 0, 0};
 * - `parseColunaDatetime` — tolerante a "YYYY-MM-DD HH:MM:SS", ISO com "T",
 *   `toString()` de `Date` ("Tue Dec 09 2026 ... GMT-0300") e `Date` cru;
 * - `formatarDataMysql`/`formatarHoraMysql` — ida `Date` → texto de coluna
 *   ("YYYY-MM-DD" e "HH:MM:SS" em horário LOCAL do processo).
 *
 * Regra de segurança contra o TypeError: internamente `.split` SÓ é usado
 * após guard de `typeof valor === "string"`; qualquer outra coisa vai pelo
 * parser numérico de componentes. Null/undefined/valor inválido nunca lança.
 */

/** `Date` → "MM"/"dd"/"HH"... com zero à esquerda (helper interno). */
function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

/** Guard: valor é string não-vazia? (único ponto que habilita `.split`) */
function ehStringNaoVazia(valor: unknown): valor is string {
  return typeof valor === "string" && valor.length > 0
}

/**
 * Parse de data de coluna: `"YYYY-MM-DD"` | `"YYYY-MM-DD HH:MM:SS"` |
 * ISO com "T" | `Date` cru do mysql2.
 *
 * @returns `Date` à meia-noite LOCAL (componentes `getFullYear/getMonth/
 * getDate` no caso `Date`; componentes numéricos no caso string sem "T");
 * `null` para null/undefined/string inválida.
 */
export function parseColunaData(
  valor: string | Date | null | undefined,
): Date | null {
  if (valor === null || valor === undefined) return null
  if (valor instanceof Date) {
    if (Number.isNaN(valor.getTime())) return null
    return new Date(valor.getFullYear(), valor.getMonth(), valor.getDate())
  }
  if (!ehStringNaoVazia(valor)) return null
  // Único caminho que usa .split — protegido pelo guard typeof acima.
  const semT = valor.includes("T") ? valor : valor.replace(" ", "T")
  const partes = semT.split("T")[0]!.split("-").map(Number)
  const ano = partes[0]
  const mes = partes[1]
  const dia = partes[2]
  if (
    ano === undefined ||
    mes === undefined ||
    dia === undefined ||
    !Number.isFinite(ano) ||
    !Number.isFinite(mes) ||
    !Number.isFinite(dia)
  ) {
    return null
  }
  const d = new Date(ano, mes - 1, dia)
  if (Number.isNaN(d.getTime())) return null
  return d
}

/** Componentes de hora; NULL/inválido = 00:00:00. */
export interface ColunaHora {
  h: number
  m: number
  s: number
}

/**
 * Parse de hora de coluna: `"HH:MM:SS"` | `"HH:MM"` | `Date` (usa as horas
 * LOCAIS do `Date` — convenção do mysql2 para colunas `time`).
 *
 * @returns componentes `{h, m, s}`; `{0, 0, 0}` para null/undefined/inválida.
 */
export function parseColunaHora(
  valor: string | Date | null | undefined,
): ColunaHora {
  if (valor === null || valor === undefined) return { h: 0, m: 0, s: 0 }
  if (valor instanceof Date) {
    if (Number.isNaN(valor.getTime())) return { h: 0, m: 0, s: 0 }
    return { h: valor.getHours(), m: valor.getMinutes(), s: valor.getSeconds() }
  }
  if (!ehStringNaoVazia(valor)) return { h: 0, m: 0, s: 0 }
  const partes = valor.split(":").map(Number)
  const h = partes[0]
  const m = partes[1]
  const s = partes[2]
  if (h === undefined || !Number.isFinite(h)) return { h: 0, m: 0, s: 0 }
  return {
    h,
    m: m !== undefined && Number.isFinite(m) ? m : 0,
    s: s !== undefined && Number.isFinite(s) ? s : 0,
  }
}

/**
 * Parse de datetime de coluna: tolerante a `"YYYY-MM-DD HH:MM:SS"`,
 * ISO com "T", `toString()` de `Date` ("Tue Dec 09 2026 10:30:00 GMT-0300")
 * e `Date` cru do mysql2.
 *
 * @returns `Date` local equivalente; `null` para null/undefined/inválida.
 */
export function parseColunaDatetime(
  valor: string | Date | null | undefined,
): Date | null {
  if (valor === null || valor === undefined) return null
  if (valor instanceof Date) {
    return Number.isNaN(valor.getTime()) ? null : valor
  }
  if (!ehStringNaoVazia(valor)) return null
  // Tenta o caminho canônico primeiro: data + hora separados por "T" ou " ".
  // IMPORTANTE: "Wed Dec 09 2026 14:30:45 GMT+0000" (toString de Date) tem
  // "T" dentro de "GMT" — o split ingênuo quebraria. Detecta o formato
  // toString antes.
  const matchToString = valor.match(
    /^[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{4})\s+(\d{2}):(\d{2}):(\d{2})/
  )
  if (matchToString) {
    // "Wed Dec 09 2026 14:30:45 GMT+0000"
    const meses: Record<string, number> = {
      Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
      Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
    }
    const mes = meses[matchToString[1]!]
    const dia = Number(matchToString[2])
    const ano = Number(matchToString[3])
    const h = Number(matchToString[4])
    const m = Number(matchToString[5])
    const s = Number(matchToString[6])
    if (
      mes === undefined ||
      Number.isNaN(dia) ||
      Number.isNaN(ano) ||
      Number.isNaN(h) ||
      Number.isNaN(m) ||
      Number.isNaN(s)
    ) {
      return null
    }
    return new Date(ano, mes, dia, h, m, s)
  }
  // Caminho canônico: data + hora separadas por "T" ou " ".
  const comT = valor.includes("T") ? valor : valor.replace(" ", "T")
  const partesDataHora = comT.split("T")
  const data = partesDataHora[0]!
  const horaStr = partesDataHora[1]
  if (horaStr !== undefined && horaStr.length > 0) {
    const d = parseColunaData(data)
    if (d === null) return null
    const hora = parseColunaHora(horaStr)
    return new Date(
      d.getFullYear(),
      d.getMonth(),
      d.getDate(),
      hora.h,
      hora.m,
      hora.s,
    )
  }
  // Sem hora: cai no parse de data (meia-noite local).
  return parseColunaData(data)
}

/** `Date` → "YYYY-MM-DD" local (formato de coluna `date` do MySQL). */
export function formatarDataMysql(d: Date): string {
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  )
}

/** `Date` → "HH:MM:SS" local (formato de coluna `time` do MySQL). */
export function formatarHoraMysql(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}
