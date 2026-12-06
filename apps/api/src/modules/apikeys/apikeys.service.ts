/**
 * ApiKeysService — ciclo de vida de API key de serviço (tarefa macro #11,
 * posição 12/14, subtarefa 1 — UC-10/REQ-NF-007).
 *
 * Invariantes (espelham o padrão do módulo cofre/contas):
 * - O TEXTO PURO da key nunca é persistido em `api_keys`: a linha guarda o
 *   SHA-256 hex (`token_hash`, UNIQUE) e o ponteiro `chave_ref`. Uma cópia
 *   cifrada do token vive no cofre (AES-256-GCM, chave canônica
 *   `apikey/<id>/token` — REQ-NF-005/REQ-I-006/NFR-01 "credenciais cifradas
 *   em repouso"); não existe rota que decifre e devolva esse valor.
 * - O token é exibido UMA ÚNICA VEZ: no retorno de `criar` e de `rotacionar`.
 *   Toda leitura posterior (`listar`) devolve apenas metadados.
 * - Rotação substitui o hash na mesma transação de fatos — o token anterior
 *   deixa de casar com qualquer linha e morre imediatamente; a cifra antiga
 *   é substituída no cofre (versao+1).
 * - Revogação é soft (`ativo=false`, `revogado_at=now()`); a entrada do cofre
 *   permanece como órfã para expurgo futuro (MESMA decisão registrada em
 *   `contas.desconectar` — a limpa é do fluxo que a projetar).
 * - Toda operação (criar/rotacionar/revogar) grava `audit_log` via helper
 *   canônico, com ator identificado e payload de metadados apenas — nem
 *   token, nem hash na auditoria.
 * - Mensagens de erro são estáticas: nenhum eco de body/token em HTTP, log
 *   ou auditoria (padrão `corpoSegredos` do cofre.controller).
 */
import { Inject, Injectable, Logger } from "@nestjs/common"
import { createHash, randomBytes } from "node:crypto"
import { CofreService } from "../cofre/cofre.service"
import type { MetadadoSegredo } from "../cofre/cofre-tipos"
import {
  ACAO_APIKEY_CRIADA,
  ACAO_APIKEY_REVOGADA,
  ACAO_APIKEY_ROTACIONADA,
  APIKEYS_REPOSITORIO_RESOLVEDOR,
  ENTIDADE_API_KEYS,
  type LinhaApiKey,
  type RepositorioApiKeys,
  type ResolvedorDeRepositorioApiKeys,
} from "./apikeys.repositorio"

// ── vocabulário do modelo ───────────────────────────────────────────────────

/** Prefixo reconhecível do token (`mg_` = Marketing Global service key). */
export const TOKEN_PREFIX = "mg_"

/** Bytes aleatórios do token (32 → 64 hex chars; alta entropia, sem KDF). */
export const TOKEN_BYTES = 32

/** `label`: 1..191 caracteres imprimíveis (coluna text, exibição em grade). */
export const LABEL_MAX = 191

/** `escopos`: até 32 identificadores de 1..64 chars cada. */
export const ESCOPOS_MAX = 32
export const ESCOPO_MAX = 64

/** Cada escopo: minúsculas/dígitos com separadores `:` `_` `-` `.`. */
const ESCOPO_REGEX = /^[a-z0-9][a-z0-9_:.-]*$/

// ── erros de domínio (mensagens estáticas — zero eco de segredo) ────────────

export class ErroLabelInvalido extends Error {
  constructor() {
    super("Label inválido (texto de 1 a 191 caracteres)")
    this.name = "ErroLabelInvalido"
  }
}

export class ErroEscoposInvalidos extends Error {
  constructor() {
    super(`Escopos inválidos (lista de até ${String(ESCOPOS_MAX)} identificadores, ex.: "briefs:criar")`)
    this.name = "ErroEscoposInvalidos"
  }
}

export class ErroApiKeyNaoEncontrada extends Error {
  constructor() {
    super("API key não encontrada")
    this.name = "ErroApiKeyNaoEncontrada"
  }
}

export class ErroApiKeyRevogada extends Error {
  constructor() {
    super("API key já revogada — revogação não se repete e key revogada não se rotaciona")
    this.name = "ErroApiKeyRevogada"
  }
}

// ── projeções públicas ──────────────────────────────────────────────────────

/**
 * Projeção que sai por rota HTTP: `tokenHash` NÃO é campo (defesa em
 * profundidade — hash não é segredo, mas não há razão de expô-lo), e o
 * valor do token só existe no campo `token` das respostas de criar/rotacionar.
 */
