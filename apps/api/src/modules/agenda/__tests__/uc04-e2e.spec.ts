// @vitest-environment node
/**
 * Subtarefa 7 (macro #11, "Agenda editorial, ManualPack e shortlink UTM") —
 * E2E do UC-04 + verificação das barreiras duras (REQ-F-020/021/023/025,
 * REQ-I-007).
 *
 * Estratégia (família `guardrails-aceite-e2e`/`marcar-publicado.spec`):
 * stack HTTP real do Nest (guards + JWT + rotas) sobre pool mysql2 fake com
 * semântica InnoDB de teste (escritas visíveis à própria transação, snapshot
 * no BEGIN + restauração no ROLLBACK), repositórios VERDADEIROS dos módulos
 * `fluxo` + `agenda` + `shortlink` apontando para o MESMO banco em memória,
 * storage LOCAL REAL (`StorageService` com driver local em pasta temporária —
 * o mesmo código de produção) e `AgendadorPublicacaoService` real construído
 * com relógio determinístico. Nada de upload automático YouTube (t13) nem
 * métricas (t9): o ciclo termina em `publicada` via ManualPack + URL colada.
 *
 * Cadeia feliz provada de ponta a ponta:
 *   aprovar peça (HTTP /fluxo) → agendar sem data na janela fixa do canal
 *   (HTTP /agenda) → tick do agendador gera ZIP no storage e notifica in-app
 *   → download do ManualPack (HTTP, ZIP validado com unzip independente,
 *   post.md idêntico aos metadados da aprovada) → marcar como publicado com
 *   a URL colada (HTTP) → shortlink público redireciona 302 com as 3 UTMs e
 *   soma cliques → trilha completa de audit_log por transição.
 *
 * Barreiras duras (todas com asserção de ZERO escrita — foto do banco antes
 * e depois, incluindo contadores de commit/rollback):
 *  - REQ-F-020: peça não-aprovada não agenda (409 server-side), inclusive
 *    com publicação forjada via CRUD apontando para peça não-aprovada;
 *    barreira v1 do kanban (rota /fluxo nunca alcança `publicando`);
 *    agendar sem data cai na janela fixa do canal; canal sem janela → 400;
 *  - REQ-F-021: tick gera pack + notifica; pack impossível (artefatos
 *    ausentes) → 3 tentativas → `falha_publish` + alerta, peça intacta;
 *  - REQ-F-023: publicar/embalar rev diferente da aprovada corrente da
 *    linhagem → 409 `rev_diferente_aprovada`; post.md byte a byte igual a
 *    `gerarPostMd(metadadosParaPostMd(metadados da aprovada, shortlink))`;
 *  - REQ-F-025: 302 com utm_source/utm_campaign/utm_content, +1 clique por
 *    GET, fallback numérico por peça, code desconhecido/sem URL → 404 sem
 *    contagem;
 *  - REQ-I-007: `publicada` é imutável — peça sem arestas de saída (409),
 *    re-marcar publicação → 409 `publicacao_imutavel`, reagendar → 409,
 *    url_publicada/shortlink/short_code intocados.
 */
import { execFile } from "node:child_process"
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { promisify } from "node:util"

import { Logger } from "@nestjs/common"
import { Reflector } from "@nestjs/core"
import { JwtModule, JwtService } from "@nestjs/jwt"
import { Test } from "@nestjs/testing"
import type { INestApplication } from "@nestjs/common"
import type { Pool as MySqlPool } from "mysql2/promise"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { configureApp } from "../../../bootstrap"
import type { EnvService } from "../../../config/env.service"
import { AUTH_REPOSITORY } from "../../auth/auth.repository"
import { PROJECT_DB_FACTORY } from "../../crud/project-db.factory"
import {
  ACAO_PECA_TRANSICAO,
  ENTIDADE_PECAS,
  FLUXO_REPOSITORIO_RESOLVEDOR,
  RepositorioFluxoMySql,
  type ResolvedorDeRepositorioFluxo,
} from "../../fluxo/fluxo.repositorio"
import { FluxoController } from "../../fluxo/fluxo.controller"
import { FluxoService } from "../../fluxo/fluxo.service"
import { MaquinaFluxoService } from "../../fluxo/maquina-fluxo.service"
import { montarUtmArte } from "../../orquestrador/pipelines/arte"
import type { RealtimeNotificacoesPort } from "../../orquestrador/notificador-falha"
import { StorageService } from "../../storage/storage.service"
import { AgendaController } from "../agenda.controller"
import {
  ACAO_PUBLICACAO_MARCADA_PUBLICADA,
  ACAO_PUBLICACAO_REAGENDADA,
  AGENDA_REPOSITORIO_RESOLVEDOR,
  ENTIDADE_PUBLICACOES,
  RepositorioAgendaMySql,
  paraMysqlDateTime,
  type ResolvedorDeRepositorioAgenda,
} from "../agenda.repositorio"
import { AgendaService } from "../agenda.service"
import {
  AgendadorPublicacaoService,
  AGENDA_PROJETOS_LISTEIRO,
} from "../agendador-publicacao.worker"
import { parseJanela, proximaJanela } from "../janela"
import {
  chaveManualpack,
  gerarPostMd,
  metadadosParaPostMd,
  PackService,
  prefixoManualpackPeca,
} from "../pack.service"
import { ShortlinkController } from "../shortlink.controller"
import { ShortlinkService } from "../shortlink.service"

const execArquivo = promisify(execFile)

// ============================================================================
// Banco em memória unificado (fluxo + agenda + shortlink) com transação
// VISÍVEL (snapshot/restore = InnoDB p/ teste)
// ============================================================================

interface PecaRow {
  id: number
  brief_id: number
  rev: number
  status: string
  canal_id: number | null
  metadados: Record<string, unknown> | null
  artefinal_url: string | null
  thumbnail_url: string | null
  peca_origem_id: number | null
  /** Gate do caminho automático (st4): default false, como o schema. */
  auto_publish_allowed?: number | boolean | null
}

interface PublicacaoRow {
  id: number
  peca_id: number
  canal_id: number
  status: string
  agendado_para: string | null
  tentativas: number
  shortlink: string | null
  short_code: string | null
  url_publicada: string | null
  cliques: number
  contatos: number
}

interface BriefRow {
  id: number
  status: string
  campanha_id: number | null
}

interface CampanhaRow {
  id: number
  nome: string
  utm_campaign: string | null
}

interface CanalRow {
  id: number
  tipo: string
  nome: string
  janela_padrao: string | null
  /** Vínculo conta↔canal (gate automático st4); null = sem conta. */
  conta_id?: number | null
}

interface AuditRow {
  id: number
  ator: string | null
  acao: string
  entidade: string
  entidade_id: number
  payload: Record<string, unknown>
}

interface Banco {
  pecas: PecaRow[]
  briefs: BriefRow[]
  campanhas: CampanhaRow[]
  canais: CanalRow[]
  publicacoes: PublicacaoRow[]
  configuracoes: Array<{ chave: string; valor: unknown }>
  jobs: Array<{
    brief_id: number
    rev: number
    custo_real_centavos: number | null
    custo_estimado_centavos: number | null
  }>
  auditoria: AuditRow[]
  proximoAuditId: number
  proximoPublicacaoId: number
  transacoes: { commit: number; rollback: number }
}

