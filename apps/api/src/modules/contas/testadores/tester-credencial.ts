/**
 * TesterCredencial — testador v1 GENÉRICO (macro #11, "Contas e canais",
 * subtarefa 2; REQ-F-027/REQ-NF-001). Cobre os 4 canalTipo (`tipos: "*"`),
 * sem nenhuma chamada externa: é EXPIRAÇÃO SIMULADA, não OAuth (o OAuth real
 * da t13 pluga um testador específico por token multi-provider).
 *
 * Decisão sobre o segredo já resolvido server-side (`CofreService`):
 * - sem ponteiro (`conta.credencialRef === null`) ou segredo ilegível
 *   (`credencialPlana === null`/vazio) → `erro` com motivo ESTÁTICO — nenhum
 *   eco do conteúdo (REQ-NF-001);
 * - JSON OAuth manual: `expiraEm` ausente ou no futuro → `conectada`;
 *   `expiraEm` no passado → `expirada`; `expiraEm` presente e inválido →
 *   `erro` (data ilegível é credencial não confiável);
 * - token simples (string que não é JSON de objeto) → sem dado de expiração
 *   → `conectada` — a fase v1 aceita token cru (mesma regra de
 *   `credencialParaTexto` do fluxo conectar).
 *
 * O testador NÃO persiste nada: quem grava statusCredencial+verificadoEm é o
 * `TesteConexaoService` (fonte única do efeito colateral do teste).
 */
import { Injectable } from "@nestjs/common"
import type { LinhaConta } from "../contas.repositorio"
import {
  STATUS_TESTE_CONECTADA,
  STATUS_TESTE_ERRO,
  STATUS_TESTE_EXPIRADA,
  type ResultadoTesteConexao,
  type TestadorConexao,
} from "./testador-conexao"

/** Vocabulário estático de motivos — teste pin these exact strings. */
export const MOTIVO_SEM_CREDENCIAL = "Credencial ausente ou ilegível no cofre"
export const MOTIVO_EXPIRACAO_INVALIDA = "Data de expiração inválida na credencial"
export const MOTIVO_EXPIRADA = "Credencial expirada"

/** `expiraEm` é texto (ISO 8601) ou epoch-ms; qualquer outra forma é inválida. */
function comoData(valor: unknown): Date | null {
  if (valor instanceof Date) {
    return Number.isNaN(valor.getTime()) ? null : valor
  }
  if (typeof valor === "string" || typeof valor === "number") {
    const d = new Date(valor)
    return Number.isNaN(d.getTime()) ? null : d
  }
  return null
}

@Injectable()
export class TesterCredencial implements TestadorConexao {
  readonly tipos = "*" as const

  async testar(
    conta: LinhaConta,
    credencialPlana: string | null,
  ): Promise<ResultadoTesteConexao> {
    // Sem ponteiro na conta ou resolução do cofre falhou → erro estático.
    if (conta.credencialRef === null || credencialPlana === null) {
      return { status: STATUS_TESTE_ERRO, motivo: MOTIVO_SEM_CREDENCIAL }
    }
    const texto = credencialPlana.trim()
    if (texto.length === 0) {
      return { status: STATUS_TESTE_ERRO, motivo: MOTIVO_SEM_CREDENCIAL }
    }

    // Somente JSON de objeto carrega `expiraEm`; token cru e JSON não-objeto
    // (array/primitivo) são lidos como token simples — sem expiração.
    let expiraEm: unknown
    try {
      const bruto: unknown = JSON.parse(texto)
      if (bruto && typeof bruto === "object" && !Array.isArray(bruto)) {
        expiraEm = (bruto as Record<string, unknown>).expiraEm
      }
    } catch {
      expiraEm = undefined
    }

    if (expiraEm === undefined || expiraEm === null) {
      return { status: STATUS_TESTE_CONECTADA }
    }
    if (typeof expiraEm === "string" && expiraEm.trim().length === 0) {
      return { status: STATUS_TESTE_CONECTADA }
    }

    const data = comoData(expiraEm)
    if (!data) return { status: STATUS_TESTE_ERRO, motivo: MOTIVO_EXPIRACAO_INVALIDA }
    if (data.getTime() <= Date.now()) {
      return { status: STATUS_TESTE_EXPIRADA, motivo: MOTIVO_EXPIRADA }
    }
    return { status: STATUS_TESTE_CONECTADA }
  }
}
