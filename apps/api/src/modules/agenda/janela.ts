/**
 * Janela fixa por canal (FR-05.2, macro #11, subtarefa 7/UC-04) — parser e
 * cálculo da PRÓXIMA janela como função pura (sem DB, sem NestJS).
 *
 * `canais.janela_padrao` (texto livre, ex.: "19:00", "19h", "19h30",
 * "seg,qua,sex 19:00" — o exemplo do UC-04). Regras:
 *  - hora aceita `HH:mm`, `HHh`, `HHhMM` (24h) ou inteiro avulso único ("19");
 *  - dias opcionais: nomes pt-BR (3 letras ou por extenso, sem acento) e/ou
 *    números ISO 1..7 (1=segunda … 7=domingo); sem dias ⇒ janela diária;
 *  - string sem hora válida NÃO configura janela (`null` → o chamador exige
 *    data explícita, conforme o escopo da subtarefa);
 *  - `proximaJanela` devolve o primeiro instante `>= aPartir` no dia/hora da
 *    janela (hoje se ainda vale; senão o próximo dia compatível).
 */

export interface JanelaFixa {
  /** 0–23 (hora local do servidor; persistência converte para UTC). */
  hora: number
  /** 0–59. */
  minuto: number
  /** Dias da semana em `getDay()` (0=dom … 6=sáb); `null` = diária. */
  dias: number[] | null
}

/** Nomes de dia pt-BR normalizados (sem acento, minúsculos) → `getDay()`. */
const NOMES_DIA: Readonly<Record<string, number>> = {
  dom: 0,
  domingo: 0,
  seg: 1,
  segunda: 1,
  segundafeira: 1,
  ter: 2,
  terca: 2,
  tercafeira: 2,
  qua: 3,
  quarta: 3,
  quartafeira: 3,
  qui: 4,
  quinta: 4,
  quintafeira: 4,
  sex: 5,
  sexta: 5,
  sextafeira: 5,
  sab: 6,
  sabado: 6,
}

/** Nº ISO (1=seg … 7=dom) → `getDay()` JS. */
function isoParaGetDay(iso: number): number | null {
  if (iso === 7) return 0
  if (iso >= 1 && iso <= 6) return iso
  return null
}

/**
 * `canais.janela_padrao` → `JanelaFixa`, ou `null` quando não configura uma
 * janela utilizável (sem hora, hora/minuto fora do intervalo).
 */
export function parseJanela(bruto: string | null | undefined): JanelaFixa | null {
  if (typeof bruto !== "string") return null
  const texto = bruto
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
  if (!texto) return null

  // 1) Hora: "19:00" | "19h" | "19h30" | "7H15".
  let hora: number | null = null
  let minuto = 0
  const comDoisPontos = texto.match(/(\d{1,2})\s*:\s*(\d{1,2})/)
  const comH = texto.match(/(\d{1,2})\s*h\s*(\d{1,2})?/)
  let restante = texto
  if (comDoisPontos) {
    hora = Number(comDoisPontos[1])
    minuto = Number(comDoisPontos[2])
    restante = texto.replace(comDoisPontos[0], " ")
  } else if (comH) {
    hora = Number(comH[1])
    minuto = comH[2] !== undefined ? Number(comH[2]) : 0
    restante = texto.replace(comH[0], " ")
  } else {
    // Inteiro avulso ÚNICO (ex.: "19", "19 seg,qua"): sem ambiguidade com
    // dias numéricos ("1,3,5" sozinho não configura hora — não há relógio).
    const avulsos = texto.match(/\b\d{1,2}\b/g) ?? []
    const candidatos = avulsos.filter((n) => Number(n) <= 23)
    if (avulsos.length === 1 && candidatos.length === 1) {
      hora = Number(candidatos[0])
      restante = texto.replace(/\b\d{1,2}\b/, " ")
    }
  }
  if (hora === null || !Number.isInteger(hora) || hora < 0 || hora > 23) return null
  if (!Number.isInteger(minuto) || minuto < 0 || minuto > 59) return null

  // 2) Dias opcionais: nomes pt-BR e/ou ISO 1..7, separados por , / espaço -.
  const dias = new Set<number>()
  for (const token of restante.split(/[\s,/\-]+/)) {
    const t = token.trim()
    if (!t) continue
    const nome = NOMES_DIA[t.replace(/-/g, "")]
    if (nome !== undefined) {
      dias.add(nome)
      continue
    }
    if (/^\d{1,2}$/.test(t)) {
      const g = isoParaGetDay(Number(t))
      if (g !== null) dias.add(g)
    }
    // outros tokens são ignorados (rótulos como "janela", "todo" etc.)
  }

  const lista = [...dias].sort((a, b) => a - b)
  return { hora, minuto, dias: lista.length > 0 ? lista : null }
}

/**
 * Próximo instante `>= aPartir` que respeita a janela. Varre até 7 dias
 * à frente (cobre qualquer combinação de dias); `null` só em dado impossível.
 */
export function proximaJanela(janela: JanelaFixa, aPartir: Date): Date | null {
  if (!(aPartir instanceof Date) || Number.isNaN(aPartir.getTime())) return null
  for (let i = 0; i < 8; i++) {
    const candidato = new Date(
      aPartir.getFullYear(),
      aPartir.getMonth(),
      aPartir.getDate() + i,
      janela.hora,
      janela.minuto,
      0,
      0,
    )
    if (candidato.getTime() < aPartir.getTime()) continue
    if (janela.dias && janela.dias.length > 0 && !janela.dias.includes(candidato.getDay())) {
      continue
    }
    return candidato
  }
  return null
}
