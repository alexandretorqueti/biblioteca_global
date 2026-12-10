/**
 * PersonalidadeForjadorAdapter — transporte do gerador de personalidades via
 * Forjador interno (D3 — GAP DE ARQUITETURA do teste E2E 2026-12-07).
 *
 * DECISÃO DO ALEXANDRE (2026-12-07): o provisionamento da Vitrine IA reusa o
 * Forjador existente (`apps/api/src/modules/forjador/`) em vez de exigir um
 * endpoint HTTP externo (`VITRINE_PERSONALIDADE_BFF_UPSTREAM/personalidades`,
 * que nunca existiu — por isso o provisionamento nunca rodou de verdade em
 * produção). Este adapter implementa `PersonalidadeTransporte` chamando
 * `ForjadorService.forjarPersona()` por INJEÇÃO DE DEPENDÊNCIA — nenhum
 * `fetch`, nenhum HTTP em qualquer ponto.
 *
 * Fluxo de `enviar(params)`:
 * 1. Compõe `descricaoNegocio` deterministicamente a partir do request v1:
 *    `Negócio: <nomeNegocio>` + bloco opcional `Nome do agente escolhido pelo
 *    cliente: <nomeAgente>. A identidade deve usar exatamente este nome.` +
 *    `<descricaoNegocio>` + bloco opcional `Texto livre:\n<textoLivre>`,
 *    sempre ≤ `FORJAR_PERSONA_DESCRICAO_MAX` (5000) — truncagem da cauda com
 *    prioridade nome+instrução de nome+descrição, preservando ≥
 *    `FORJAR_PERSONA_DESCRICAO_MIN` (10) chars. A instrução de nome
 *    (task-p16-1254) entra logo após o cabeçalho justamente para não ser
 *    cortada pela truncagem da cauda.
 * 2. `request.arquivos` mapeado 1:1 para `forjarArquivoSchema` (limites
 *    idênticos: 10 arquivos, 256 KiB, nome 200 chars).
 * 3. `request.correlationId` repassado (chave de idempotência/retomada do
 *    Forjador).
 * 4. `tenantSlug` do projeto vitrine-ia via getter `EnvService`
 *    (`VITRINE_PERSONALIDADE_TENANT_SLUG`, default
 *    `vitrine-ia-loja-de-atendentes-virtuais`, validado por
 *    `TENANT_SLUG_REGEX`).
 * 5. `params.agentId` NÃO é usado: o provedor do Forjador é fixo por
 *    configuração do próprio Forjador (`FORJADOR_AGENT_ID` — padrão
 *    `definicao-personalidade-agentes`). O campo do contrato v1 existe para o
 *    transporte HTTP externo; o Forjador não o consome.
 * 6. Prazo `params.timeoutMs` aplicado via `Promise.race` com `clearTimeout`
 *    (sem timer órfão) → `PersonalidadeTransporteError` motivo='timeout'.
 *
 * Falhas do Forjador mapeadas (sempre citando 'Forjador', causa encadeada,
 * nunca `Error` crua):
 * - `GatewayTimeoutException` → motivo 'timeout';
 * - `BadRequestException` / `InternalServerErrorException` → motivo 'http';
 * - demais → motivo 'rede'.
 *
 * Sucesso: converte `ForjarPersonaResponse` (SOUL/IDENTITY/AGENTS Markdown)
 * em `PersonalidadeResponseV1` (identidade/tom/regras/transbordo) via parser
 * determinístico da subtarefa 1 (`parsePersonalidadeMdParaResponseV1`) e
 * devolve `JSON.stringify(payload)` para a barreira
 * `parsePersonalidadeResponseV1` do `VitrinePersonalidadeService`.
 * `params.request.descricaoNegocio` é repassada como `missaoFallback` do
 * parser (identidades no template OpenClaw não trazem rótulo "Missão").
 * `PersonalidadeContratoError` (payload não parseável) propaga como está —
 * é falha de contrato, não de transporte.
 */
import {
  BadRequestException,
  GatewayTimeoutException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
} from "@nestjs/common"
import {
  FORJAR_PERSONA_DESCRICAO_MAX,
  FORJAR_PERSONA_DESCRICAO_MIN,
  type ForjarPersonaRequest,
} from "@biblioteca-global/shared"
import { EnvService } from "../../config/env.service"
import { ForjadorService } from "../forjador/forjador.service"
import { parsePersonalidadeMdParaResponseV1 } from "./personalidade.parser-md"
import {
  PersonalidadeTransporteError,
  type PersonalidadeTransporte,
  type PersonalidadeTransporteParams,
} from "./personalidade.tipos"

@Injectable()
export class PersonalidadeForjadorAdapter implements PersonalidadeTransporte {
  private readonly logger = new Logger(PersonalidadeForjadorAdapter.name)