function novoBanco(): Banco {
  return {
    pecas: [],
    briefs: [],
    campanhas: [],
    canais: [],
    publicacoes: [],
    configuracoes: [],
    jobs: [],
    auditoria: [],
    proximoAuditId: 1,
    proximoPublicacaoId: 100,
    transacoes: { commit: 0, rollback: 0 },
  }
}

interface Snapshot {
  pecas: PecaRow[]
  publicacoes: PublicacaoRow[]
  auditoria: AuditRow[]
  proximoAuditId: number
  proximoPublicacaoId: number
}

/** Superfície SQL dos TRÊS repositórios reais (fluxo + agenda + shortlink). */
function criarPoolFake(banco: Banco): MySqlPool {
  let snapshot: Snapshot | null = null
  const capturar = (): Snapshot => ({
    pecas: structuredClone(banco.pecas),
    publicacoes: structuredClone(banco.publicacoes),
    auditoria: structuredClone(banco.auditoria),
    proximoAuditId: banco.proximoAuditId,
    proximoPublicacaoId: banco.proximoPublicacaoId,
  })
  const restaurar = (s: Snapshot) => {
    banco.pecas.splice(0, banco.pecas.length, ...s.pecas)
    banco.publicacoes.splice(0, banco.publicacoes.length, ...s.publicacoes)
    banco.auditoria.splice(0, banco.auditoria.length, ...s.auditoria)
    banco.proximoAuditId = s.proximoAuditId
    banco.proximoPublicacaoId = s.proximoPublicacaoId
  }

  const executar = (sql: string, args: unknown[]): [unknown, unknown[]] => {
    const s = sql.replace(/\s+/g, " ").trim()

    // ------------------------- shortlink (SELECT_ALVO) --------------------
    if (/FROM publicacoes p\b/i.test(s)) {
      const projetar = (pub: PublicacaoRow) => {
        const canal = banco.canais.find((c) => c.id === pub.canal_id) ?? null
        const peca = banco.pecas.find((p) => p.id === pub.peca_id) ?? null
        const brief = peca
          ? (banco.briefs.find((b) => b.id === peca.brief_id) ?? null)
          : null
        const campanha = brief
          ? (banco.campanhas.find((c) => c.id === brief.campanha_id) ?? null)
          : null
        return {
          publicacao_id: pub.id,
          peca_id: pub.peca_id,
          canal_id: pub.canal_id,
          url_publicada: pub.url_publicada,
          canal_nome: canal?.nome ?? null,
          canal_tipo: canal?.tipo ?? null,
          utm_campaign: campanha?.utm_campaign ?? null,
        }
      }
      if (/p\.short_code = \?/i.test(s)) {
        const pub = banco.publicacoes.find((p) => p.short_code === String(args[0]))
        return [pub ? [projetar(pub)] : [], []]
      }
      // porPeca: mais recente não-cancelada
      const pecaId = Number(args[0])
      const pubs = banco.publicacoes
        .filter((p) => p.peca_id === pecaId && p.status !== "cancelada")
        .sort((a, b) => b.id - a.id)
      return [pubs.length ? [projetar(pubs[0]!)] : [], []]
    }

    // ------------------------------ leituras ------------------------------
    if (/FROM briefs b JOIN campanhas/i.test(s)) {
      const brief = banco.briefs.find((b) => b.id === Number(args[0]))
      const campanha = brief
        ? banco.campanhas.find((c) => c.id === brief.campanha_id)
        : undefined
      return [campanha ? [{ id: campanha.id, utm_campaign: campanha.utm_campaign }] : [], []]
    }
    if (/\bFROM pecas\b/i.test(s)) {
      if (/MAX\(rev\)/i.test(s)) {
        const briefId = Number(args[0])
        const estados = args.slice(1).map(String)
        const revs = banco.pecas
          .filter((p) => p.brief_id === briefId && estados.includes(p.status))
          .map((p) => p.rev)
        return [[{ rev: revs.length ? Math.max(...revs) : null }], []]
      }
      if (/status = 'aprovada' AND canal_id/i.test(s)) {
        const canalId = Number(args[0])
        const linhas = banco.pecas
          .filter((p) => p.status === "aprovada" && p.canal_id === canalId)
          .sort((a, b) => a.id - b.id)
          .map((p) => ({ ...p }))
        return [linhas, []]
      }
      const p = banco.pecas.find((x) => x.id === Number(args[0]))
      return [p ? [{ ...p }] : [], []]
    }
    if (/\bFROM canais\b/i.test(s)) {
      const c = banco.canais.find((x) => x.id === Number(args[0]))
      return [c ? [{ ...c }] : [], []]
    }
    if (/\bFROM briefs\b/i.test(s)) {
      const b = banco.briefs.find((x) => x.id === Number(args[0]))
      return [b ? [{ ...b }] : [], []]
    }
    if (/\bFROM configuracoes\b/i.test(s)) {
      const c = banco.configuracoes.find((x) => x.chave === String(args[0]))
      return [c ? [{ valor: c.valor }] : [], []]
    }
    if (/\bFROM jobs\b/i.test(s)) {
      const [briefId, rev] = [Number(args[0]), Number(args[1])]
      let real = 0
      let estimado = 0
      for (const j of banco.jobs) {
        if (j.brief_id === briefId && j.rev === rev) {
          real += j.custo_real_centavos ?? 0
          estimado += j.custo_estimado_centavos ?? 0
        }
      }
      return [[{ real_centavos: real, estimado_centavos: estimado }], []]
    }
    if (/FROM publicacoes pub\s+LEFT JOIN pecas/i.test(s)) {
      // listarPublicacoesVencidas (agendador, JOIN da peça para o gate
      // `auto_publish_allowed` — st4).
      const ate = String(args[0])
      const tentativasMax = Number(args[1])
      const limite = Number(/LIMIT (\d+)/i.exec(s)?.[1] ?? "50")
      const linhas = banco.publicacoes
        .filter(
          (p) =>
            p.status === "agendada" &&
            p.agendado_para !== null &&
            p.agendado_para <= ate &&
            (p.tentativas ?? 0) < tentativasMax,
        )
        .sort(
          (a, b) =>
            String(a.agendado_para).localeCompare(String(b.agendado_para)) ||
            a.id - b.id,
        )
        .slice(0, limite)
        .map((p) => {
          const peca = banco.pecas.find((x) => x.id === p.peca_id)
          return {
            id: p.id,
            peca_id: p.peca_id,
            canal_id: p.canal_id,
            status: p.status,
            tentativas: p.tentativas,
            agendado_para: p.agendado_para,
            auto_publish_allowed: peca?.auto_publish_allowed ? 1 : 0,
          }
        })
      return [linhas, []]
    }
    if (/FROM publicacoes pub/i.test(s)) {
      // obterGatePublicacaoAuto (st4): peça + canal + conta (LEFT JOIN).
      const pub = banco.publicacoes.find((p) => p.id === Number(args[0]))
      if (!pub) return [[], []]
      const peca = banco.pecas.find((x) => x.id === pub.peca_id)
      const canal = banco.canais.find((x) => x.id === pub.canal_id)
      return [
        [
          {
            peca_status: peca?.status ?? null,
            auto_publish_allowed: peca?.auto_publish_allowed ? 1 : 0,
            canal_tipo: canal?.tipo ?? null,
            conta_id: canal?.conta_id ?? null,
            status_credencial: null,
          },
        ],
        [],
      ]
    }
    if (/\bFROM publicacoes\b/i.test(s)) {
      if (/short_code = \?/i.test(s)) {
        const pub = banco.publicacoes.find((p) => p.short_code === String(args[0]))
        return [pub ? [{ id: pub.id }] : [], []]
      }
      if (/canal_id = \? AND status IN/i.test(s)) {
        const canalId = Number(args[0])
        const estados = args.slice(1).map(String)
        const linhas = banco.publicacoes
          .filter((p) => p.canal_id === canalId && estados.includes(p.status))
          .map((p) => ({ peca_id: p.peca_id }))
        return [linhas, []]
      }
      if (/agendado_para <= \?/i.test(s)) {
        // listarPublicacoesVencidas (agendador) — projeta também
        // `auto_publish_allowed` da peça (gate do caminho automático, st4).
        const ate = String(args[0])
        const tentativasMax = Number(args[1])
        const limite = Number(/LIMIT (\d+)/i.exec(s)?.[1] ?? "50")
        const linhas = banco.publicacoes
          .filter(
            (p) =>
              p.status === "agendada" &&
              p.agendado_para !== null &&
              p.agendado_para <= ate &&
              (p.tentativas ?? 0) < tentativasMax,
          )
          .sort(
            (a, b) =>
              String(a.agendado_para).localeCompare(String(b.agendado_para)) ||
              a.id - b.id,
          )
          .slice(0, limite)
          .map((p) => {
            const peca = banco.pecas.find((x) => x.id === p.peca_id)
            return { ...p, auto_publish_allowed: peca?.auto_publish_allowed ? 1 : 0 }
          })
        return [linhas, []]
      }
      const pub = banco.publicacoes.find((x) => x.id === Number(args[0]))
      return [pub ? [{ ...pub }] : [], []]
    }

    // ------------------------------ escritas ------------------------------
    if (/^UPDATE pecas SET status = \? WHERE id = \? AND status = \?/i.test(s)) {
      const [para, id, de] = [String(args[0]), Number(args[1]), String(args[2])]
      const linha = banco.pecas.find((p) => p.id === id && p.status === de)
      if (linha) linha.status = para
      return [{ affectedRows: linha ? 1 : 0 }, []]
    }
    if (/^UPDATE briefs SET status = \? WHERE id = \? AND status = \?/i.test(s)) {
      const [para, id, de] = [String(args[0]), Number(args[1]), String(args[2])]
      const linha = banco.briefs.find((b) => b.id === id && b.status === de)
      if (linha) linha.status = para
      return [{ affectedRows: linha ? 1 : 0 }, []]
    }
    if (/^UPDATE publicacoes\b/i.test(s)) {
      if (/SET cliques = COALESCE\(cliques, 0\) \+ 1/i.test(s)) {
        const pub = banco.publicacoes.find((p) => p.id === Number(args[0]))
        if (pub) pub.cliques = (pub.cliques ?? 0) + 1
        return [{ affectedRows: pub ? 1 : 0 }, []]
      }
      if (/SET status = 'manual_pendente'/i.test(s)) {
        const pub = banco.publicacoes.find(
          (p) => p.id === Number(args[0]) && p.status === "agendada",
        )
        if (pub) pub.status = "manual_pendente"
        return [{ affectedRows: pub ? 1 : 0 }, []]
      }
      if (/SET status = 'publicando'/i.test(s)) {
        const pub = banco.publicacoes.find(
          (p) => p.id === Number(args[0]) && p.status === "agendada",
        )
        if (pub) pub.status = "publicando"
        return [{ affectedRows: pub ? 1 : 0 }, []]
      }
      if (/SET tentativas = COALESCE\(tentativas, 0\) \+ 1/i.test(s)) {
        const pub = banco.publicacoes.find(
          (p) =>
            p.id === Number(args[0]) &&
            (p.status === "agendada" || p.status === "publicando"),
        )
        if (pub) pub.tentativas = (pub.tentativas ?? 0) + 1
        return [{ affectedRows: pub ? 1 : 0 }, []]
      }
      if (/SET status = 'falha_publish'/i.test(s)) {
        const pub = banco.publicacoes.find(
          (p) =>
            p.id === Number(args[0]) &&
            (p.status === "agendada" || p.status === "publicando"),
        )
        if (pub) pub.status = "falha_publish"
        return [{ affectedRows: pub ? 1 : 0 }, []]
      }
      if (/SET agendado_para = \?/i.test(s)) {
        const [novo, id] = [String(args[0]), Number(args[1])]
        const pub = banco.publicacoes.find((p) => p.id === id && p.status === "agendada")
        if (pub) pub.agendado_para = novo
        return [{ affectedRows: pub ? 1 : 0 }, []]
      }
      if (/SET status = 'publicada', url_publicada = \?/i.test(s)) {
        const [url, id] = [String(args[0]), Number(args[1])]
        const marcas = args.slice(2).map(String)
        const pub = banco.publicacoes.find((p) => p.id === id && marcas.includes(p.status))
        if (pub) {
          pub.status = "publicada"
          pub.url_publicada = url
        }
        return [{ affectedRows: pub ? 1 : 0 }, []]
      }
      throw new Error(`UPDATE publicacoes não suportado no pool fake E2E: ${sql}`)
    }
    if (/^INSERT INTO audit_log\b/i.test(s)) {
      const row: AuditRow = {
        id: banco.proximoAuditId++,
        ator: args[0] == null ? null : String(args[0]),
        acao: String(args[1]),
        entidade: String(args[2]),
        entidade_id: Number(args[3]),
        payload: JSON.parse(String(args[4])) as Record<string, unknown>,
      }
      banco.auditoria.push(row)
      return [{ affectedRows: 1, insertId: row.id }, []]
    }
    if (/^INSERT INTO publicacoes\b/i.test(s)) {
      const [pecaId, canalId, agendadoPara, shortlink, shortCode] = [
        Number(args[0]),
        Number(args[1]),
        String(args[2]),
        String(args[3]),
        String(args[4]),
      ]
      const row: PublicacaoRow = {
        id: banco.proximoPublicacaoId++,
        peca_id: pecaId,
        canal_id: canalId,
        status: "agendada",
        agendado_para: agendadoPara,
        tentativas: 0,
        shortlink,
        short_code: shortCode,
        url_publicada: null,
        cliques: 0,
        contatos: 0,
      }
      banco.publicacoes.push(row)
      return [{ affectedRows: 1, insertId: row.id }, []]
    }
    throw new Error(`SQL não suportado no pool fake E2E: ${sql}`)
  }

  const pool = {
    async execute(sql: string, params?: readonly unknown[]) {
      return executar(sql, (params ?? []) as unknown[])
    },
    async query(sql: string, params?: readonly unknown[]) {
      return executar(sql, (params ?? []) as unknown[])
    },
    async getConnection() {
      return {
        async query(sql: string, values?: readonly unknown[]) {
          const s = sql.trim()
          if (/^BEGIN\b/i.test(s)) {
            snapshot = capturar()
            return [{ affectedRows: 0 }, []]
          }
          if (/^COMMIT\b/i.test(s)) {
            snapshot = null
            banco.transacoes.commit += 1
            return [{}, []]
          }
          if (/^ROLLBACK\b/i.test(s)) {
            if (snapshot) restaurar(snapshot)
            snapshot = null
            banco.transacoes.rollback += 1
            return [{}, []]
          }
          return executar(sql, (values ?? []) as unknown[])
        },
        release() {
          /* noop */
        },
      }
    },
  }
  return pool as unknown as MySqlPool
}

