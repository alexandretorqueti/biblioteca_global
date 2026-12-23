// @vitest-environment node
/**
 * Regressão integrada — Tela de Contas: fluxo de conexão Google "confuso" e
 * conexão que expira logo após conectar (tarefa task-p17-1350, subtarefa 4).
 *
 * Reproduz o relato do usuário A TRAVÉS DO CÓDIGO REAL (zero MySQL, zero rede):
 * CofreService REAL com RepositorioCofreMemoria + repositório de contas em
 * memória + `YoutubeOAuthService` real + `TestadorYoutubeOAuth` real +
 * `ExpiraCredenciaisWorkerService` real; único fake é a camada fetch injetável
 * (`YOUTUBE_TRANSPORTE`) — mesmo padrão das specs de subtarefas 1–3.
 *
 * Cenários cobertos (escopo da subtarefa 4):
 *   A) Conectar via fluxo correto (authorize → callback OAuth) → tick do
 *      worker roda >=2 vezes mantendo status `conectada`: token válido não é
 *      degradado nem re-carimbado. Inclui as duas variações em que um bug do
 *      tipo "expira logo após conectar" apareceria: payload sem refresh_token
 *      e access_token vencido no primeiro tick (refresh preventivo sem
 *      intervenção mantém conectada).
 *   B) invalid_grant genuíno no refresh → conta vai a `expirada` UMA ÚNICA vez
 *      (tick seguinte não reprocessa — seleção por status), com audit e motivo
 *      corretos, ponteiro intocado e mensagem estática visível ao usuário.
 *   C) Guard-rail H1 pós-fix: credencial manual para canal youtube fica
 *      IMPOSSÍVEL chegar a `conectada` (recusada antes de qualquer efeito);
 *      nenhum tick degrada o que nunca foi conectado legitimamente.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { EnvService } from "../../../config/env.service"

import { CofreCrypto } from "../../cofre/cofre-crypto"
import { RepositorioCofreMemoria } from "../../cofre/cofre-repositorio"
import { CofreService } from "../../cofre/cofre.service"
import { ContasService, ErroConexaoManualYouTube } from "../../contas/contas.service"
import {
  ACAO_CONTA_EXPIRACAO_AUTOMATICA,
  STATUS_CREDENCIAL_CONECTADA,
  STATUS_CREDENCIAL_EXPIRADA,
  RepositorioContasMemoria,
  ResolvedorContasMemoria,
} from "../../contas/contas.repositorio"
import { ExpiraCredenciaisWorkerService } from "../../contas/expira-credenciais.worker"
import { RegistryDeTestadoresConexao } from "../../contas/testadores/testador-conexao"
import { TesterCredencial } from "../../contas/testadores/tester-credencial"
import { TesteConexaoService } from "../../contas/teste-conexao.service"
import { YoutubeOAuthService } from "../youtube-oauth.service"
import { ACAO_CONTA_OAUTH_CONECTADA, ACAO_CONTA_OAUTH_EXPIRADA } from "../youtube-oauth.service"
import { MOTIVO_TOKEN_EXPIRADO, TestadorYoutubeOAuth } from "../testador-conexao-youtube"
import { ErroCredencialExpirada } from "../youtube-tipos"
import type { PayloadOAuthYouTube, RespostaHttpYouTube, TransporteHttpYouTube } from "../youtube-tipos"

// ── fixtures (mesma base das specs de subtarefas 1–3) ───────────────────────

const CHAVE_HEX = "a7".repeat(32)
const JWT_SECRET = "jwt-….0123"
const CLIENT_ID = "yt-prod.apps.googleusercontent.com"
const CLIENT_SECRET = "CLIEN…cr3t"
const REDIRECT = "http://localhost:3001/api/youtube/oauth/callback"

const PROJETO_ID = 1
const CONTA_ID = 5

// Canarys: se algum token vazar em log/audit/resposta, os testes pegam.
const ACCESS = "***".padEnd(48, "-")
const REFRESH = "1//CANAR…NDARIO".padEnd(64, "-")
const CHANNEL_ID = "UC0000REGRAOINTEGRADA0TESTE"

/** Ticks do worker — espaçados para simular varreduras periódicas reais. */
const TICK_1 = new Date("2026-12-23T19:50:00.000Z")
const TICK_2 = new Date("2026-12-23T19:55:00.000Z")