export interface ApiKeyPublica {
  id: number
  label: string
  escopos: string[] | null
  ativo: boolean
  criadoEm: Date
  ultimoUsoAt: Date | null
  revogadoAt: Date | null
  /** Ponteiro do cofre (`apikey/<id>/token`) ou null — nunca o segredo. */
  chaveRef: string | null
}

export interface ResultadoRotacao {
  apiKey: ApiKeyPublica
  /** Texto puro do novo token — exibido uma única vez, nunca persistido. */
  token: string
  /** Metadados da cifra no cofre (chave/algoritmo/versão/datas). */
  segredo: MetadadoSegredo
}

export interface ResultadoCriacao extends ResultadoRotacao {}

export interface ResultadoRevogacao {
  apiKey: ApiKeyPublica
}

export interface EntradaCriacao {
  projetoId: number
  ator: string
  label: unknown
  escopos: unknown
}

export interface EntradaPorId {
  projetoId: number
  ator: string
  id: unknown
}

// ── helpers puros (exportados para teste/reuso pela API de agentes) ─────────

/** SHA-256 hex do token — a única forma persistida do valor. */
export function hashDeToken(token: string): string {
  return createHash("sha256").update(token).digest("hex")
}

/** Token novo: `mg_` + 64 hex criptograficamente aleatórios. */
export function gerarToken(): string {
  return `${TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString("hex")}`
}

/** Chave canônica da key no cofre: `apikey/<id>/token` (id da LINHA de
 * `api_keys` — o banco já é isolado por projeto; convenção ao lado de
 * `conta/<id>/oauth` e `provedor/<id>/chave` do CofreService). */
export function chaveApiKey(apiKeyId: number): string {
  return `apikey/${String(idValido(apiKeyId))}/token`
}

function idValido(bruto: unknown): number {
  if (typeof bruto !== "number" || !Number.isSafeInteger(bruto) || bruto <= 0) {
    throw new ErroApiKeyNaoEncontrada()
  }
  return bruto
}

function comoPublica(linha: LinhaApiKey): ApiKeyPublica {
  return {
    id: linha.id,
    label: linha.label,
    escopos: linha.escopos,
    ativo: linha.ativo,
    criadoEm: linha.criadoEm,
    ultimoUsoAt: linha.ultimoUsoAt,
    revogadoAt: linha.revogadoAt,
    chaveRef: linha.chaveRef,
  }
}

/** `label` válido: texto sem espaços nas bordas, 1..191 chars. */
function labelValido(bruto: unknown): string {
  if (typeof bruto !== "string") throw new ErroLabelInvalido()
  const label = bruto.trim()
  if (
    label.length === 0 ||
    label.length > LABEL_MAX ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/.test(label)
  ) {
    throw new ErroLabelInvalido()
  }
  return label
}

/**
 * `escopos` válidos: omitido ⇒ `[]`; lista de 1..32 identificadores
 * bem-formados, deduplicados. Os VALORES dos escopos (o que cada um autoriza)
 * são decisão da subtarefa da API para agentes — o modelo só os armazena.
 */
function escoposValidos(bruto: unknown): string[] {
  if (bruto === undefined || bruto === null) return []
  if (!Array.isArray(bruto) || bruto.length === 0 || bruto.length > ESCOPOS_MAX) {
    throw new ErroEscoposInvalidos()
  }
  const limpos = new Set<string>()
  for (const item of bruto) {
    if (typeof item !== "string" || item.length === 0 || item.length > ESCOPO_MAX) {
      throw new ErroEscoposInvalidos()
    }
    if (!ESCOPO_REGEX.test(item)) throw new ErroEscoposInvalidos()
    limpos.add(item)
  }
  if (limpos.size === 0) throw new ErroEscoposInvalidos()
  return Array.from(limpos)
}

// ── service ─────────────────────────────────────────────────────────────────

@Injectable()
export class ApiKeysService {
  private readonly logger = new Logger(ApiKeysService.name)

  constructor(
    // @Inject explícito: funciona mesmo sem emitDecoratorMetadata (tsx/esbuild).
    @Inject(CofreService) private readonly cofre: CofreService,
    @Inject(APIKEYS_REPOSITORIO_RESOLVEDOR)
    private readonly resolvedor: ResolvedorDeRepositorioApiKeys,
  ) {}