// ============================================================================
// Harness HTTP (guards reais + JWT real + resolvedores por projeto)
// ============================================================================

const SECRET = "segredo…c04"
const ADMIN_ID = 1
const OPERADOR_ID = 2
/** Id do admin alvo do push in-app (`ORQUESTRADOR_ADMIN_USUARIO_ID`). */
const ADMIN_ENV_ID = 7
const PROJETO_A = 10

const CANAL_ID = 5
const BRIEF_ID = 7
const CAMPANHA_ID = 3
const PECA_ID = 1
const REV_CANONICA = 2

const BASE_SHORTLINK = "https://lnk.teste"
const CAMPANHA_UTM = "lancamento-dezembro"
const CANAL_NOME = "YouTube Global"
const URL_PUBLICADA = "https://youtu.be/e2e-final"

const TITULO = "A biblioteca que se publica sozinha"
const DESCRICAO =
  "Demonstração real do Marketing Global: brief vira peça, peça vira publicação — sem rosto e sem voz do fundador."
const TAGS = ["marketing global", "faceless", "automacao"]
/** `utm.shortlink` defasado de propósito: o post.md deve usar o shortlink da PUBLICAÇÃO. */
const METADADOS: Record<string, unknown> = {
  titulo: TITULO,
  descricao: DESCRICAO,
  tags: TAGS,
  utm: { shortlink: "https://lnk.teste/stale", utm_source: "stale", utm_campaign: "stale" },
}