function envFixtura(): EnvService {
  const valores: Record<string, string> = {
    cofreEncryptionKey: CHAVE_HEX,
    cofreEncryptionKeyAnterior: "",
    jwtSecret: JWT_SECRET,
    youtubeClientId: CLIENT_ID,
    youtubeClientSecret: CLIENT_SECRET,
    youtubeOauthRedirectUrl: REDIRECT,
  }
  return new Proxy(valores as Record<string, unknown>, {
    get(alvo, prop) {
      if (prop === "youtubeClientSecretDefinido") return true
      return Reflect.get(alvo, prop)
    },
  }) as unknown as EnvService
}

interface ChamadaFake {
  tipo: "postForm" | "getJson"
  url: string
  form?: Record<string, string>
  headers?: Record<string, string>
}

/** Transporte OAuth fake — ROTEADOR puro; zero rede googleapis.com. */
class TransporteFake implements TransporteHttpYouTube {
  readonly chamadas: ChamadaFake[] = []

  /** Roteador substituível; default = troca authorization_code de SUCESSO. */
  rotearPostForm: (url: string) => RespostaHttpYouTube = () => ({
    status: 200,
    corpo: { access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600 },
  })

  async postForm(url: string, form: Record<string, string>) {
    this.chamadas.push({ tipo: "postForm", url, form })
    return this.rotearPostForm(url)
  }

  async getJson(url: string, headers: Record<string, string>) {
    this.chamadas.push({ tipo: "getJson", url, headers })
    return { status: 200, corpo: canalOk(), headers: {} }
  }
}

function canalOk(): unknown {
  return { items: [{ id: CHANNEL_ID }] }
}

// ── montagem do cenário (peças reais + transporte fake injetado) ────────────

interface Cenario {
  repoContas: RepositorioContasMemoria
  cofre: CofreService
  oauth: YoutubeOAuthService
  contas: ContasService
  testeManual: TesteConexaoService
  worker1: ExpiraCredenciaisWorkerService
  worker2: ExpiraCredenciaisWorkerService // mesmo estado, relógio em TICK_2
  transporte: TransporteFake
}

/** Monta o cenário completo com as peças REAIS do repositório. */
function montar(now?: () => Date): Cenario {
  const env = envFixtura()
  const repoContas = new RepositorioContasMemoria([contaYoutube()])
  const resolvedor = new ResolvedorContasMemoria(repoContas)
  const repoCofre = new RepositorioCofreMemoria()
  const cofre = new CofreService(new CofreCrypto(env), { paraProjeto: async () => repoCofre })

  const transporte = new TransporteFake()
  const oauth = new YoutubeOAuthService(cofre, resolvedor, transporte, env)

  // Costura real de produção: curinga + testador youtube auto-registrado no
  // construtor (mesmo wiring que o módulo faz). Relógios injetados; os testes
  // avançam `vi.setSystemTime` entre tick e tick.
  function criaWorker(): ExpiraCredenciaisWorkerService {
    return new ExpiraCredenciaisWorkerService(
      resolvedor,
      cofre,
      registro(),
      { listaProjetos: async () => [PROJETO_ID] },
      null,
      { now: now ?? (() => TICK_1), intervalMs: 300_000 },
    )
  }

  const registry = new RegistryDeTestadoresConexao([new TesterCredencial()])
  function registro(): RegistryDeTestadoresConexao {
    return registry
  }
  void new TestadorYoutubeOAuth(oauth, transporte, registry) // auto-registro (efeito esperado)

  const contas = new ContasService(cofre, resolvedor)
  const testeManual = new TesteConexaoService(cofre, resolvedor, registry)

  return { repoContas, cofre, oauth, contas, testeManual, worker1: criaWorker(), worker2: criaWorker(), transporte }
}

