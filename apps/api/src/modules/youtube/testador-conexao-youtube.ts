/**
 * TestadorYoutubeOAuth — teste de conexão REAL do YouTube (macro #11/#13,
 * subtarefa 2, UC-08; REQ-F-027/REQ-F-028/REQ-NF-001).
 *
 * A costura de `contas/testadores/` proíbe código de rede/credencial lá
 * dentro; por isso este testador vive no módulo do canal e se AUTO-REGISTRA
 * no `RegistryDeTestadoresConexao` (exportado por ContasModule) no
 * construtor — `tipos: ["youtube"]` vence o curinga sem tocar no registry.
 *
 * Fluxo de `testar`:
 * 1. sem credencial legível (ponteiro ausente/cifra corrompida) → `erro`
 *    estático — NUNCA `conectada` falso;
 * 2. token via `getValidAccessToken` (única via de consumo do subtarefa 1:
 *    refresh preventivo sem intervenção; `invalid_grant` → conta já marcada
 *    `expirada` lá e aqui; revogação sem refresh → mesma ponta);
 * 3. GET channels?part=snippet,contentDetails&mine=true (valida os escopos
 *    e devolve id/título/avatar do canal + playlist de uploads) pelo
 *    transporte INJETÁVEL — testes mockiam o token, zero rede real;
 * 4. leitura de `x-youtube-quota-remaining`/`x-youtube-used-tokens` dos
 *    headers da resposta; quota restante < `CUSTO_UPLOAD_YOUTUBE` (1600,
 *    custo de `videos.insert`) → aviso "sem quota hoje" SEM alterar a
 *    conectividade;
 * 5. sucesso → `conectada` + motivo "conectado (upload + analytics)" +
 *    `diagnostico` JSON (canal + quota + escopos concedidos) que o
 *    TesteConexaoService persiste no texto de diagnóstico existente da
 *    conta (coluna `scopes` — nenhuma coluna nova).
 *
 * Mapeamento de falhas (motivos sempre estáticos, REQ-NF-001 — nenhum eco
 * de corpo/token): 401 → `expirada` (token recusado/revogado); 403 → `erro`
 * (acesso negado — escopos); outro 4xx/5xx → `erro` com status numérico.
 * Falha TRANSITÓRIA de rede/timeout (`ErroTransporteYoutube`) é REPROPAGADA:
 * o teste manual persiste `erro` com motivo estático, mas o worker de
 * expiração preserva o status — instabilidade momentânea não derruba
 * credencial (filosofia documentada do worker).
 */
import { Inject, Injectable } from "@nestjs/common"

import {
  RegistryDeTestadoresConexao,
  STATUS_TESTE_CONECTADA,
  STATUS_TESTE_ERRO,
  STATUS_TESTE_EXPIRADA,
  type CanalTipo,
  type ContextoTesteConexao,
  type ResultadoTesteConexao,
  type TestadorConexao,
} from "../contas/testadores/testador-conexao"
import type { LinhaConta } from "../contas/contas.repositorio"
import { YoutubeOAuthService } from "./youtube-oauth.service"
import {
  API_URL_CANAL_TESTE_CONEXAO,
  CUSTO_UPLOAD_YOUTUBE,
  ErroCredencialExpirada,
  ErroSemConexaoYoutube,
  HEADER_QUOTA_RESTANTE,
  HEADER_QUOTA_USADA,
  YOUTUBE_TRANSPORTE,
  type TransporteHttpYouTube,
} from "./youtube-tipos"

/** Motivo de sucesso — literal do UC-08 ("conectado (upload + analytics)"). */
export const MOTIVO_CONECTADO_YOUTUBE = "conectado (upload + analytics)"
export const MOTIVO_SEM_CREDENCIAL_YOUTUBE = "Sem credencial legível desta conta"
export const MOTIVO_TOKEN_RECUSADO = "Token recusado pelo YouTube: reconecte a conta"
export const MOTIVO_TOKEN_EXPIRADO = "Credencial expirada: reconecte a conta"
export const MOTIVO_ACESSO_NEGADO = "Acesso negado pelo YouTube: confira os escopos concedidos"
export const MOTIVO_RESPOSTA_INESPERADA = "Resposta inesperada do YouTube"
export const AVISO_SEM_QUOTA_HOJE = "sem quota hoje"

// ── Parse defensivo do corpo (nada de segredo; truncos generosos) ──────────

function texto(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null
  const t = v.trim()
  return t.length === 0 ? null : t.slice(0, max)
}

interface CanalTestado {
  id: string
  titulo: string
  avatar: string | null
  playlistUploads: string | null
}

/** `items[0]` de channels?mine=true: snippet (título/avatar) + contentDetails. */
function lerCanal(corpo: unknown): CanalTestado | null {
  const items = (corpo as { items?: unknown } | null)?.items
  if (!Array.isArray(items)) return null
  const primeiro = items[0] as Record<string, unknown> | undefined
  if (!primeiro || typeof primeiro !== "object") return null
  const id = texto(primeiro.id, 64)
  if (!id) return null
  const snippet = (primeiro.snippet ?? {}) as Record<string, unknown>
  const thumbnails = (snippet.thumbnails ?? {}) as Record<string, unknown>
  const avatar =
    texto((thumbnails.high as Record<string, unknown> | undefined)?.url, 512) ??
    texto((thumbnails.medium as Record<string, unknown> | undefined)?.url, 512) ??
    texto((thumbnails.default as Record<string, unknown> | undefined)?.url, 512)
  const contentDetails = (primeiro.contentDetails ?? {}) as Record<string, unknown>
  const related = (contentDetails.relatedPlaylists ?? {}) as Record<string, unknown>
  return {
    id,
    titulo: texto(snippet.title, 120) ?? "",
    avatar,
    playlistUploads: texto(related.uploads, 64),
  }
}

