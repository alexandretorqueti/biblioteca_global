/**
 * TestadorConexao — costura GENÉRICA do teste de conexão (macro #11,
 * "Contas e canais", subtarefa 2; REQ-F-027/REQ-F-028/REQ-NF-001).
 *
 * O teste de conexão NÃO conhece OAuth real: um `TestadorConexao` recebe a
 * conta e o segredo JAÁ resolvido server-side pelo `CofreService` (plaintext
 * ou `null` quando não há ponteiro / o segredo é ilegível) e devolve apenas
 * `{ status, motivo? }`. O segredo nunca volta por aqui — a resposta é
 * sempre estática (REQ-NF-001: nenhum eco de conteúdo em resposta/erro/log).
 *
 * Registry multi-provider (token `TESTADORES_CONEXAO`): um testador por
 * canalTipo vence o curinga `tipos: "*"`. A t13 (OAuth YouTube real) pluga
 * `{ provide: TESTADORES_CONEXAO, useExisting: TestadorYoutubeOAuth }` com
 * `tipos: ["youtube"]` e NUNCA precisa refatorar nada daqui — a resolução por
 * tipo e a persistência de statusCredencial+verificadoEm já estão prontas.
 *
 * Veto estrutural desta subtarefa: nenhum código de OAuth/HTTP real vive em
 * `testadores/` — só a interface, o registry e a decisão v1 (expiração
 * simulada por `expiraEm` na credencial).
 */
import { Inject, Injectable } from "@nestjs/common"
import type { LinhaConta } from "../contas.repositorio"

/** Mesma enum de `contas.canal_tipo` / `canais.tipo` (schema.ts, ESPEC-CRUD). */
export const CANAL_TIPOS = ["youtube", "instagram", "tiktok", "linkedin"] as const
export type CanalTipo = (typeof CANAL_TIPOS)[number]

/** Resultados que um testador pode devolver (subconjunto de `status_credencial`). */
export const STATUS_TESTE_CONECTADA = "conectada" as const
export const STATUS_TESTE_EXPIRADA = "expirada" as const
export const STATUS_TESTE_ERRO = "erro" as const
export const STATUS_TESTE_VALIDOS: readonly string[] = [
  STATUS_TESTE_CONECTADA,
  STATUS_TESTE_EXPIRADA,
  STATUS_TESTE_ERRO,
]
export type StatusTesteConexao =
  | typeof STATUS_TESTE_CONECTADA
  | typeof STATUS_TESTE_EXPIRADA
  | typeof STATUS_TESTE_ERRO

export interface ResultadoTesteConexao {
  status: StatusTesteConexao
  /** Motivo ESTÁTICO (vocabulário do testador) — nunca eco do segredo. */
  motivo?: string
}

/**
 * Contrato dos testadores de conexão. `credencialPlana` é o texto resolvido
 * no cofre server-side (ou `null` quando a conta não tem ponteiro / o
 * segredo é ilegível); a implementação decide sem tocar em nenhuma rota.
 */
export interface TestadorConexao {
  /** Tipos cobertos, ou `"*"` (curinga genérico — v1 cobre os 4 tipos). */
  readonly tipos: CanalTipo[] | "*"
  testar(conta: LinhaConta, credencialPlana: string | null): Promise<ResultadoTesteConexao>
}

/** Token NestJS multi-provider: cada testador registrado entra na lista. */
export const TESTADORES_CONEXAO = Symbol("TESTADORES_CONEXAO")

/** Mensagens estáticas do registry (sem eco de conteúdo). */
export const MOTIVO_SEM_TESTADOR = "Nenhum testador registrado para este tipo de canal"

/**
 * Resolution por canalTipo: específico (`tipos` inclui o tipo) vence o
 * curinga; ausente → `null` (o serviço converte em `erro` com motivo
 * estático e PERSISTE o status — teste nunca é read-only).
 */
@Injectable()
export class RegistryDeTestadoresConexao {
  constructor(@Inject(TESTADORES_CONEXAO) private readonly testadores: TestadorConexao[]) {}

  paraTipo(tipo: string): TestadorConexao | null {
    const especifico = this.testadores.find(
      (t) => t.tipos !== "*" && (t.tipos as readonly string[]).includes(tipo),
    )
    if (especifico) return especifico
    return this.testadores.find((t) => t.tipos === "*") ?? null
  }
}