function contaYoutube(): ReturnType<typeof contaFixtura> {
  return contaFixtura({ id: CONTA_ID })
}

function contaFixtura(par: Partial<import("../../contas/contas.repositorio").LinhaConta> & { id: number }): import("../../contas/contas.repositorio").LinhaConta {
  return {
    canalTipo: "youtube",
    label: `Conta ${String(par.id)}`,
    scopes: null,
    statusCredencial: null,
    verificadoEm: null,
    credencialRef: null,
    ...par,
  }
}

/** Extrai o `state` assinado da URL de consentimento gerada. */
function stateDaUrl(url: string): string {
  return new URL(url).searchParams.get("state") ?? ""
}

/** Payload OAuth cifrado atual, lido server-side pelo cofre (plaintext). */
async function payloadNoCofre(mont: Cenario): Promise<PayloadOAuthYouTube> {
  return JSON.parse(
    await mont.cofre.obter(PROJETO_ID, CofreService.chaveCredencialConta(CONTA_ID)),
  ) as PayloadOAuthYouTube
}

/** Semeia conexão já existente com access_token VENCIDO (+ refresh opcional). */
async function semearConexaoVencida(
  mont: Cenario,
  opts?: { comRefresh?: boolean },
): Promise<void> {
  const comRefresh = opts?.comRefresh ?? true
  // `expires_at` no PASSADO garante que o consumo/tick tente renovar — é a
  // condição real de "credencial expirada" (margem de refresh não basta).
  const payload = { access_token: ACCESS, refresh_token: comRefresh ? REFRESH : null, expires_at: TICK_2.getTime() - 3_600_000, scope: null, channel_id: CHANNEL_ID } satisfies PayloadOAuthYouTube
  await mont.cofre.colocar(PROJETO_ID, CofreService.chaveCredencialConta(CONTA_ID), JSON.stringify(payload))
  await mont.repoContas.gravarCredencial({
    contaId: CONTA_ID,
    statusCredencial: STATUS_CREDENCIAL_CONECTADA,
    credencialRef: CofreService.chaveCredencialConta(CONTA_ID),
    verificadoEm: new Date(TICK_2.getTime()), // "conectada" logo antes do tick de expiração
  })
}

/** Cenário completo idêntico ao `montar`, só com o POST token roteado. */
function montarComTransporte(
  postFormToken: (url: string) => RespostaHttpYouTube,
): Cenario {
  const env = envFixtura()
  const repoContas = new RepositorioContasMemoria([contaYoutube()])
  const resolvedor = new ResolvedorContasMemoria(repoContas)
  const repoCofre = new RepositorioCofreMemoria()
  const cofre = new CofreService(new CofreCrypto(env), { paraProjeto: async () => repoCofre })

  const transporteBase = new TransporteFake()
  transporteBase.rotearPostForm = () => postFormToken("token")

  const oauth = new YoutubeOAuthService(cofre, resolvedor, transporteBase, env)
  function criaWorker(now: () => Date): ExpiraCredenciaisWorkerService {
    return new ExpiraCredenciaisWorkerService(
      resolvedor,
      cofre,
      registro(),
      { listaProjetos: async () => [PROJETO_ID] },
      null,
      { now, intervalMs: 300_000 },
    )
  }
  const registry = new RegistryDeTestadoresConexao([new TesterCredencial()])
  function registro(): RegistryDeTestadoresConexao {
    return registry
  }
  void new TestadorYoutubeOAuth(oauth, transporteBase, registry) // auto-registro (efeito esperado)

  const contas = new ContasService(cofre, resolvedor)
  const testeManual = new TesteConexaoService(cofre, resolvedor, registry)

  return { repoContas, cofre, oauth, contas, testeManual, worker1: criaWorker(() => TICK_1), worker2: criaWorker(() => TICK_2), transporte: transporteBase }
}