const CHAVE_VIDEO = `peca/${String(PECA_ID)}/rev/${String(REV_CANONICA)}/video-final.mp4`
const CHAVE_THUMB = `peca/${String(PECA_ID)}/rev/${String(REV_CANONICA)}/thumb-video.jpg`
const BYTES_VIDEO = Buffer.from("bytes-do-video-final-e2e-uc04")
const BYTES_THUMB = Buffer.from("bytes-da-thumbnail-e2e-uc04")

/** Relógio dos serviços (janela fixa "19:00" → mesma janela local do dia). */
const AGORA = new Date(2026, 11, 5, 15, 0, 0)
const JANELA_ESPERADA = proximaJanela(parseJanela("19:00")!, AGORA)!

/** Shortlink/UTMs canônicos — MESMO montador usado por agenda e shortlink. */
const UTM_ESPERADO = montarUtmArte(
  { id: CANAL_ID, tipo: "youtube", nome: CANAL_NOME },
  { id: CAMPANHA_ID, nome: "", utmCampaign: CAMPANHA_UTM },
  PECA_ID,
  BASE_SHORTLINK,
)

const bancos = new Map<number, Banco>()

const resolvedorAgenda: ResolvedorDeRepositorioAgenda = {
  async paraProjeto(projetoId: number) {
    const banco = bancos.get(projetoId)
    if (!banco) throw new Error(`projeto ${String(projetoId)} sem banco`)
    return new RepositorioAgendaMySql(criarPoolFake(banco))
  },
}
const resolvedorFluxo: ResolvedorDeRepositorioFluxo = {
  async paraProjeto(projetoId: number) {
    const banco = bancos.get(projetoId)
    if (!banco) throw new Error(`projeto ${String(projetoId)} sem banco`)
    return new RepositorioFluxoMySql(criarPoolFake(banco))
  },
}

const authFake = {
  async resolveScope(usuarioId: number, projetoId: number) {
    if (usuarioId === ADMIN_ID) {
      return {
        usuario: {
          id: ADMIN_ID,
          nome: "Alexandre Produtor",
          username: "alex",
          email: "alex@global",
          telefone: null,
          cpf: null,
        },
        projeto: {
          id: projetoId,
          nome: `p${String(projetoId)}`,
          slug: `p${String(projetoId)}`,
          perfil: "admin" as const,
        },
      }
    }
    if (usuarioId === OPERADOR_ID && projetoId === PROJETO_A) {
      return {
        usuario: {
          id: OPERADOR_ID,
          nome: "Opér",
          username: "operador",
          email: null,
          telefone: null,
          cpf: null,
        },
        projeto: { id: projetoId, nome: "a", slug: "a", perfil: "operador" as const },
      }
    }
    return undefined
  },
}

// --------------------------- storage local real ---------------------------

const diretorioStorage = mkdtempSync(join(tmpdir(), "uc04-e2e-storage-"))
const diretorioZips = mkdtempSync(join(tmpdir(), "uc04-e2e-zips-"))
const fakeEnv = {
  storageDriver: "local" as const,
  storageDir: diretorioStorage,
  storageMaxBytes: 50 * 1024 * 1024,
  storagePartBytes: 5 * 1024 * 1024,
  storagePresignedTtlSegundos: 3600,
} as unknown as EnvService
const storageReal = new StorageService(fakeEnv)

async function semearArtefatosNoStorage(): Promise<void> {
  await storageReal.storage.put(CHAVE_VIDEO, Readable.from([BYTES_VIDEO]), {
    contentType: "video/mp4",
  })
  await storageReal.storage.put(CHAVE_THUMB, Readable.from([BYTES_THUMB]), {
    contentType: "image/jpeg",
  })
}

function limparStorage(): void {
  for (const entrada of readdirSync(diretorioStorage)) {
    rmSync(join(diretorioStorage, entrada), { recursive: true, force: true })
  }
}

// ------------------------------ leitor ZIP --------------------------------

let contArquivo = 0

async function arquivoZip(bytes: Buffer): Promise<string> {
  contArquivo += 1
  const caminho = join(diretorioZips, `pack-e2e-${String(contArquivo)}.zip`)
  writeFileSync(caminho, bytes)
  return caminho
}

async function unzipLista(arquivo: string): Promise<string[]> {
  // `unzip -l`: tabela "Length Date Time Name" na ordem do diretório central,
  // compatível com Info-ZIP e BusyBox (mesma técnica de manualpack.spec).
  const { stdout } = await execArquivo("unzip", ["-l", arquivo])
  const nomes: string[] = []
  for (const linha of stdout.split("\n")) {
    const m = /^\s*\d+\s+\S+\s+\S+\s+(\S+)\s*$/.exec(linha)
    if (m?.[1]) nomes.push(m[1])
  }
  return nomes
}

async function unzipConteudo(arquivo: string, nome: string): Promise<Buffer> {
  const { stdout } = await execArquivo("unzip", ["-p", arquivo, nome], {
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
  } as { encoding: "buffer" })
  return stdout as unknown as Buffer
}

async function unzipConfere(arquivo: string): Promise<void> {
  // `-t` valida CRC-32 de TODAS as entradas — falha com exit code ≠ 0.
  await execArquivo("unzip", ["-t", arquivo])
}

// --------------------------- app + relógio tick ----------------------------

let app: INestApplication
let tokenAdminA = ""
let tokenOperadorA = ""

/** Relógio do agendador (mutável por teste). */
let tickAgora = new Date(0)
const publicarNotificacoes = vi.fn()
const realtimeFake: RealtimeNotificacoesPort = { publicarNotificacoes }

function criarWorker(): AgendadorPublicacaoService {
  return new AgendadorPublicacaoService(
    resolvedorAgenda,
    app.get(PackService),
    { listaProjetos: async () => [PROJETO_A] },
    realtimeFake,
    undefined,
    { now: () => tickAgora },
  )
}

async function token(sub: number, projetoId: number, perfil: string): Promise<string> {
  const jwt = app.get(JwtService)
  return jwt.signAsync({ sub, projetoId, perfil })
}