function numeroHeader(
  headers: Record<string, string> | undefined,
  nome: string,
): number | null {
  const bruto = headers?.[nome]
  if (typeof bruto !== "string") return null
  const n = Number(bruto)
  return Number.isFinite(n) && n >= 0 ? n : null
}

/** Escopos concedidos registrados no payload (sem nenhum token do payload). */
function escoposDoPayload(credencialPlana: string): string | null {
  let payload: unknown
  try {
    payload = JSON.parse(credencialPlana)
  } catch {
    return null
  }
  if (!payload || typeof payload !== "object") return null
  return texto((payload as Record<string, unknown>).scope, 512)
}

function diagnosticoJson(parte: Record<string, unknown>): string {
  return JSON.stringify(parte)
}

@Injectable()
export class TestadorYoutubeOAuth implements TestadorConexao {
  readonly tipos: CanalTipo[] = ["youtube"]

  constructor(
    // @Inject explícito em tudo (padrão da casa — funciona sem
    // emitDecoratorMetadata no tsx/esbuild).
    @Inject(YoutubeOAuthService) private readonly oauth: YoutubeOAuthService,
    @Inject(YOUTUBE_TRANSPORTE) private readonly transporte: TransporteHttpYouTube,
    @Inject(RegistryDeTestadoresConexao) registry: RegistryDeTestadoresConexao,
  ) {
    // Auto-registro aditivo: `tipos: ["youtube"]` vence o curinga na
    // resolução por tipo; o curinga v1 continua atendendo os outros canais.
    registry.adicionar(this)
  }

  async testar(
    conta: LinhaConta,
    credencialPlana: string | null,
    contexto?: ContextoTesteConexao,
  ): Promise<ResultadoTesteConexao> {
    // Sem segredo legível não há o que testar: erro honesto, nunca "conectada".
    if (credencialPlana === null || credencialPlana.length === 0) {
      return { status: STATUS_TESTE_ERRO, motivo: MOTIVO_SEM_CREDENCIAL_YOUTUBE }
    }
    if (!contexto || !Number.isSafeInteger(contexto.projetoId) || contexto.projetoId < 1) {
      // Sem projeto não existe caminho de cofre/refresh seguro.
      return { status: STATUS_TESTE_ERRO, motivo: MOTIVO_SEM_CREDENCIAL_YOUTUBE }
    }

    let accessToken: string
    try {
      // Única via do subtarefa 1: refresh preventivo + repersistência;
      // revogado/sem refresh → `expirada` (marcada lá, refletida aqui).
      accessToken = await this.oauth.getValidAccessToken({
        projetoId: contexto.projetoId,
        contaId: conta.id,
      })
    } catch (erro) {
      if (erro instanceof ErroCredencialExpirada) {
        return { status: STATUS_TESTE_EXPIRADA, motivo: MOTIVO_TOKEN_EXPIRADO }
      }
      if (erro instanceof ErroSemConexaoYoutube) {
        return { status: STATUS_TESTE_ERRO, motivo: MOTIVO_SEM_CREDENCIAL_YOUTUBE }
      }
      // Rede/timeout no refresh: transitório — repropaga (worker preserva;
      // teste manual persiste `erro` com motivo estático do serviço).
      throw erro
    }

    // Rede/timeout aqui é transitório — repropagado sem catch (worker preserva
    // o status; teste manual persiste `erro` com motivo estático do serviço).
    const resposta = await this.transporte.getJson(API_URL_CANAL_TESTE_CONEXAO, {
      authorization: `Bearer ${accessToken}`,
    })
    const status = resposta.status
    const corpo = resposta.corpo
    const headers = resposta.headers

    if (status === 401) {
      return { status: STATUS_TESTE_EXPIRADA, motivo: MOTIVO_TOKEN_RECUSADO }
    }
    if (status === 403) {
      return { status: STATUS_TESTE_ERRO, motivo: MOTIVO_ACESSO_NEGADO }
    }
    if (status < 200 || status >= 300) {
      return {
        status: STATUS_TESTE_ERRO,
        motivo: `${MOTIVO_RESPOSTA_INESPERADA} (${String(status)})`,
      }
    }

    const canal = lerCanal(corpo)
    const restante = numeroHeader(headers, HEADER_QUOTA_RESTANTE)
    const usada = numeroHeader(headers, HEADER_QUOTA_USADA)
    const semQuota = restante !== null && restante < CUSTO_UPLOAD_YOUTUBE
    const agora = new Date().toISOString()

    return {
      status: STATUS_TESTE_CONECTADA,
      motivo: MOTIVO_CONECTADO_YOUTUBE,
      ...(canal ? { canal: { id: canal.id, titulo: canal.titulo, avatar: canal.avatar } } : {}),
      quota: { restante, usada },
      ...(semQuota ? { aviso: AVISO_SEM_QUOTA_HOJE } : {}),
      // Persistido em `contas.scopes` pelo serviço (texto de diagnóstico já
      // existente — sem coluna nova, sem segredo algum).
      diagnostico: diagnosticoJson({
        verificadoEm: agora,
        origem: "teste-conexao-youtube",
        escopos: escoposDoPayload(credencialPlana),
        canal: canal
          ? { id: canal.id, titulo: canal.titulo, avatar: canal.avatar, uploads: canal.playlistUploads }
          : null,
        quota: { restante, usada, limiteUpload: CUSTO_UPLOAD_YOUTUBE },
        aviso: semQuota ? AVISO_SEM_QUOTA_HOJE : null,
      }),
    }
  }
}