describe("regressão integrada — conexão Google da Tela de Contas (relato do usuário)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: TICK_1.getTime() })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  // ── A. fluxo correto + worker não degrada credencial válida ────────────────

  describe("cenario A — conectar via fluxo correto e tick >=2x mantendo conectada", () => {
    it("authorize→callback conecta; dois ticks com token válido NÃO degradam nem re-carimbam", async () => {
      const mont = montar()

      // Fluxo correto de conexão (o que o relato esperava): consentimento → callback.
      const url = await mont.oauth.urlAutorizacao({ projetoId: PROJETO_ID, contaId: CONTA_ID, ator: "alexandretorqueti" })
      const resultado = await mont.oauth.concluirAutorizacao({ code: "code-google-regres-42", state: stateDaUrl(url), error: undefined })

      expect(resultado.statusCredencial).toBe(STATUS_CREDENCIAL_CONECTADA)
      let conta = mont.repoContas.dump().find((c) => c.id === CONTA_ID)!
      expect(conta?.statusCredencial).toBe(STATUS_CREDENCIAL_CONECTADA)
      expect(conta?.credencialRef).toBe(CofreService.chaveCredencialConta(CONTA_ID))
      expect(mont.repoContas.auditoria.filter((e) => e.acao === ACAO_CONTA_OAUTH_CONECTADA)).toHaveLength(1)

      // Tick 1 — token freshly issued (expires_in 3600 no fake padrão): nada degrada.
      vi.setSystemTime(TICK_1.getTime())
      await mont.worker1.tick()

      conta = mont.repoContas.dump().find((c) => c.id === CONTA_ID)!
      expect(conta?.statusCredencial).toBe(STATUS_CREDENCIAL_CONECTADA)
      expect(mont.repoContas.auditoria.filter((e) => e.acao === ACAO_CONTA_EXPIRACAO_AUTOMATICA)).toHaveLength(0)

      // Tick 2 — o worker roda de novo; continua conectada, sem re-carimbo.
      vi.setSystemTime(TICK_2.getTime())
      await mont.worker2.tick()

      conta = mont.repoContas.dump().find((c) => c.id === CONTA_ID)!
      expect(conta?.statusCredencial).toBe(STATUS_CREDENCIAL_CONECTADA)
      expect(mont.repoContas.auditoria.filter((e) => e.acao === ACAO_CONTA_EXPIRACAO_AUTOMATICA)).toHaveLength(0)

      // Zero rede além do que a validação exige: token freshly issued com
      // expires_in=3600 está fora da margem (MARGEM_REFRESH_MS=60s), então os
      // dois ticks NÃO fazem refresh nem GET extra — só o fluxo OAuth inicial.
      const postForms = mont.transporte.chamadas.filter((c) => c.tipo === "postForm")
      expect(postForms).toHaveLength(1) // apenas a troca authorization_code do callback

      // Canary: nenhum token em linha de auditoria do fluxo inteiro.
      const serialAuditoria = JSON.stringify(mont.repoContas.auditoria)
      expect(serialAuditoria).not.toContain("CANARY-ACCESS")
    })

    it("conectada SEM refresh_token no payload: dois ticks mantêm conectada (não degrada por falta de renovação)", async () => {
      // Variação que produziria exatamente o sintoma "expira logo após conectar":
      // conexão cujo payload não trouxe refresh_token — um tick indevido a derrubaria.
      vi.setSystemTime(new Date("2026-12-23T19:45:00.000Z"))
      const mont = montar()
      await mont.cofre.colocar(
        PROJETO_ID,
        CofreService.chaveCredencialConta(CONTA_ID),
        JSON.stringify({ access_token: ACCESS, refresh_token: null, expires_at: TICK_1.getTime() + 3_600_000, scope: null, channel_id: CHANNEL_ID }),
      )
      await mont.repoContas.gravarCredencial({
        contaId: CONTA_ID,
        statusCredencial: STATUS_CREDENCIAL_CONECTADA,
        credencialRef: CofreService.chaveCredencialConta(CONTA_ID),
        verificadoEm: new Date(),
      })

      vi.setSystemTime(TICK_1.getTime())
      await mont.worker1.tick()
      let conta = mont.repoContas.dump().find((c) => c.id === CONTA_ID)!
      expect(conta?.statusCredencial).toBe(STATUS_CREDENCIAL_CONECTADA)

      vi.setSystemTime(TICK_2.getTime())
      await mont.worker2.tick()
      conta = mont.repoContas.dump().find((c) => c.id === CONTA_ID)!
      expect(conta?.statusCredencial).toBe(STATUS_CREDENCIAL_CONECTADA)
    })

    it("access_token vencido no tick: refresh preventivo sem intervenção mantém conectada (não expira)", async () => {
      const ACCESS_NOVO = "***".padEnd(48, "-")
      // Cenário idêntico ao `montar`, só com o POST token roteado para um
      // refresh de SUCESSO (token renovado em vez de revogado).
      const mont = montarComTransporte(() => ({ status: 200, corpo: { access_token: ACCESS_NOVO, expires_in: 3600 } }))
      await semearConexaoVencida(mont)

      vi.setSystemTime(TICK_1.getTime())
      await mont.worker1.tick()

      let conta = mont.repoContas.dump().find((c) => c.id === CONTA_ID)!
      expect(conta?.statusCredencial).toBe(STATUS_CREDENCIAL_CONECTADA)
      // Refresh realmente ocorreu e a cifra foi repersistida com o token novo.
      expect(mont.transporte.chamadas.filter((c) => c.tipo === "postForm")).toHaveLength(1)
      const payload = await payloadNoCofre(mont)
      expect(payload.access_token).toBe(ACCESS_NOVO)

      // Tick 2 (relógio do worker em TICK_2, sem avanço manual — o serviço usa
      // Date.now() interno apenas para expires_at; a decisão é do relógio injetado).
      await mont.worker2.tick()

      conta = mont.repoContas.dump().find((c) => c.id === CONTA_ID)!
      expect(conta?.statusCredencial).toBe(STATUS_CREDENCIAL_CONECTADA)
    })
  })

  // ── B. invalid_grant genuíno → expirada uma única vez + audit correto ───────

  describe("cenario B — invalid_grant genuino no refresh", () => {
    it("refresh revogado: tick marca expirada UMA vez, com audit+motivo corretos e ponteiro intocado; tick seguinte não reprocessa", async () => {
      vi.setSystemTime(new Date("2026-12-23T19:45:00.000Z"))
      const mont = montarComTransporte((url) => ({ status: 400, corpo: { error: "invalid_grant" } }))
      await semearConexaoVencida(mont)

      // Tick 1 — token vencido → refresh → Google devolve invalid_grant (genuíno).
      // O worker usa o relógio injetado do cenario (`() => TICK_1`); os ticks
      // explícitos abaixo avançam `vi.setSystemTime` só para efeitos colaterais.
      await mont.worker1.tick()

      let conta = mont.repoContas.dump().find((c) => c.id === CONTA_ID)!
      expect(conta?.statusCredencial).toBe(STATUS_CREDENCIAL_EXPIRADA)
      expect(conta?.credencialRef).toBe(CofreService.chaveCredencialConta(CONTA_ID)) // ponteiro intocado (não desconecta)

      // Audit exato do flip automático (ator do fluxo OAuth + motivo canônico).
      const audits = mont.repoContas.auditoria.filter((e) => e.acao === ACAO_CONTA_OAUTH_EXPIRADA && e.entidadeId === CONTA_ID)
      expect(audits).toHaveLength(1)
      expect(audits[0]?.ator).toBe("oauth_youtube_refresh")
      expect(JSON.stringify(audits[0]?.payload)).toContain('"motivo":"invalid_grant"')
      expect(JSON.stringify(mont.repoContas.auditoria)).not.toContain("CANARY-REFRESH")

      // Tick 2 — a seleção É o filtro: expirada nunca é reprocessada; audit não duplica.
      vi.setSystemTime(TICK_2.getTime())
      await mont.worker2.tick()

      conta = mont.repoContas.dump().find((c) => c.id === CONTA_ID)!
      expect(conta?.statusCredencial).toBe(STATUS_CREDENCIAL_EXPIRADA)
      expect(mont.repoContas.auditoria.filter((e) => e.acao === ACAO_CONTA_OAUTH_EXPIRADA)).toHaveLength(1)
    })

    it("mensagem visível ao usuário: teste manual sobre credencial revogada devolve motivo estático de reconexão", async () => {
      const mont = montarComTransporte(() => ({ status: 400, corpo: { error: "invalid_grant" } }))
      await semearConexaoVencida(mont)

      const r = await mont.testeManual.testaConta({ projetoId: PROJETO_ID, contaId: CONTA_ID, ator: "alexandretorqueti" })

      expect(r.status).toBe(STATUS_CREDENCIAL_EXPIRADA)
      // Mensagem clara para o usuário — sem eco do corpo/credencial (REQ-NF-001).
      expect(r.motivo).toBe(MOTIVO_TOKEN_EXPIRADO)
      expect(JSON.stringify(r)).not.toContain("CANARY")
    })

    it("consumidor após invalid_grant recebe erro de domínio claro (fila não trava)", async () => {
      const mont = montarComTransporte(() => ({ status: 400, corpo: { error: "invalid_grant" } }))
      await semearConexaoVencida(mont)

      await expect(mont.oauth.getValidAccessToken({ projetoId: PROJETO_ID, contaId: CONTA_ID })).rejects.toBeInstanceOf(ErroCredencialExpirada)

      const conta = mont.repoContas.dump().find((c) => c.id === CONTA_ID)!
      expect(conta?.statusCredencial).toBe(STATUS_CREDENCIAL_EXPIRADA)
    })
  })

  // ── C. guard-rail H1 pós-fix: credencial manual nunca vira "conectada" ───────

  describe("cenario C — H1: caminho manual nao chega mais a 'conectada'", () => {
    it("credencial manual para canal youtube é recusada sem efeito; ticks nenhum encontram conectada", async () => {
      vi.setSystemTime(TICK_1.getTime())
      const mont = montar()

      await expect(
        mont.contas.conectar({ projetoId: PROJETO_ID, contaId: CONTA_ID, ator: "alexandretorqueti", credencial: "token-digitado-a-mao" }),
      ).rejects.toBeInstanceOf(ErroConexaoManualYouTube)

      // Nenhum efeito colateral: status segue nulo (nunca `conectada`), zero rede.
      let conta = mont.repoContas.dump().find((c) => c.id === CONTA_ID)!
      expect(conta?.statusCredencial).toBeNull()
      expect(mont.transporte.chamadas).toHaveLength(0)

      // Dois ticks sobre a conta que NUNCA ficou conectada legitimamente.
      await mont.worker1.tick()
      vi.setSystemTime(TICK_2.getTime())
      await mont.worker2.tick()

      conta = mont.repoContas.dump().find((c) => c.id === CONTA_ID)!
      expect(conta?.statusCredencial).toBeNull()
    })

    it("conta youtube já 'expirada' não é reprocessada pelo tick mesmo sem testador registrado (seleção é o filtro)", async () => {
      const env = envFixtura()
      const repoContas = new RepositorioContasMemoria([contaFixtura({ id: CONTA_ID, statusCredencial: STATUS_CREDENCIAL_EXPIRADA })])
      const resolvedor = new ResolvedorContasMemoria(repoContas)
      const repoCofre = new RepositorioCofreMemoria()
      const cofre = new CofreService(new CofreCrypto(env), { paraProjeto: async () => repoCofre })

      // Registry SEM testador youtube: se houvesse reprocessamento indevido de
      // expirada, o worker registraria falha; a seleção por status impede tudo.
      const registryVazio = new RegistryDeTestadoresConexao([])
      const workerSozinho = new ExpiraCredenciaisWorkerService(
        resolvedor, cofre, registryVazio, { listaProjetos: async () => [PROJETO_ID] }, null, { now: () => TICK_2 },
      )
      await workerSozinho.tick()

      const conta = repoContas.dump().find((c) => c.id === CONTA_ID)!
      expect(conta?.statusCredencial).toBe(STATUS_CREDENCIAL_EXPIRADA)
    })
  })
})