function post(rota: string, body: object, tk: string | null = tokenAdminA) {
  const req = request(app.getHttpServer()).post(rota)
  if (tk) req.set("Authorization", `Bearer ${tk}`)
  return req.send(body)
}

function baixarPack(publicacaoId: number, tk: string | null = tokenAdminA) {
  const req = request(app.getHttpServer()).get(
    `/api/agenda/manualpack/${String(publicacaoId)}/download`,
  )
  if (tk) req.set("Authorization", `Bearer ${tk}`)
  // Corpo binário: parser explícito (supertest não bufferiza application/zip).
  return req.buffer(true).parse((res, cb) => {
    const pedacos: Buffer[] = []
    res.on("data", (c: Buffer) => pedacos.push(c))
    res.on("end", () => cb(null, Buffer.concat(pedacos)))
  })
}

function getShortlink(code: string) {
  return request(app.getHttpServer()).get(`/api/p/${code}`)
}

// ------------------------------- sementeira --------------------------------

/**
 * Mundo canônico do UC-04: canal YouTube com janela fixa "19:00", campanha
 * com UTM, brief aprovado, peça rev 2 em revisão (aprovação via HTTP no
 * teste) e custo de geração nos jobs.
 */
function semearMundo(overrides: { statusPeca?: string } = {}): Banco {
  const banco = novoBanco()
  banco.canais.push({
    id: CANAL_ID,
    tipo: "youtube",
    nome: CANAL_NOME,
    janela_padrao: "19:00",
  })
  banco.campanhas.push({ id: CAMPANHA_ID, nome: "Dezembro", utm_campaign: CAMPANHA_UTM })
  banco.briefs.push({ id: BRIEF_ID, status: "aprovado_geracao", campanha_id: CAMPANHA_ID })
  banco.configuracoes.push({ chave: "shortlink.base", valor: { base: BASE_SHORTLINK } })
  banco.pecas.push({
    id: PECA_ID,
    brief_id: BRIEF_ID,
    rev: REV_CANONICA,
    status: overrides.statusPeca ?? "em_revisao",
    canal_id: CANAL_ID,
    metadados: METADADOS,
    artefinal_url: CHAVE_VIDEO,
    thumbnail_url: CHAVE_THUMB,
    peca_origem_id: null,
  })
  banco.jobs.push({
    brief_id: BRIEF_ID,
    rev: REV_CANONICA,
    custo_real_centavos: 350,
    custo_estimado_centavos: 300,
  })
  bancos.set(PROJETO_A, banco)
  return banco
}

/** Foto integral do banco — para asserções de ZERO escrita nas barreiras. */
function foto(banco: Banco): string {
  return JSON.stringify({
    pecas: banco.pecas,
    briefs: banco.briefs,
    publicacoes: banco.publicacoes,
    auditoria: banco.auditoria,
    transacoes: banco.transacoes,
    proximoAuditId: banco.proximoAuditId,
    proximoPublicacaoId: banco.proximoPublicacaoId,
  })
}

async function aprovarPeca(pecaId = PECA_ID) {
  const res = await post("/api/fluxo/peca/transicao", { pecaId, para: "aprovada" })
  expect(res.status).toBe(201)
  return res
}

async function agendarPeca() {
  const res = await post("/api/agenda/agendar", { pecaId: PECA_ID, canalId: CANAL_ID })
  expect(res.status).toBe(201)
  return res
}

// ============================================================================
// Setup
// ============================================================================

beforeAll(async () => {
  vi.spyOn(Logger.prototype, "log").mockImplementation(() => {})
  vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {})
  vi.spyOn(Logger.prototype, "error").mockImplementation(() => {})
  vi.spyOn(Logger.prototype, "debug").mockImplementation(() => {})

  const moduleRef = await Test.createTestingModule({
    imports: [JwtModule.register({ secret: SECRET })],
    controllers: [FluxoController, AgendaController, ShortlinkController],
    providers: [
      Reflector,
      MaquinaFluxoService,
      FluxoService,
      AgendaService,
      PackService,
      ShortlinkService,
      { provide: StorageService, useValue: storageReal },
      { provide: AGENDA_REPOSITORIO_RESOLVEDOR, useValue: resolvedorAgenda },
      { provide: FLUXO_REPOSITORIO_RESOLVEDOR, useValue: resolvedorFluxo },
      { provide: AUTH_REPOSITORY, useValue: authFake },
      {
        provide: AGENDA_PROJETOS_LISTEIRO,
        useValue: { listaProjetos: async () => [PROJETO_A] },
      },
      {
        provide: PROJECT_DB_FACTORY,
        useValue: {
          obter: async ({ id }: { id: number }) => {
            const banco = bancos.get(id)
            if (!banco) throw new Error(`projeto ${String(id)} sem banco`)
            return { $client: criarPoolFake(banco), id }
          },
        },
      },
    ],
  }).compile()

  app = moduleRef.createNestApplication()
  configureApp(app)
  await app.init()

  tokenAdminA = await token(ADMIN_ID, PROJETO_A, "admin")
  tokenOperadorA = await token(OPERADOR_ID, PROJETO_A, "operador")
})

afterAll(async () => {
  await app?.close()
  vi.restoreAllMocks()
  rmSync(diretorioStorage, { recursive: true, force: true })
  rmSync(diretorioZips, { recursive: true, force: true })
  delete process.env.ORQUESTRADOR_ADMIN_USUARIO_ID
})

beforeEach(() => {
  bancos.clear()
  limparStorage()
  publicarNotificacoes.mockClear()
  tickAgora = new Date(0)
  process.env.ORQUESTRADOR_ADMIN_USUARIO_ID = String(ADMIN_ENV_ID)
  app.get(AgendaService).agora = () => AGORA
})

// ============================================================================
// Cadeia feliz — UC-04 completo
// ============================================================================