  /**
   * CRIAR (admin/gerente): linha com hash + token cifrado no cofre. O texto
   * puro sai UMA única vez nesta resposta.
   */
  async criar(entrada: EntradaCriacao): Promise<ResultadoCriacao> {
    const label = labelValido(entrada.label)
    const escopos = escoposValidos(entrada.escopos)
    const repo = await this.repo(entrada.projetoId)

    const token = gerarToken()
    const linha = await repo.inserir({
      label,
      tokenHash: hashDeToken(token),
      escopos,
      chaveRef: null,
    })

    // A chave canônica depende do id gerado — grava-se o segredo cifrado em
    // seguida e o ponteiro entra na linha. Falha do cofre NÃO desfaz a linha
    // (a autenticação usa o hash); a rotação repara o ponteiro depois.
    const chave = chaveApiKey(linha.id)
    const segredo = await this.cofre.colocar(entrada.projetoId, chave, token)
    await repo.gravarChaveRef(linha.id, chave)

    await repo.registrarAudit({
      ator: entrada.ator,
      acao: ACAO_APIKEY_CRIADA,
      entidade: ENTIDADE_API_KEYS,
      entidadeId: linha.id,
      payload: { label, escopos, chave_ref: chave, versao_cofre: segredo.versao },
    })

    this.logger.log(`apikeys: key criada id=${String(linha.id)} label=${label}`)
    const criada = await repo.buscarPorId(linha.id)
    return { apiKey: comoPublica(criada ?? linha), token, segredo }
  }

  /**
   * ROTACIONAR (admin/gerente): novo token; o hash anterior é substituído —
   * a key antiga é invalidada imediatamente. Cifra nova no cofre (versao+1,
   * a anterior deixa de existir na linha única da chave).
   */
  async rotacionar(entrada: EntradaPorId): Promise<ResultadoRotacao> {
    const id = idValido(entrada.id)
    const repo = await this.repo(entrada.projetoId)

    const atual = await repo.buscarPorId(id)
    if (!atual) throw new ErroApiKeyNaoEncontrada()
    if (atual.revogadoAt) throw new ErroApiKeyRevogada()

    const token = gerarToken()
    const chave = atual.chaveRef ?? chaveApiKey(id)

    // Ordem deliberada: cifra primeiro no cofre, depois troca o hash. Se a
    // segunda etapa falhar, o token novo simplesmente não autentica — nada
    // de valor morto fica acessível pelo caminho antigo.
    const segredo = await this.cofre.colocar(entrada.projetoId, chave, token)
    const gravado = await repo.gravarRotacao({ id, tokenHash: hashDeToken(token), chaveRef: chave })
    if (!gravado) throw new ErroApiKeyRevogada()

    await repo.registrarAudit({
      ator: entrada.ator,
      acao: ACAO_APIKEY_ROTACIONADA,
      entidade: ENTIDADE_API_KEYS,
      entidadeId: id,
      payload: { label: atual.label, escopos: atual.escopos, chave_ref: chave, versao_cofre: segredo.versao },
    })

    this.logger.log(`apikeys: key rotacionada id=${String(id)}`)
    const nova = await repo.buscarPorId(id)
    return { apiKey: comoPublica(nova ?? atual), token, segredo }
  }

  /**
   * REVOGAR (admin): soft-delete `ativo=false` + `revogado_at`. A entrada
   * órfã do cofre permanece (expurgo é de fluxo futuro — mesma decisão
   * registrada em contas.desconectar) e a decisão vira auditoria.
   */
  async revogar(entrada: EntradaPorId): Promise<ResultadoRevogacao> {
    const id = idValido(entrada.id)
    const repo = await this.repo(entrada.projetoId)

    const atual = await repo.buscarPorId(id)
    if (!atual) throw new ErroApiKeyNaoEncontrada()
    if (atual.revogadoAt) throw new ErroApiKeyRevogada()

    const revogada = await repo.gravarRevogacao(id)
    if (!revogada) throw new ErroApiKeyRevogada()

    await repo.registrarAudit({
      ator: entrada.ator,
      acao: ACAO_APIKEY_REVOGADA,
      entidade: ENTIDADE_API_KEYS,
      entidadeId: id,
      payload: {
        label: atual.label,
        escopos: atual.escopos,
        chave_ref: atual.chaveRef,
        chave_orfa: atual.chaveRef,
      },
    })

    this.logger.log(`apikeys: key revogada id=${String(id)}`)
    const linha = await repo.buscarPorId(id)
    return { apiKey: comoPublica(linha ?? { ...atual, ativo: false, revogadoAt: new Date() }) }
  }

  /** LISTAR (admin/gerente): somente metadados — nunca valor, nunca hash. */
  async listar(projetoId: number): Promise<ApiKeyPublica[]> {
    const repo = await this.repo(idValido(projetoId))
    return (await repo.listar()).map(comoPublica)
  }

  private async repo(projetoId: number): Promise<RepositorioApiKeys> {
    return this.resolvedor.paraProjeto(idValido(projetoId))
  }
}