  constructor(
    // @Inject explícito (padrão do repo): o Forjador é resolvido por DI —
    // nenhuma chamada HTTP externa em qualquer ponto deste adapter.
    @Inject(ForjadorService) private readonly forjador: ForjadorService,
    @Inject(EnvService) private readonly env: EnvService,
  ) {}

  async enviar(params: PersonalidadeTransporteParams): Promise<unknown> {
    const request = montarForjarPersonaRequest(params, this.env.vitrinePersonalidadeTenantSlug)

    const persona = await this.comPrazo(
      this.forjador.forjarPersona(request),
      params.timeoutMs,
      "Forjador",
    )

    // Conversão determinística Markdown → payload v1; PersonalidadeContratoError
    // (subtarefa 1) propaga como está — decisão é da barreira do serviço.
    // `descricaoNegocio` do request validado vai como fallback determinístico
    // de missão: o template padrão do OpenClaw não traz rótulo "Missão"
    // (tarefa fix-parser-identity-missao-1, E2E pedido 208).
    const payload = parsePersonalidadeMdParaResponseV1(
      { soul: persona.soul, identity: persona.identity, agents: persona.agents },
      request.correlationId,
      undefined,
      { missaoFallback: params.request.descricaoNegocio },
    )
    return JSON.stringify(payload)
  }

  /** Aplica o prazo sem deixar timer órfão (clearTimeout em ambos os ramos). */
  private comPrazo<T>(promessa: Promise<T>, timeoutMs: number, quem: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new PersonalidadeTransporteError({
            motivo: "timeout",
            mensagem: `${quem} não respondeu em ${timeoutMs} ms`,
            causa: new Error(`Prazo de ${timeoutMs} ms excedido na chamada ao ${quem}`),
          }),
        )
      }, timeoutMs)
      promessa.then(
        (valor) => {
          clearTimeout(timer)
          resolve(valor)
        },
        (erro: unknown) => {
          clearTimeout(timer)
          reject(mapearFalhaForjador(erro, quem))
        },
      )
    })
  }
}

/**
 * Compõe `descricaoNegocio` deterministicamente e monta o
 * `ForjarPersonaRequest`. `agentId` do contrato v1 NÃO é usado (provedor fixo
 * por config do Forjador). Pura — testável sem DI.
 */
export function montarForjarPersonaRequest(
  params: PersonalidadeTransporteParams,
  tenantSlug: string,
): ForjarPersonaRequest {
  const { request } = params
  const partes: string[] = [`Negócio: ${request.nomeNegocio}`]
  // task-p16-1254: orientação determinística de nome — bloco fixo, antes da
  // descrição, para sobreviver à truncagem da cauda (prioridade ao prefixo).
  const nomeEscolhido = request.nomeAgente?.trim()
  if (nomeEscolhido) {
    partes.push(
      `Nome do agente escolhido pelo cliente: ${nomeEscolhido}. A identidade deve usar exatamente este nome.`,
    )
  }
  if (request.descricaoNegocio.trim()) partes.push(request.descricaoNegocio.trim())
  if (request.textoLivre?.trim()) partes.push(`Texto livre:\n${request.textoLivre.trim()}`)
  const descricao = truncarCauda(partes.join("\n\n"), FORJAR_PERSONA_DESCRICAO_MAX, FORJAR_PERSONA_DESCRICAO_MIN)

  const dto: ForjarPersonaRequest = {
    descricaoNegocio: descricao,
    tenantSlug,
    ...(request.correlationId ? { correlationId: request.correlationId } : {}),
    ...(request.arquivos
      ? { arquivos: request.arquivos.map((arquivo) => ({ nome: arquivo.nome, conteudo: arquivo.conteudo })) }
      : {}),
  }
  return dto
}

/**
 * Truncagem da cauda preservando o prefixo (prioridade nome+descrição —
 * `textoLivre` é o último bloco e o primeiro a ser cortado). Resultado
 * sempre ≤ max e ≥ min; acima do limite acrescenta reticências dentro do
 * orçamento. Pura e determinística.
 */
export function truncarCauda(texto: string, max: number, min: number): string {
  const cortado = texto.slice(0, max)
  if (cortado.length >= min) return cortado
  // Caminho defensivo: só alcançável se min > max (configuração impossível).
  return texto.trim().slice(0, Math.max(min, texto.trim().length))
}

/** Mapeia falhas do Forjador para `PersonalidadeTransporteError` tipado. */
export function mapearFalhaForjador(erro: unknown, quem = "Forjador"): unknown {
  if (erro instanceof PersonalidadeTransporteError) return erro
  const motivo = erro instanceof GatewayTimeoutException
    ? "timeout"
    : erro instanceof BadRequestException || erro instanceof InternalServerErrorException
      ? "http"
      : "rede"
  const mensagem = erro instanceof Error ? erro.message : String(erro)
  return new PersonalidadeTransporteError({
    motivo,
    mensagem: `Falha no ${quem}: ${mensagem}`,
    causa: erro,
  })
}