describe("UC-04 E2E — cadeia completa (REQ-F-020/021/023/025 + REQ-I-007)", () => {
  it(
    "aprovar → agendar na janela fixa → tick gera ZIP+notifica → download do ManualPack → marcar publicado → shortlink 302 com 3 UTMs e cliques",
    { timeout: 30_000 },
    async () => {
      const banco = semearMundo()
      await semearArtefatosNoStorage()

      // ---- 1) aprovar peça (em_revisao → aprovada, via HTTP auditado) ----
      await aprovarPeca()
      expect(banco.pecas[0]!.status).toBe("aprovada")

      // ---- 2) agendar SEM data → janela fixa do canal (REQ-F-020) ----
      const agend = await agendarPeca()
      expect(agend.body.status).toBe("agendada")
      expect(agend.body.pecaId).toBe(PECA_ID)
      expect(agend.body.canalId).toBe(CANAL_ID)
      expect(agend.body.shortCode).toBe("p1")
      expect(agend.body.agendadoPara).toBe(JANELA_ESPERADA.toISOString())
      expect(agend.body.shortlink).toBe(UTM_ESPERADO.shortlink)
      const publicacaoId = agend.body.publicacaoId as number
      expect(banco.pecas[0]!.status).toBe("agendada")
      const pub = banco.publicacoes[0]!
      expect(pub.status).toBe("agendada")
      expect(pub.short_code).toBe("p1")
      expect(pub.shortlink).toBe(UTM_ESPERADO.shortlink)
      expect(pub.agendado_para).toBe(paraMysqlDateTime(JANELA_ESPERADA))

      // shortlink ANTES de publicar → 404 e sem contagem (REQ-F-025)
      expect((await getShortlink("p1")).status).toBe(404)
      expect(banco.publicacoes[0]!.cliques).toBe(0)

      // ---- 3) tick do agendador: ZIP no storage + manual_pendente + push (REQ-F-021) ----
      tickAgora = new Date(JANELA_ESPERADA.getTime() + 60_000)
      await criarWorker().tick()
      expect(banco.publicacoes[0]!.status).toBe("manual_pendente")
      expect(banco.pecas[0]!.status).toBe("agendada") // agendador não toca a peça
      const packs = await storageReal.listar(prefixoManualpackPeca(PECA_ID))
      expect(packs.map((p) => p.chave)).toEqual([chaveManualpack(PECA_ID, REV_CANONICA, 1)])

      expect(publicarNotificacoes).toHaveBeenCalledTimes(1)
      const entrada = publicarNotificacoes.mock.calls[0]![0] as {
        projectId: number
        usuarioId: number
        type: string
        payload: { notification: Record<string, unknown> }
      }
      expect(entrada.projectId).toBe(PROJETO_A)
      expect(entrada.usuarioId).toBe(ADMIN_ENV_ID) // ORQUESTRADOR_ADMIN_USUARIO_ID
      expect(entrada.type).toBe("notification.created")
      const notif = entrada.payload.notification
      expect(notif.tipo).toBe("manualpack_pendente")
      expect(notif.entidade).toBe(ENTIDADE_PUBLICACOES)
      expect(notif.entidadeId).toBe(publicacaoId)
      expect(notif.pecaId).toBe(PECA_ID)
      expect(notif.rev).toBe(REV_CANONICA)
      expect(notif.chave).toBe(chaveManualpack(PECA_ID, REV_CANONICA, 1))
      expect(notif.downloadUrl).toBe(`/api/agenda/manualpack/${String(publicacaoId)}/download`)
      expect(notif.shortlink).toBe(UTM_ESPERADO.shortlink)

      // ---- 4) download do ManualPack: ZIP íntegro + post.md = metadados (REQ-F-023) ----
      const dl = await baixarPack(publicacaoId)
      expect(dl.status).toBe(200)
      expect(dl.headers["content-type"]).toContain("application/zip")
      const arquivo = await arquivoZip(Buffer.from(dl.body))
      await unzipConfere(arquivo) // CRC-32 de todas as entradas
      const nomes = await unzipLista(arquivo)
      expect(nomes).toContain("post.md")
      expect(nomes.some((n) => n.endsWith(".mp4"))).toBe(true)
      expect(nomes.some((n) => /thumb/i.test(n))).toBe(true)

      const postMdBaixado = (await unzipConteudo(arquivo, "post.md")).toString("utf8")
      const conteudoEsperado = metadadosParaPostMd(METADADOS, UTM_ESPERADO.shortlink)
      expect(postMdBaixado).toBe(gerarPostMd(conteudoEsperado))
      expect(postMdBaixado).toContain(`# ${TITULO}`)
      expect(postMdBaixado).toContain(DESCRICAO)
      for (const tag of TAGS) expect(postMdBaixado).toContain(tag)
      expect(postMdBaixado).toContain(`Link UTM: ${UTM_ESPERADO.shortlink}`)
      expect(postMdBaixado).not.toContain("stale") // usa o shortlink da PUBLICAÇÃO

      // ---- 5) marcar como publicado com a URL colada ----
      const marcado = await post("/api/agenda/marcar-publicado", {
        publicacaoId,
        urlPublicada: URL_PUBLICADA,
      })
      expect(marcado.status).toBe(201)
      expect(banco.pecas[0]!.status).toBe("publicada")
      expect(banco.publicacoes[0]!.status).toBe("publicada")
      expect(banco.publicacoes[0]!.url_publicada).toBe(URL_PUBLICADA)
      // shortlink/short_code nascem no agendamento e NÃO mudam na publicação
      expect(banco.publicacoes[0]!.shortlink).toBe(UTM_ESPERADO.shortlink)
      expect(banco.publicacoes[0]!.short_code).toBe("p1")

      // ---- trilha completa de audit_log por transição ----
      const auditsPeca = banco.auditoria.filter(
        (a) =>
          a.entidade === ENTIDADE_PECAS &&
          a.entidade_id === PECA_ID &&
          a.acao === ACAO_PECA_TRANSICAO,
      )
      expect(auditsPeca.map((a) => `${String(a.payload.de)}→${String(a.payload.para)}`)).toEqual([
        "em_revisao→aprovada",
        "aprovada→agendada",
        "agendada→publicando",
        "publicando→publicada",
      ])
      for (const a of auditsPeca) expect(a.ator).toBe("Alexandre Produtor")
      expect(auditsPeca[1]!.payload.custoAcumuladoCentavos).toBe(350) // custo real dos jobs

      const auditsPub = banco.auditoria.filter((a) => a.entidade === ENTIDADE_PUBLICACOES)
      expect(auditsPub).toHaveLength(1)
      expect(auditsPub[0]!.acao).toBe(ACAO_PUBLICACAO_MARCADA_PUBLICADA)
      expect(auditsPub[0]!.ator).toBe("Alexandre Produtor")
      expect(auditsPub[0]!.payload).toMatchObject({
        pecaId: PECA_ID,
        canalId: CANAL_ID,
        de: "manual_pendente",
        para: "publicada",
        urlPublicada: URL_PUBLICADA,
      })

      // ---- 6) shortlink: 302 com as 3 UTMs + cliques consistentes (REQ-F-025) ----
      const r1 = await getShortlink("p1")
      expect(r1.status).toBe(302)
      const loc = new URL(String(r1.headers.location))
      expect(`${loc.origin}${loc.pathname}`).toBe(URL_PUBLICADA)
      expect(loc.searchParams.get("utm_source")).toBe(String(UTM_ESPERADO.source))
      expect(loc.searchParams.get("utm_campaign")).toBe(CAMPANHA_UTM)
      expect(loc.searchParams.get("utm_content")).toBe(String(PECA_ID))
      expect(banco.publicacoes[0]!.cliques).toBe(1)

      const r2 = await getShortlink("p1")
      expect(r2.status).toBe(302)
      expect(banco.publicacoes[0]!.cliques).toBe(2)

      // fallback numérico `/p/{pecaId}` → mesma publicação, mesmo redirect
      const r3 = await getShortlink(String(PECA_ID))
      expect(r3.status).toBe(302)
      expect(String(r3.headers.location)).toBe(String(r1.headers.location))
      expect(banco.publicacoes[0]!.cliques).toBe(3)

      // code desconhecido → 404 SEM contagem
      expect((await getShortlink("p9876")).status).toBe(404)
      expect(banco.publicacoes[0]!.cliques).toBe(3)

      // ---- REQ-I-007 no fim da cadeia: publicada é imutável ----
      const antes = foto(banco)
      const deNovo = await post("/api/agenda/marcar-publicado", {
        publicacaoId,
        urlPublicada: "https://youtu.be/outra-url",
      })
      expect(deNovo.status).toBe(409)
      expect(deNovo.body.codigo).toBe("publicacao_imutavel")
      expect(foto(banco)).toBe(antes)
      expect(banco.publicacoes[0]!.url_publicada).toBe(URL_PUBLICADA)
    },
  )
})

// ============================================================================
// REQ-F-020 — agenda editorial com janela fixa: barreiras de agendamento
// ============================================================================

describe("REQ-F-020 — peça não-aprovada não agenda; janela fixa por canal", () => {
  it("peça 'pronta' não agenda → 409 peca_nao_aprovada com ZERO escrita", async () => {
    const banco = semearMundo({ statusPeca: "pronta" })
    const antes = foto(banco)
    const res = await post("/api/agenda/agendar", { pecaId: PECA_ID, canalId: CANAL_ID })
    expect(res.status).toBe(409)
    expect(res.body.codigo).toBe("peca_nao_aprovada")
    expect(foto(banco)).toBe(antes)
    expect(banco.pecas[0]!.status).toBe("pronta")
  })

  it("payload forjado via CRUD (publicação plantada) não publica peça não-aprovada → 409, ZERO escrita", async () => {
    const banco = semearMundo() // peça em_revisao — nunca aprovada
    // Simula gravação forjada direto na tabela `publicacoes` (rota CRUD):
    banco.publicacoes.push({
      id: 900,
      peca_id: PECA_ID,
      canal_id: CANAL_ID,
      status: "agendada",
      agendado_para: "2026-12-06 22:00:00",
      tentativas: 0,
      shortlink: `${BASE_SHORTLINK}/p/900`,
      short_code: "p900",
      url_publicada: null,
      cliques: 0,
      contatos: 0,
    })
    const antes = foto(banco)
    const forjado = await post("/api/agenda/marcar-publicado", {
      publicacaoId: 900,
      urlPublicada: URL_PUBLICADA,
    })
    expect(forjado.status).toBe(409)
    expect(forjado.body.codigo).toBe("peca_nao_agendada")
    expect(foto(banco)).toBe(antes)
    expect(banco.pecas[0]!.status).toBe("em_revisao")
  })

  it("barreira v1 do kanban intacta: /fluxo nunca alcança 'publicando' → 409 barreira_v1", async () => {
    const banco = semearMundo()
    await aprovarPeca()
    await agendarPeca() // peça agendada — única origem legal de `publicando` (§10)
    const antes = foto(banco)
    const res = await post("/api/fluxo/peca/transicao", { pecaId: PECA_ID, para: "publicando" })
    expect(res.status).toBe(409)
    expect(res.body.codigo).toBe("barreira_v1")
    expect(foto(banco)).toBe(antes)
    expect(banco.pecas[0]!.status).toBe("agendada")
  })

  it("canal sem janela e sem data explícita → 400 janela_nao_configurada", async () => {
    const banco = semearMundo()
    await aprovarPeca()
    banco.canais[0]!.janela_padrao = null
    const antes = foto(banco)
    const res = await post("/api/agenda/agendar", { pecaId: PECA_ID, canalId: CANAL_ID })
    expect(res.status).toBe(400)
    expect(res.body.codigo).toBe("janela_nao_configurada")
    expect(foto(banco)).toBe(antes)
  })

  it("reagendar muda a janela (auditado) e o agendador só age na data nova", { timeout: 20_000 }, async () => {
    const banco = semearMundo()
    await semearArtefatosNoStorage()
    await aprovarPeca()
    const agend = await agendarPeca()
    const publicacaoId = agend.body.publicacaoId as number
    expect(agend.body.agendadoPara).toBe(JANELA_ESPERADA.toISOString())

    const nova = new Date(JANELA_ESPERADA.getTime() + 48 * 3600 * 1000)
    const re = await post("/api/agenda/reagendar", {
      publicacaoId,
      agendadoPara: nova.toISOString(),
    })
    expect(re.status).toBe(201)
    expect(re.body.agendadoPara).toBe(nova.toISOString())
    expect(banco.publicacoes[0]!.agendado_para).toBe(paraMysqlDateTime(nova))
    expect(banco.pecas[0]!.status).toBe("agendada") // reagendar não mexe na peça
    const auditsRe = banco.auditoria.filter((a) => a.acao === ACAO_PUBLICACAO_REAGENDADA)
    expect(auditsRe).toHaveLength(1)
    expect(auditsRe[0]!.entidade_id).toBe(publicacaoId)

    // tick na janela ANTIGA: nada vence → nem pack, nem notificação
    tickAgora = new Date(JANELA_ESPERADA.getTime() + 60_000)
    await criarWorker().tick()
    expect(banco.publicacoes[0]!.status).toBe("agendada")
    expect(publicarNotificacoes).not.toHaveBeenCalled()
    expect(await storageReal.listar(prefixoManualpackPeca(PECA_ID))).toEqual([])

    // tick após a janela NOVA: pack + notificação
    tickAgora = new Date(nova.getTime() + 60_000)
    await criarWorker().tick()
    expect(banco.publicacoes[0]!.status).toBe("manual_pendente")
    expect(publicarNotificacoes).toHaveBeenCalledTimes(1)
    const packs = await storageReal.listar(prefixoManualpackPeca(PECA_ID))
    expect(packs.map((p) => p.chave)).toEqual([chaveManualpack(PECA_ID, REV_CANONICA, 1)])
  })

  it("rotas de agenda exigem admin: 401 sem token, 403 operador", async () => {
    semearMundo()
    const corpo = { pecaId: PECA_ID, canalId: CANAL_ID }
    expect((await post("/api/agenda/agendar", corpo, null)).status).toBe(401)
    expect((await post("/api/agenda/agendar", corpo, tokenOperadorA)).status).toBe(403)
  })
})

// ============================================================================
// REQ-F-021 — agendador: ZIP + notificação in-app; falha → falha_publish
// ============================================================================

describe("REQ-F-021 — tick gera pack e notifica; falha esgota em falha_publish", () => {
  it("artefatos ausentes: 3 ticks → tentativas 3 → falha_publish + alerta in-app, peça intacta", { timeout: 20_000 }, async () => {
    const banco = semearMundo()
    await aprovarPeca()
    const agend = await agendarPeca()
    const publicacaoId = agend.body.publicacaoId as number
    // storage SEM artefatos → gerarPack falha (artefato_ausente)

    tickAgora = new Date(JANELA_ESPERADA.getTime() + 60_000)
    const worker = criarWorker()

    await worker.tick()
    expect(banco.publicacoes[0]!.tentativas).toBe(1)
    expect(banco.publicacoes[0]!.status).toBe("agendada")
    await worker.tick()
    expect(banco.publicacoes[0]!.tentativas).toBe(2)
    expect(publicarNotificacoes).not.toHaveBeenCalled()

    await worker.tick()
    expect(banco.publicacoes[0]!.tentativas).toBe(3)
    expect(banco.publicacoes[0]!.status).toBe("falha_publish")
    expect(banco.pecas[0]!.status).toBe("agendada") // worker NUNCA mexe na peça
    expect(publicarNotificacoes).toHaveBeenCalledTimes(1)
    const notif = (
      publicarNotificacoes.mock.calls[0]![0] as {
        usuarioId: number
        payload: { notification: Record<string, unknown> }
      }
    ).payload.notification
    expect(notif.tipo).toBe("publicacao_falha_publish")
    expect(notif.entidadeId).toBe(publicacaoId)
    expect(notif.tentativas).toBe(3)

    // tick extra: filtro `tentativas < max` exclui a publicação — nada muda
    await worker.tick()
    expect(banco.publicacoes[0]!.tentativas).toBe(3)
    expect(banco.publicacoes[0]!.status).toBe("falha_publish")
    expect(publicarNotificacoes).toHaveBeenCalledTimes(1)

    // falha_publish é estado marcável: retry manual fecha o ciclo (st4)
    await semearArtefatosNoStorage()
    const pack = await post(`/api/agenda/manualpack/${String(publicacaoId)}`, {})
    expect(pack.status).toBe(201)
  })
})

// ============================================================================
// REQ-F-023 — ManualPack: barreira de rev e post.md fiel à aprovada
// ============================================================================

describe("REQ-F-023 — publicar rev diferente da aprovada é bloqueado; post.md = metadados", () => {
  it("linhagem com rev+1 aprovada: marcar-publicado E manualpack da rev velha → 409 rev_diferente_aprovada, ZERO escrita, ZERO ZIP", async () => {
    const banco = semearMundo()
    await semearArtefatosNoStorage()
    await aprovarPeca()
    const agend = await agendarPeca()
    const publicacaoId = agend.body.publicacaoId as number

    // derivada rev 3 aprovada entra na linhagem → a rev 2 agendada ficou ultrapassada
    banco.pecas.push({
      ...banco.pecas[0]!,
      id: 2,
      rev: 3,
      status: "aprovada",
      artefinal_url: null,
      thumbnail_url: null,
      peca_origem_id: PECA_ID,
    })
    const antes = foto(banco)

    const marcado = await post("/api/agenda/marcar-publicado", {
      publicacaoId,
      urlPublicada: URL_PUBLICADA,
    })
    expect(marcado.status).toBe(409)
    expect(marcado.body.codigo).toBe("rev_diferente_aprovada")
    expect(foto(banco)).toBe(antes)

    const pack = await post(`/api/agenda/manualpack/${String(publicacaoId)}`, {})
    expect(pack.status).toBe(409)
    expect(pack.body.codigo).toBe("rev_diferente_aprovada")
    expect(foto(banco)).toBe(antes)
    expect(await storageReal.listar(prefixoManualpackPeca(PECA_ID))).toEqual([])
    expect(banco.pecas[0]!.status).toBe("agendada")
  })

  it("post.md gerado é IDÊNTICO aos metadados da aprovada (POST + download byte a byte)", { timeout: 20_000 }, async () => {
    const banco = semearMundo()
    await semearArtefatosNoStorage()
    await aprovarPeca()
    const agend = await agendarPeca()
    const publicacaoId = agend.body.publicacaoId as number
    const shortlinkGravado = banco.publicacoes[0]!.shortlink

    const res = await post(`/api/agenda/manualpack/${String(publicacaoId)}`, {})
    expect(res.status).toBe(201)
    expect(res.body.chave).toBe(chaveManualpack(PECA_ID, REV_CANONICA, 1))
    expect(res.body.conteudo).toEqual({
      titulo: TITULO,
      descricao: DESCRICAO,
      tags: TAGS,
      linkUtm: shortlinkGravado,
    })
    expect(res.body.postMd).toBe(gerarPostMd(metadadosParaPostMd(METADADOS, shortlinkGravado)))

    const dl = await baixarPack(publicacaoId)
    expect(dl.status).toBe(200)
    const arquivo = await arquivoZip(Buffer.from(dl.body))
    await unzipConfere(arquivo)
    const postMd = (await unzipConteudo(arquivo, "post.md")).toString("utf8")
    expect(postMd).toBe(String(res.body.postMd))
  })
})

// ============================================================================
// REQ-F-025 — shortlink público: 3 UTMs + contagem consistente
// ============================================================================

describe("REQ-F-025 — shortlink redireciona com 3 UTMs e conta cliques", () => {
  it("+1 clique por 302; sem URL/404 não conta; fallback por peça; 3 UTMs em todo redirect", async () => {
    const banco = semearMundo()
    await aprovarPeca()
    const agend = await agendarPeca()
    expect(agend.body.shortlink).toBe(UTM_ESPERADO.shortlink)

    // agendada sem url_publicada → 404 e ZERO cliques
    expect((await getShortlink("p1")).status).toBe(404)
    expect(banco.publicacoes[0]!.cliques).toBe(0)

    // publicada (URL gravada): redirect com as 3 UTMs
    banco.publicacoes[0]!.status = "publicada"
    banco.publicacoes[0]!.url_publicada = URL_PUBLICADA
    for (const cliquesEsperados of [1, 2, 3]) {
      const r = await getShortlink("p1")
      expect(r.status).toBe(302)
      const loc = new URL(String(r.headers.location))
      expect(`${loc.origin}${loc.pathname}`).toBe(URL_PUBLICADA)
      expect(loc.searchParams.get("utm_source")).toBe(String(UTM_ESPERADO.source))
      expect(loc.searchParams.get("utm_campaign")).toBe(CAMPANHA_UTM)
      expect(loc.searchParams.get("utm_content")).toBe(String(PECA_ID))
      expect(banco.publicacoes[0]!.cliques).toBe(cliquesEsperados)
    }

    // code desconhecido → 404 sem efeito colateral
    expect((await getShortlink("p12345")).status).toBe(404)
    expect(banco.publicacoes[0]!.cliques).toBe(3)

    // fallback `/p/{pecaId}` resolve a publicação mais recente da peça
    const fb = await getShortlink(String(PECA_ID))
    expect(fb.status).toBe(302)
    expect(banco.publicacoes[0]!.cliques).toBe(4)
  })
})

// ============================================================================
// REQ-I-007 — publicada é imutável (peça E publicação)
// ============================================================================

describe("REQ-I-007 — publicada é imutável: peça sem saídas, publicação sem re-marca/reagenda", () => {
  it("após publicar: transição da peça → 409; re-marcar → 409 publicacao_imutavel; reagendar → 409; ZERO escrita", { timeout: 20_000 }, async () => {
    const banco = semearMundo()
    await semearArtefatosNoStorage()
    await aprovarPeca()
    const agend = await agendarPeca()
    const publicacaoId = agend.body.publicacaoId as number
    tickAgora = new Date(JANELA_ESPERADA.getTime() + 60_000)
    await criarWorker().tick()
    const marcado = await post("/api/agenda/marcar-publicado", {
      publicacaoId,
      urlPublicada: URL_PUBLICADA,
    })
    expect(marcado.status).toBe(201)
    expect(banco.pecas[0]!.status).toBe("publicada")

    const antes = foto(banco)

    // peça `publicada` não tem arestas de saída na máquina §10
    const t = await post("/api/fluxo/peca/transicao", { pecaId: PECA_ID, para: "analisando" })
    expect(t.status).toBe(409)
    expect(String(t.body.message)).toContain("publicada")
    expect(foto(banco)).toBe(antes)

    // publicação publicada: url/status imutáveis por marcar-publicado
    const m2 = await post("/api/agenda/marcar-publicado", {
      publicacaoId,
      urlPublicada: "https://youtu.be/outra-url",
    })
    expect(m2.status).toBe(409)
    expect(m2.body.codigo).toBe("publicacao_imutavel")
    expect(foto(banco)).toBe(antes)

    // reagendar só aceita `agendada`
    const re = await post("/api/agenda/reagendar", {
      publicacaoId,
      agendadoPara: new Date(JANELA_ESPERADA.getTime() + 72 * 3600 * 1000).toISOString(),
    })
    expect(re.status).toBe(409)
    expect(re.body.codigo).toBe("publicacao_nao_reagendavel")
    expect(foto(banco)).toBe(antes)

    expect(banco.publicacoes[0]!.url_publicada).toBe(URL_PUBLICADA)
    expect(banco.publicacoes[0]!.status).toBe("publicada")
    expect(banco.pecas[0]!.status).toBe("publicada")
  })
})
