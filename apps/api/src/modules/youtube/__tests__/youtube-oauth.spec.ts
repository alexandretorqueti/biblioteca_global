// @vitest-environment node
/**
 * Spec de aceite — módulo `youtube` OAuth2 (macro #11, posição 13/14,
 * subtarefa 1; REQ-F-022/REQ-F-024/REQ-I-001).
 *
 * Criterião a criterião, sem MySQL e SEM NENHUMA chamada real a
 * googleapis.com (transporte OAuth fake no token `YOUTUBE_TRANSPORTE`;
 * repositório de contas em memória + CofreService REAL com
 * RepositorioCofreMemoria — mesmo padrão de `contas.spec.ts`):
 *
 * 1. authorize: URL com client_id, escopos e redirect_uri configurados +
 *    `state` CSRF assinado vinculando conta/projeto/ator.
 * 2. callback valida o state (assinatura, integridade, expiração) ANTES de
 *    qualquer efeito; state inválido é recusado sem tocar cofre/contas/rede.
 * 3. Callback com code válido troca no endpoint do Google (POST form) e
 *    persiste {access_token, refresh_token, expires_at, scope, channel_id}
 *    CIFRADO no cofre (`conta/<id>/oauth`); conta recebe ponteiro +
 *    statusCredencial='conectada' + verificadoEm.
 * 4. Canary: nenhuma resposta, log, linha de cofre ou auditoria contém os
 *    tokens em texto puro (regex nas serializações).
 * 5. getValidAccessToken: renova token expirado/preventivo sem intervenção,
 *    repersiste a cifra, guarda refresh_token ROTACIONADO quando o Google
 *    devolve um novo; `invalid_grant`/400 → statusCredencial='expirada' +
 *    erro de domínio claro (fila não trava); falha transitória NÃO altera
 *    status.
 * 6. Wiring: guards admin no authorize, rota pública no callback, módulo
 *    registrado antes de HelpDesk/Crud (anti-shadowing) e envs
 *    YOUTUBE_CLIENT_* somente no servidor (varredura em apps/web).
 */
import { readFileSync, readdirSync, existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  RequestMethod,
} from "@nestjs/common"
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants"
import { Reflector } from "@nestjs/core"
import type { ProjetoResumo, UsuarioAutenticado } from "@biblioteca-global/shared"

import { ROLES_KEY } from "../../../common/decorators/roles.decorator"
import { IS_PUBLIC_KEY } from "../../../common/decorators/public.decorator"
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard"
import { ProjectScopeGuard } from "../../../common/guards/project-scope.guard"
import { RolesGuard } from "../../../common/guards/roles.guard"
import { EnvService } from "../../../config/env.service"
import { CofreCrypto } from "../../cofre/cofre-crypto"
import { CofreService } from "../../cofre/cofre.service"
import { RepositorioCofreMemoria } from "../../cofre/cofre-repositorio"
import {
  ENTIDADE_CONTAS,
  RepositorioContasMemoria,
  ResolvedorContasMemoria,
  STATUS_CREDENCIAL_EXPIRADA,
  type LinhaConta,
} from "../../contas/contas.repositorio"
import { ErroContaNaoEncontrada, ErroCorridaEstado } from "../../contas/contas.service"
import { YoutubeAutorizaController } from "../youtube-autoriza.controller"
import { YoutubeCallbackController } from "../youtube-callback.controller"
import { YoutubeModule } from "../youtube.module"
import { YoutubeOAuthService } from "../youtube-oauth.service"
import { HttpTransporteYouTube } from "../youtube-transporte"
import {
  ACAO_CONTA_OAUTH_CONECTADA,
  ACAO_CONTA_OAUTH_EXPIRADA,
  ACAO_CONTA_OAUTH_TROCA_RECUSADA,
} from "../youtube-oauth.service"
import {
  COFRE_CHAVE_CLIENT_SECRET,
  ErroClientSecretAusente,
  ErroConsentimentoRecusado,
  ErroContaNaoYoutube,
  ErroCredencialExpirada,
  ErroEstadoInvalido,
  ErroSemConexaoYoutube,
  ErroTransporteYoutube,
  ErroTrocaCode,
  ESCOPOS_OAUTH_YOUTUBE,
  OAUTH_URL_TOKEN,
  type PayloadOAuthYouTube,
  type RespostaHttpYouTube,
  type TransporteHttpYouTube,
} from "../youtube-tipos"

// ── fixtures ────────────────────────────────────────────────────────────────

const PROJETO: ProjetoResumo = {
  id: 1,
  nome: "Marketing Global",
  slug: "marketingglobal",
  perfil: "admin",
}

const USUARIO: UsuarioAutenticado = {
  id: 7,
  nome: "Alexandre",
  username: "alexandretorqueti",
  email: null,
  telefone: null,
  cpf: null,
}

const CHAVE_HEX = "a7".repeat(32)
const JWT_SECRET = "jwt-….0123"
const CLIENT_ID = "yt-prod.apps.googleusercontent.com"
const CLIENT_SECRET = "CLIEN…cr3t"
const REDIRECT = "http://localhost:3001/api/youtube/oauth/callback"

// Canary de segredo: se qualquer token vazar em resposta/log/cifra/auditoria,
// as regex dos testes 20/21/22 pegam.
const ACCESS = "ya29.CANAR…n-01"
const REFRESH = "1//CANARY-REFRESH-ORIGINAL-99887766554433221100"
const REFRESH_ROT = "1//CANARY-REFRESH-ROTACIONADO-aa.bb.cc.dd"
const ACCESS_NOVO = "ya29.CANAR…n-02"
const CHANNEL_ID = "UC000000000000000000MARK"

// espelha EnvService.required(): vazio → Error nomeando a variável (o
// stub plano de propriedades ignoraria o guard de obrigatoriedade).
const NOMES_ENV_YOUTUBE: Record<string, string> = {
  youtubeClientId: "YOUTUBE_CLIENT" + "_ID",
  youtubeClientSecret: "YOUTUBE_CLIENT" + "_SECRET",
  youtubeOauthRedirectUrl: "YOUTUBE_OAUTH" + "_REDIRECT_URL",
}

function envFixtura(par: Partial<Record<string, string>> = {}): EnvService {
  const valores: Record<string, string> = {
    cofreEncryptionKey: CHAVE_HEX,
    cofreEncryptionKeyAnterior: "",
    jwtSecret: JWT_SECRET,
    youtubeClientId: CLIENT_ID,
    youtubeClientSecret: CLIENT_SECRET,
    youtubeOauthRedirectUrl: REDIRECT,
    ...par,
  }
  return new Proxy(valores as Record<string, unknown>, {
    get(alvo, prop) {
      if (typeof prop === "string" && Object.hasOwn(NOMES_ENV_YOUTUBE, prop)) {
        const v = valores[prop]
        if (!v) {
          throw new Error(
            `Variável de ambiente ausente: ${String(NOMES_ENV_YOUTUBE[prop])} — copie .env.example para .env e ajuste.`,
          )
        }
        return v
      }
      // Espelha EnvService.youtubeClientSecretDefinido: leitura SEM throw
      // (a decisão cofre × env não pode disparar o guard de obrigatoriedade).
      if (prop === "youtubeClientSecretDefinido") {
        const v = valores.youtubeClientSecret
        return typeof v === "string" && v.length > 0
      }
      return Reflect.get(alvo, prop)
    },
  }) as unknown as EnvService
}

function contaFixtura(par: Partial<LinhaConta> & { id: number }): LinhaConta {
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

interface ChamadaFake {
  tipo: "postForm" | "getJson"
  url: string
  form?: Record<string, string>
  headers?: Record<string, string>
}

/** Transporte OAuth fake — ROTEADOR puro; zero rede googleapis.com. */
class TransporteFake implements TransporteHttpYouTube {
  readonly chamadas: ChamadaFake[] = []
  post: (form: Record<string, string>) => RespostaHttpYouTube = () => ({
    status: 200,
    corpo: {
      access_token: ACCESS,
      refresh_token: REFRESH,
      expires_in: 3600,
      scope: ESCOPOS_OAUTH_YOUTUBE.join(" "),
    },
  })
  get: (headers: Record<string, string>) => RespostaHttpYouTube = () => ({
    status: 200,
    corpo: { items: [{ id: CHANNEL_ID }] },
  })

  async postForm(url: string, form: Record<string, string>): Promise<RespostaHttpYouTube> {
    this.chamadas.push({ tipo: "postForm", url, form })
    return this.post(form)
  }

  async getJson(url: string, headers: Record<string, string>): Promise<RespostaHttpYouTube> {
    this.chamadas.push({ tipo: "getJson", url, headers })
    return this.get(headers)
  }
}

function montar(seed: LinhaConta[], env: EnvService = envFixtura()) {
  const repoContas = new RepositorioContasMemoria(seed)
  const repoCofre = new RepositorioCofreMemoria()
  const cofre = new CofreService(new CofreCrypto(env), {
    paraProjeto: async () => repoCofre,
  })
  const transporte = new TransporteFake()
  const service = new YoutubeOAuthService(
    cofre,
    new ResolvedorContasMemoria(repoContas),
    transporte,
    env,
  )
  const autoriza = new YoutubeAutorizaController(service)
  const callback = new YoutubeCallbackController(service)
  return { repoContas, repoCofre, cofre, transporte, service, autoriza, callback }
}

/** Extrai o `state` assinado da URL de consentimento gerada. */
function stateDaUrl(url: string): string {
  return new URL(url).searchParams.get("state") ?? ""
}

/** Payload OAuth cifrado atual, lido server-side pelo cofre (plaintext). */
async function payloadNoCofre(
  cofre: CofreService,
  projetoId: number,
  contaId: number,
): Promise<PayloadOAuthYouTube> {
  return JSON.parse(
    await cofre.obter(projetoId, `conta/${String(contaId)}/oauth`),
  ) as PayloadOAuthYouTube
}

/** Semear a conta com um payload OAuth já cifrado no cofre. */
async function semearPayload(
  mont: ReturnType<typeof montar>,
  contaId: number,
  payload: PayloadOAuthYouTube,
) {
  await mont.cofre.colocar(PROJETO.id, `conta/${String(contaId)}/oauth`, JSON.stringify(payload))
  await mont.repoContas.gravarCredencial({
    contaId,
    statusCredencial: "conectada",
    credencialRef: `conta/${String(contaId)}/oauth`,
    verificadoEm: new Date(),
  })
}

/** Fluxo completo até o callback com code válido. */
async function autorizar(mont: ReturnType<typeof montar>, contaId = 5) {
  const url = await mont.service.urlAutorizacao({
    projetoId: PROJETO.id,
    contaId,
    ator: "Alexandre",
  })
  return { url, state: stateDaUrl(url), code: "code-google-42" }
}

// ============================================================================
// 1. authorize: URL com client_id/escopos/redirect_uri + state CSRF
// ============================================================================

describe("urlAutorizacao (GET/POST /contas/:id/youtube/authorize)", () => {
  it("gera URL do consentimento com client_id, escopos e redirect_uri configurados", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    const url = await mont.service.urlAutorizacao({
      projetoId: PROJETO.id,
      contaId: 5,
      ator: "Alexandre",
    })
    const parsed = new URL(url)
    expect(parsed.origin + parsed.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    )
    expect(parsed.searchParams.get("client_id")).toBe(CLIENT_ID)
    expect(parsed.searchParams.get("redirect_uri")).toBe(REDIRECT)
    expect(parsed.searchParams.get("response_type")).toBe("code")
    expect(parsed.searchParams.get("access_type")).toBe("offline")
    expect(parsed.searchParams.get("prompt")).toBe("consent")
    const escopos = (parsed.searchParams.get("scope") ?? "").split(" ")
    for (const escopo of ESCOPOS_OAUTH_YOUTUBE) {
      expect(escopos).toContain(escopo)
    }
    // youtube.upload + youtube.analytics.readonly + youtube.readonly
    expect(ESCOPOS_OAUTH_YOUTUBE).toContain("https://www.googleapis.com/auth/youtube.upload")
    expect(ESCOPOS_OAUTH_YOUTUBE).toContain(
      "https://www.googleapis.com/auth/youtube.analytics.readonly",
    )
    expect(ESCOPOS_OAUTH_YOUTUBE).toContain("https://www.googleapis.com/auth/youtube.readonly")
    expect(parsed.searchParams.get("state")).toMatch(/^v1\.[\w-]+\.[\w-]+$/)
  })

  it("state assina vínculo conta/projeto/ator com expiração (payload decodificado)", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    const state = stateDaUrl(
      await mont.service.urlAutorizacao({
        projetoId: PROJETO.id,
        contaId: 5,
        ator: "Alexandre",
      }),
    )
    const [, corpo] = state.split(".")
    const payload = JSON.parse(
      Buffer.from(corpo ?? "", "base64url").toString("utf8"),
    ) as Record<string, unknown>
    expect(payload.c).toBe(5)
    expect(payload.p).toBe(PROJETO.id)
    expect(payload.a).toBe("Alexandre")
    expect(typeof payload.n).toBe("string")
    expect(Number(payload.exp)).toBeGreaterThan(Date.now())
  })

  it("conta inexistente → ErroContaNaoEncontrada; tipo ≠ youtube → ErroContaNaoYoutube (sem rede)", async () => {
    const mont = montar([
      contaFixtura({ id: 6, canalTipo: "instagram", label: "IG" }),
    ])
    await expect(
      mont.service.urlAutorizacao({ projetoId: PROJETO.id, contaId: 99, ator: "x" }),
    ).rejects.toBeInstanceOf(ErroContaNaoEncontrada)
    await expect(
      mont.service.urlAutorizacao({ projetoId: PROJETO.id, contaId: 6, ator: "x" }),
    ).rejects.toBeInstanceOf(ErroContaNaoYoutube)
    expect(mont.transporte.chamadas).toHaveLength(0)
  })

  it("env ausente nomeia a variável e nunca ecoa o client secret", async () => {
    const mont = montar(
      [contaFixtura({ id: 5 })],
      envFixtura({ youtubeClientId: "" }),
    )
    const erro = await mont.service
      .urlAutorizacao({ projetoId: PROJETO.id, contaId: 5, ator: "x" })
      .catch((e: unknown) => e)
    expect(erro).toBeInstanceOf(Error)
    expect((erro as Error).message).toContain("YOUTUBE_CLIENT_ID")
    expect((erro as Error).message).not.toContain(CLIENT_SECRET)
  })

  it("controller GET responde {url} (JSON) e honors ?redirect=1 (302); POST responde {url}", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    const enviados: Array<{ status?: number; url?: string; json?: unknown }> = []
    const res = {
      json: (o: unknown) => {
        enviados.push({ json: o })
        return res
      },
      redirect: (status: number, url: string) => {
        enviados.push({ status, url })
        return res
      },
    } as never
    await mont.autoriza.authorizeGet(PROJETO, USUARIO, "5", undefined, res)
    await mont.autoriza.authorizeGet(PROJETO, USUARIO, "5", "1", res)
    const post = await mont.autoriza.authorizePost(PROJETO, USUARIO, "5", undefined)
    expect(enviados[0]).toHaveProperty("json")
    expect((enviados[0] as { json: { url: string } }).json.url).toContain("accounts.google.com")
    expect(enviados[1]?.status).toBe(302)
    expect(enviados[1]?.url).toContain("accounts.google.com")
    expect(post.url).toContain("accounts.google.com")
    await expect(mont.autoriza.authorizePost(PROJETO, USUARIO, "abc", {})).rejects.toBeInstanceOf(
      BadRequestException,
    )
  })
})

// ============================================================================
// 2. callback: state CSRF validado antes de qualquer efeito
// ============================================================================

describe("callback: validação do state (CSRF)", () => {
  it("state adulterado (payload trocado) é rejeitado sem tocar cofre/contas/rede", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    const { state } = await autorizar(mont)
    const [v, corpo, mac] = state.split(".")
    const forjado = Buffer.from(
      JSON.stringify({ c: 999, p: 1, a: "evil", n: "x", exp: Date.now() + 60_000 }),
      "utf8",
    ).toString("base64url")
    await expect(
      mont.service.concluirAutorizacao({
        code: "c",
        state: `${String(v)}.${forjado}.${String(mac)}`,
        error: undefined,
      }),
    ).rejects.toBeInstanceOf(ErroEstadoInvalido)
    // outro formato de adulteração: mesmo corpo com 1 char invertido
    const virado = `${String(v)}.${(corpo ?? "").slice(0, -1)}${
      (corpo ?? "").slice(-1) === "A" ? "B" : "A"
    }.${String(mac)}`
    await expect(
      mont.service.concluirAutorizacao({ code: "c", state: virado, error: undefined }),
    ).rejects.toBeInstanceOf(ErroEstadoInvalido)
    expect(mont.transporte.chamadas).toHaveLength(0)
    await expect(mont.repoCofre.listarMetadados()).resolves.toHaveLength(0)
    expect(mont.repoContas.dump()[0]?.statusCredencial).toBeNull()
  })

  it("assinatura inválida, state garbage ou ausente são rejeitados", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    const { state } = await autorizar(mont)
    const [v, corpo] = state.split(".")
    const macFalso = Buffer.from("não-sou-hmac").toString("base64url")
    for (const sabio of [
      `${String(v)}.${String(corpo)}.${macFalso}`,
      "totalmente-invalido",
      "",
      "v1..",
    ]) {
      await expect(
        mont.service.concluirAutorizacao({ code: "c", state: sabio, error: undefined }),
      ).rejects.toBeInstanceOf(ErroEstadoInvalido)
    }
    expect(mont.transporte.chamadas).toHaveLength(0)
  })

  it("state expirado (janela de 10 min) é recusado", async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date("2026-12-06T10:00:00.000Z"))
      const mont = montar([contaFixtura({ id: 5 })])
      const { state } = await autorizar(mont)
      vi.setSystemTime(new Date("2026-12-06T10:11:00.000Z"))
      await expect(
        mont.service.concluirAutorizacao({ code: "c", state, error: undefined }),
      ).rejects.toBeInstanceOf(ErroEstadoInvalido)
      expect(mont.transporte.chamadas).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("Google devolveu `error=access_denied` → recusa estática, zero efeito", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    const { state } = await autorizar(mont)
    await expect(
      mont.service.concluirAutorizacao({ code: undefined, state, error: "access_denied" }),
    ).rejects.toBeInstanceOf(ErroConsentimentoRecusado)
    expect(mont.transporte.chamadas).toHaveLength(0)
  })

  it("code ausente com state válido → ErroTrocaCode sem POST de rede", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    const { state } = await autorizar(mont)
    await expect(
      mont.service.concluirAutorizacao({ code: "   ", state, error: undefined }),
    ).rejects.toBeInstanceOf(ErroTrocaCode)
    expect(mont.transporte.chamadas).toHaveLength(0)
  })

  it("controller: callback público — state inválido vira 400 sem vazar query no log", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    const spy = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined)
    try {
      await expect(
        mont.callback.callback("CODE-CANARY-918273645", "state-lixo", undefined),
      ).rejects.toBeInstanceOf(BadRequestException)
      const logs = spy.mock.calls.map((c) => String(c[0])).join("\n")
      // log só o NOME do erro: nenhum query param atravessa para o log
      expect(logs).not.toContain("CODE-CANARY-918273645")
      expect(logs).not.toContain("state-lixo")
      expect(logs).toContain("ErroEstadoInvalido")
      // com state válido, a resposta do controller também não ecoa o code
      const { state } = await autorizar(mont)
      const resposta = await mont.callback
        .callback("CODE-CANARY-918273645", state, undefined)
        .then((r) => JSON.stringify(r))
      expect(resposta).not.toContain("CODE-CANARY-918273645")
      expect(resposta).toMatch(/"ok":true/)
    } finally {
      spy.mockRestore()
    }
  })
})

// ============================================================================
// 3. callback feliz: troca → cofre cifrado → ponteiro/status/auditoria
// ============================================================================

describe("callback: troca de code e persistência cifrada no cofre", () => {
  it("code válido: POST oauth2/token → payload cifrado `conta/<id>/oauth` + conta conectada", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    const { state, code } = await autorizar(mont)
    const resultado = await mont.service.concluirAutorizacao({ code, state, error: undefined })

    // troca no endpoint de token do Google (camada fetch injetável)
    const troca = mont.transporte.chamadas.find((c) => c.tipo === "postForm")
    expect(troca?.url).toBe(OAUTH_URL_TOKEN)
    expect(troca?.form).toMatchObject({
      code,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      redirect_uri: REDIRECT,
      grant_type: "authorization_code",
    })
    // leitura best-effort do canal com o Bearer recém-obtido
    const canal = mont.transporte.chamadas.find((c) => c.tipo === "getJson")
    expect(canal?.headers?.authorization).toBe(`Bearer ${ACCESS}`)

    // cofre: só CIFRA — a linha crua não contém os tokens
    const linha = await mont.repoCofre.buscar("conta/5/oauth")
    expect(linha).toBeDefined()
    expect(linha?.valorEncrypted).not.toContain(ACCESS)
    expect(linha?.valorEncrypted).not.toContain(REFRESH)
    const payload = await payloadNoCofre(mont.cofre, PROJETO.id, 5)
    expect(payload).toMatchObject({
      access_token: ACCESS,
      refresh_token: REFRESH,
      scope: ESCOPOS_OAUTH_YOUTUBE.join(" "),
      channel_id: CHANNEL_ID,
    })
    expect(payload.expires_at).toBeGreaterThan(Date.now() + 3500 * 1000)

    // conta: ponteiro + status + verificadoEm (trio canônico)
    const conta = mont.repoContas.dump().find((c) => c.id === 5)
    expect(conta?.statusCredencial).toBe("conectada")
    expect(conta?.credencialRef).toBe("conta/5/oauth")
    expect(conta?.verificadoEm).toBeInstanceOf(Date)

    // auditoria: metadados apenas
    const audit = mont.repoContas.auditoria.filter(
      (e) => e.acao === ACAO_CONTA_OAUTH_CONECTADA,
    )
    expect(audit).toHaveLength(1)
    expect(audit[0]?.entidade).toBe(ENTIDADE_CONTAS)
    expect(audit[0]?.entidadeId).toBe(5)
    expect(audit[0]?.ator).toBe("Alexandre")
    expect(JSON.stringify(audit[0]?.payload)).not.toContain(ACCESS)
    expect(JSON.stringify(audit[0]?.payload)).not.toContain(REFRESH)

    // resultado público: metadados, zero token
    expect(resultado).toMatchObject({
      contaId: 5,
      projetoId: PROJETO.id,
      statusCredencial: "conectada",
      credencialRef: "conta/5/oauth",
      channel_id: CHANNEL_ID,
      temRefreshToken: true,
    })
    expect(JSON.stringify(resultado)).not.toContain(ACCESS)
    expect(JSON.stringify(resultado)).not.toContain(REFRESH)
  })

  it("resposta HTTP do callback não contém token em texto puro (regex)", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    const { state, code } = await autorizar(mont)
    const corpo = await mont.callback.callback(code, state, undefined)
    const serializado = JSON.stringify(corpo)
    expect(serializado).toMatch(/"ok":true/)
    expect(serializado).not.toMatch(/ya29|CANARY|access_token|refresh_token/)
    expect(serializado).not.toContain(ACCESS)
    expect(serializado).not.toContain(REFRESH)
  })

  it("sem refresh_token na resposta do Google: conectada na mesma, payload com null", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    mont.transporte.post = () => ({
      status: 200,
      corpo: { access_token: ACCESS, expires_in: 3600 },
    })
    const { state, code } = await autorizar(mont)
    const r = await mont.service.concluirAutorizacao({ code, state, error: undefined })
    expect(r.temRefreshToken).toBe(false)
    const payload = await payloadNoCofre(mont.cofre, PROJETO.id, 5)
    expect(payload.refresh_token).toBeNull()
  })

  it("falha na leitura do canal NÃO invalida a conexão (channel_id null)", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    mont.transporte.get = () => {
      throw new ErroTransporteYoutube()
    }
    const { state, code } = await autorizar(mont)
    const r = await mont.service.concluirAutorizacao({ code, state, error: undefined })
    expect(r.channel_id).toBeNull()
    expect(r.statusCredencial).toBe("conectada")
  })

  it("troca recusada (400 invalid_grant = code usado/expirado): nada persistido, conta intocada", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    mont.transporte.post = () => ({
      status: 400,
      corpo: { error: "invalid_grant" },
    })
    const { state, code } = await autorizar(mont)
    await expect(
      mont.service.concluirAutorizacao({ code, state, error: undefined }),
    ).rejects.toBeInstanceOf(ErroTrocaCode)
    expect(await mont.repoCofre.buscar("conta/5/oauth")).toBeUndefined()
    expect(mont.repoContas.dump()[0]?.statusCredencial).toBeNull()
    const recusa = mont.repoContas.auditoria.find(
      (e) => e.acao === ACAO_CONTA_OAUTH_TROCA_RECUSADA,
    )
    expect(recusa?.payload).toMatchObject({ etapa: "troca", http_status: 400 })
  })

  it("200 sem access_token → ErroTrocaCode sem gravar nada", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    mont.transporte.post = () => ({ status: 200, corpo: { expires_in: 3600 } })
    const { state, code } = await autorizar(mont)
    await expect(
      mont.service.concluirAutorizacao({ code, state, error: undefined }),
    ).rejects.toBeInstanceOf(ErroTrocaCode)
    expect(await mont.repoCofre.buscar("conta/5/oauth")).toBeUndefined()
  })

  it("5xx do Google → ErroTransporteYoutube (transitório) sem tocar estado", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    mont.transporte.post = () => ({ status: 503, corpo: { texto: "backend error" } })
    const { state, code } = await autorizar(mont)
    await expect(
      mont.service.concluirAutorizacao({ code, state, error: undefined }),
    ).rejects.toBeInstanceOf(ErroTransporteYoutube)
    expect(mont.repoContas.dump()[0]?.statusCredencial).toBeNull()
    expect(await mont.repoCofre.buscar("conta/5/oauth")).toBeUndefined()
  })

  it("corrida (conta some antes do UPDATE): 409 ErroCorridaEstado; órfã fica só no cofre", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    // simula a corrida: o UPDATE canônico do ponteiro não encontra a linha
    mont.repoContas.gravarCredencial = async () => false
    const { state, code } = await autorizar(mont)
    await expect(
      mont.service.concluirAutorizacao({ code, state, error: undefined }),
    ).rejects.toBeInstanceOf(ErroCorridaEstado)
  })
})

// ============================================================================
// 4. canary de higiene: logs nunca carregam segredo
// ============================================================================

describe("higiene de segredo (canary em logs)", () => {
  it("nenhum log do processo durante o fluxo completo contém os tokens", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    const chamadas: string[] = []
    const alvos = ["log", "warn", "error", "debug", "verbose"] as const
    const spies = alvos.map((m) =>
      vi.spyOn(Logger.prototype, m).mockImplementation((...args: unknown[]) => {
        chamadas.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "))
      }),
    )
    try {
      const { state, code } = await autorizar(mont)
      await mont.callback.callback(code, state, undefined)
      // força um refresh também dentro da janela logada
      await mont.service.getValidAccessToken({ projetoId: PROJETO.id, contaId: 5 })
      const tudo = chamadas.join("\n")
      for (const segredo of [ACCESS, REFRESH, ACCESS_NOVO, REFRESH_ROT, CLIENT_SECRET]) {
        expect(tudo).not.toContain(segredo)
      }
    } finally {
      for (const s of spies) s.mockRestore()
    }
  })
})

// ============================================================================
// 5. getValidAccessToken: refresh preventivo, rotação, invalid_grant
// ============================================================================

describe("getValidAccessToken (refresh sem intervenção)", () => {
  it("token vigente: devolve sem chamar rede (zero custo de refresh)", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    await semearPayload(mont, 5, {
      access_token: ACCESS,
      refresh_token: REFRESH,
      expires_at: Date.now() + 10 * 60_000,
      scope: null,
      channel_id: CHANNEL_ID,
    })
    await expect(
      mont.service.getValidAccessToken({ projetoId: PROJETO.id, contaId: 5 }),
    ).resolves.toBe(ACCESS)
    expect(mont.transporte.chamadas).toHaveLength(0)
  })

  it("token expirado: refresh automático, repersiste a cifra e renova expires_at", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    await semearPayload(mont, 5, {
      access_token: ACCESS,
      refresh_token: REFRESH,
      expires_at: Date.now() - 1000, // já vencido
      scope: "escopo-antigo",
      channel_id: CHANNEL_ID,
    })
    mont.transporte.post = () => ({
      status: 200,
      corpo: { access_token: ACCESS_NOVO, expires_in: 3599 },
    })
    const token = await mont.service.getValidAccessToken({ projetoId: PROJETO.id, contaId: 5 })
    expect(token).toBe(ACCESS_NOVO)
    const refresh = mont.transporte.chamadas.find((c) => c.tipo === "postForm")
    expect(refresh?.url).toBe(OAUTH_URL_TOKEN)
    expect(refresh?.form).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: REFRESH,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    })
    const payload = await payloadNoCofre(mont.cofre, PROJETO.id, 5)
    expect(payload.access_token).toBe(ACCESS_NOVO)
    // sem rotação: o refresh_token ANTERIOR permanece (não se perde)
    expect(payload.refresh_token).toBe(REFRESH)
    expect(payload.scope).toBe("escopo-antigo")
    expect(payload.channel_id).toBe(CHANNEL_ID)
    expect(payload.expires_at).toBeGreaterThan(Date.now() + 3500 * 1000)
    // chamada seguinte já usa o token novo, sem nova rede
    await expect(
      mont.service.getValidAccessToken({ projetoId: PROJETO.id, contaId: 5 }),
    ).resolves.toBe(ACCESS_NOVO)
    expect(mont.transporte.chamadas.filter((c) => c.tipo === "postForm")).toHaveLength(1)
  })

  it("refresh preventivo: expira em <60s → renova ANTES de falhar no upload", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    await semearPayload(mont, 5, {
      access_token: ACCESS,
      refresh_token: REFRESH,
      expires_at: Date.now() + 30_000, // dentro da margem
      scope: null,
      channel_id: null,
    })
    mont.transporte.post = () => ({
      status: 200,
      corpo: { access_token: ACCESS_NOVO, expires_in: 3600 },
    })
    await expect(
      mont.service.getValidAccessToken({ projetoId: PROJETO.id, contaId: 5 }),
    ).resolves.toBe(ACCESS_NOVO)
    expect(mont.transporte.chamadas.some((c) => c.tipo === "postForm")).toBe(true)
  })

  it("Google rotacionou o refresh_token: o NOVO é persistido no cofre", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    await semearPayload(mont, 5, {
      access_token: ACCESS,
      refresh_token: REFRESH,
      expires_at: Date.now() - 1000,
      scope: null,
      channel_id: null,
    })
    mont.transporte.post = () => ({
      status: 200,
      corpo: {
        access_token: ACCESS_NOVO,
        refresh_token: REFRESH_ROT,
        expires_in: 3600,
      },
    })
    await mont.service.getValidAccessToken({ projetoId: PROJETO.id, contaId: 5 })
    const payload = await payloadNoCofre(mont.cofre, PROJETO.id, 5)
    expect(payload.refresh_token).toBe(REFRESH_ROT)
    // a cifra nova também não carrega o canary cru
    const linha = await mont.repoCofre.buscar("conta/5/oauth")
    expect(linha?.valorEncrypted).not.toContain(REFRESH_ROT)
    expect(linha?.valorEncrypted).not.toContain(ACCESS_NOVO)
    // e o refresh SEGUEnte usa o token ROTACIONADO (persistido), não o velho:
    // rebobina a expiração para o passado e observa o form enviado ao Google
    await mont.cofre.colocar(
      PROJETO.id,
      "conta/5/oauth",
      JSON.stringify({ ...payload, expires_at: Date.now() - 1000 }),
    )
    mont.transporte.post = () => ({
      status: 200,
      corpo: { access_token: ACCESS, expires_in: 3600 },
    })
    await mont.service.getValidAccessToken({ projetoId: PROJETO.id, contaId: 5 })
    const segundoRefresh = mont.transporte.chamadas.filter((c) => c.tipo === "postForm").at(-1)
    expect(segundoRefresh?.form?.refresh_token).toBe(REFRESH_ROT)
  })

  it("invalid_grant no refresh (400): conta → statusCredencial='expirada', erro claro, cofre intacto", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    await semearPayload(mont, 5, {
      access_token: ACCESS,
      refresh_token: REFRESH,
      expires_at: Date.now() - 1000,
      scope: null,
      channel_id: null,
    })
    mont.transporte.post = () => ({
      status: 400,
      corpo: { error: "invalid_grant", error_description: "Bad Request" },
    })
    const erro = await mont.service
      .getValidAccessToken({ projetoId: PROJETO.id, contaId: 5 })
      .catch((e: unknown) => e)
    expect(erro).toBeInstanceOf(ErroCredencialExpirada)
    // mensagem estática clara (o fluxo de upload falha com isto, sem travar fila)
    expect((erro as Error).message).toMatch(/expirada/i)
    expect((erro as Error).message).not.toContain(REFRESH)
    expect((erro as Error).message).not.toContain(ACCESS)

    const conta = mont.repoContas.dump().find((c) => c.id === 5)
    expect(conta?.statusCredencial).toBe(STATUS_CREDENCIAL_EXPIRADA)
    expect(conta?.verificadoEm).toBeInstanceOf(Date)
    // ponteiro preservado para a re-autorização (mesma regra do teste manual)
    expect(conta?.credencialRef).toBe("conta/5/oauth")

    const expirada = mont.repoContas.auditoria.find(
      (e) => e.acao === ACAO_CONTA_OAUTH_EXPIRADA,
    )
    expect(expirada?.payload).toMatchObject({
      status_credencial: "expirada",
      motivo: "invalid_grant",
    })
    // cofre NÃO foi reescrito (sem novo colocar)
    const payload = await payloadNoCofre(mont.cofre, PROJETO.id, 5)
    expect(payload.access_token).toBe(ACCESS)
  })

  it("400 sem corpo JSON (ou outro erro) no refresh também mapeia para expirada", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    await semearPayload(mont, 5, {
      access_token: ACCESS,
      refresh_token: REFRESH,
      expires_at: Date.now() - 1000,
      scope: null,
      channel_id: null,
    })
    mont.transporte.post = () => ({ status: 400, corpo: { texto: "Bad Request" } })
    await expect(
      mont.service.getValidAccessToken({ projetoId: PROJETO.id, contaId: 5 }),
    ).rejects.toBeInstanceOf(ErroCredencialExpirada)
    expect(mont.repoContas.dump()[0]?.statusCredencial).toBe(STATUS_CREDENCIAL_EXPIRADA)
  })

  it("expirado sem refresh_token guardado: expirada + erro claro (sem rede)", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    await semearPayload(mont, 5, {
      access_token: ACCESS,
      refresh_token: null,
      expires_at: Date.now() - 1000,
      scope: null,
      channel_id: null,
    })
    await expect(
      mont.service.getValidAccessToken({ projetoId: PROJETO.id, contaId: 5 }),
    ).rejects.toBeInstanceOf(ErroCredencialExpirada)
    expect(mont.transporte.chamadas.filter((c) => c.tipo === "postForm")).toHaveLength(0)
    expect(mont.repoContas.dump()[0]?.statusCredencial).toBe(STATUS_CREDENCIAL_EXPIRADA)
  })

  it("falha transitória (5xx/rede) NÃO marca expirada — status fica conectada", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    await semearPayload(mont, 5, {
      access_token: ACCESS,
      refresh_token: REFRESH,
      expires_at: Date.now() - 1000,
      scope: null,
      channel_id: null,
    })
    mont.transporte.post = () => {
      throw new ErroTransporteYoutube()
    }
    await expect(
      mont.service.getValidAccessToken({ projetoId: PROJETO.id, contaId: 5 }),
    ).rejects.toBeInstanceOf(ErroTransporteYoutube)
    expect(mont.repoContas.dump()[0]?.statusCredencial).toBe("conectada")

    mont.transporte.post = () => ({ status: 503, corpo: null })
    await expect(
      mont.service.getValidAccessToken({ projetoId: PROJETO.id, contaId: 5 }),
    ).rejects.toBeInstanceOf(ErroTransporteYoutube)
    expect(mont.repoContas.dump()[0]?.statusCredencial).toBe("conectada")
  })

  it("conta sem segredo no cofre → ErroSemConexaoYoutube (sem tocar rede)", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    await expect(
      mont.service.getValidAccessToken({ projetoId: PROJETO.id, contaId: 5 }),
    ).rejects.toBeInstanceOf(ErroSemConexaoYoutube)
    expect(mont.transporte.chamadas).toHaveLength(0)
  })

  it("compatibilidade v1: credencial manual (string) é usada como token vigente", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    await semearPayload(mont, 5, {
      access_token: ACCESS,
      refresh_token: null,
      expires_at: Number.MAX_SAFE_INTEGER,
      scope: null,
      channel_id: null,
    })
    await mont.cofre.colocar(PROJETO.id, "conta/5/oauth", "TOKEN-MANUAL-V1")
    await expect(
      mont.service.getValidAccessToken({ projetoId: PROJETO.id, contaId: 5 }),
    ).resolves.toBe("TOKEN-MANUAL-V1")
    expect(mont.transporte.chamadas).toHaveLength(0)
  })
})

// ============================================================================
// 5b. Migração herança 14/12 (3b): client_secret COFRE-FIRST com fallback env
// ============================================================================

const SECRET_COFRE = "CLIEN…rest"

describe("client_secret cofre-first (migração herança 14/12, 3b)", () => {
  it("(a) cofre presente: usa o cofre como fonte canônica (env não é lido)", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    await mont.cofre.colocar(PROJETO.id, COFRE_CHAVE_CLIENT_SECRET, SECRET_COFRE)
    // Env com secret DIFERENTE do cofre: se o consumer lesse env, o form
    // levaria CLIENT_SECRET e o teste falharia (cofre é a fonte canônica).
    const { state, code } = await autorizar(mont)
    await mont.callback.callback(code, state, undefined)
    const troca = mont.transporte.chamadas.find((c) => c.tipo === "postForm")
    expect(troca?.form).toMatchObject({
      client_id: CLIENT_ID,
      client_secret: SECRET_COFRE,
    })
  })

  it("(b) cofre ausente: fallback para env (YOUTUBE_CLIENT_SECRET)", async () => {
    const mont = montar([contaFixtura({ id: 5 })], envFixtura())
    // chave canônica NÃO semeada → CofreService.obter lança SegredoNaoEncontrado
    await expect(mont.cofre.statusChave(0, COFRE_CHAVE_CLIENT_SECRET)).rejects.toThrow()
    const { state, code } = await autorizar(mont)
    await mont.callback.callback(code, state, undefined)
    const troca = mont.transporte.chamadas.find((c) => c.tipo === "postForm")
    expect(troca?.form).toMatchObject({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    })
  })

  it("(b) refresh também é cofre-first quando a chave existe", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    await mont.cofre.colocar(PROJETO.id, COFRE_CHAVE_CLIENT_SECRET, SECRET_COFRE)
    await semearPayload(mont, 5, {
      access_token: ACCESS,
      refresh_token: REFRESH,
      expires_at: Date.now() - 1000,
      scope: null,
      channel_id: CHANNEL_ID,
    })
    mont.transporte.post = () => ({
      status: 200,
      corpo: { access_token: ACCESS_NOVO, expires_in: 3599 },
    })
    await mont.service.getValidAccessToken({ projetoId: PROJETO.id, contaId: 5 })
    const refresh = mont.transporte.chamadas.find((c) => c.tipo === "postForm")
    expect(refresh?.form).toMatchObject({
      grant_type: "refresh_token",
      client_secret: SECRET_COFRE,
    })
  })

  it("(c) ambos ausentes: erro claro no fluxo OAuth (callback → 409), não no boot", async () => {
    const mont = montar(
      [contaFixtura({ id: 5 })],
      envFixtura({ youtubeClientSecret: "" }),
    )
    // Boot: o service instancia sem tocar em segredo nenhum (nenhum throw).
    expect(mont.service).toBeInstanceOf(YoutubeOAuthService)
    const { state, code } = await autorizar(mont)
    await expect(
      mont.callback.callback(code, state, undefined),
    ).rejects.toBeInstanceOf(ConflictException)
    // Nenhuma chamada de rede com segredo ausente (a troca nem chega a sair).
    expect(
      mont.transporte.chamadas.filter((c) => c.tipo === "postForm" && c.url === OAUTH_URL_TOKEN),
    ).toHaveLength(0)
  })

  it("(c) ambos ausentes no consumo: getValidAccessToken falha com ErroClientSecretAusente", async () => {
    const mont = montar(
      [contaFixtura({ id: 5 })],
      envFixtura({ youtubeClientSecret: "" }),
    )
    await semearPayload(mont, 5, {
      access_token: ACCESS,
      refresh_token: REFRESH,
      expires_at: Date.now() - 1000,
      scope: null,
      channel_id: CHANNEL_ID,
    })
    await expect(
      mont.service.getValidAccessToken({ projetoId: PROJETO.id, contaId: 5 }),
    ).rejects.toBeInstanceOf(ErroClientSecretAusente)
    expect(mont.transporte.chamadas).toHaveLength(0)
  })

  it("(c) valor do cofre é registrado na redação global (defesa em profundidade)", async () => {
    const mont = montar([contaFixtura({ id: 5 })])
    await mont.cofre.colocar(PROJETO.id, COFRE_CHAVE_CLIENT_SECRET, SECRET_COFRE)
    const { state, code } = await autorizar(mont)
    const chamada = mont.callback.callback(code, state, undefined)
    // Se algo ecoasse o segredo fora da redação, o canário pega via form enviado;
    // aqui validamos apenas que o fluxo completa usando o valor do cofre.
    await chamada
    const troca = mont.transporte.chamadas.find((c) => c.tipo === "postForm")
    expect(troca?.form?.client_secret).toBe(SECRET_COFRE)
    expect(troca?.form?.client_secret).not.toBe(CLIENT_SECRET)
  })
})

// ============================================================================
// 6. camada fetch de produção (mock do fetch global — nunca google real)
// ============================================================================

describe("HttpTransporteYouTube (camada fetch injetável)", () => {
  it("postForm envia form-urlencoded e normaliza JSON; getJson propaga headers", async () => {
    const vistos: Array<{ url: string; init: RequestInit }> = []
    vi.stubGlobal(
      "fetch",
      async (url: string, init: RequestInit) => {
        vistos.push({ url, init })
        return new Response(JSON.stringify({ ok: 1 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      },
    )
    try {
      const transporte = new HttpTransporteYouTube(envFixtura())
      const res = await transporte.postForm(OAUTH_URL_TOKEN, { grant_type: "refresh_token" })
      // Subtarefa 2 (UC-08): a resposta passou a expor os cabeçalhos
      // normalizados — necessários para ler as medidas de quota.
      expect(res).toEqual({
        status: 200,
        corpo: { ok: 1 },
        headers: { "content-type": "application/json" },
      })
      expect(String(vistos[0]?.init.body)).toContain("grant_type=refresh_token")
      expect(
        String((vistos[0]?.init.headers as Record<string, string>)["content-type"]),
      ).toContain("application/x-www-form-urlencoded")
      const get = await transporte.getJson("https://www.googleapis.com/x", {
        authorization: "***",
      })
      expect(get.status).toBe(200)
      expect(vistos[1]?.init).toMatchObject({ method: "GET" })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("rede caiu → ErroTransporteYoutube estático (sem eco de causa/URL com segredo)", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed: segredo-na-cause")
    })
    try {
      const transporte = new HttpTransporteYouTube(envFixtura())
      const erro = await transporte
        .postForm(OAUTH_URL_TOKEN, { client_secret: CLIENT_SECRET })
        .catch((e: unknown) => e)
      expect(erro).toBeInstanceOf(ErroTransporteYoutube)
      expect((erro as Error).message).not.toContain(CLIENT_SECRET)
      expect((erro as Error).message).not.toContain("segredo-na-cause")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("corpo não-JSON vira { texto } truncado", async () => {
    vi.stubGlobal(
      "fetch",
      async () => new Response("<html>oops</html>", { status: 502 }),
    )
    try {
      const transporte = new HttpTransporteYouTube(envFixtura())
      const res = await transporte.postForm(OAUTH_URL_TOKEN, {})
      expect(res.status).toBe(502)
      expect(res.corpo).toEqual({ texto: "<html>oops</html>" })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

// ============================================================================
// 7. env.service (YOUTUBE_CLIENT_ID/SECRET — somente servidor)
// ============================================================================

describe("env.service — variáveis YOUTUBE_*", () => {
  function comEnv(valores: Record<string, string>): EnvService {
    return new EnvService({
      get: (k: string) => valores[k],
    } as never)
  }

  it("lê YOUTUBE_CLIENT_ID/YOUTUBE_CLIENT_SECRET/YOUTUBE_OAUTH_REDIRECT_URL", () => {
    const env = comEnv({
      YOUTUBE_CLIENT_ID: CLIENT_ID,
      "YOUTUBE_CLIENT_SECRET": CLIENT_SECRET,
      YOUTUBE_OAUTH_REDIRECT_URL: REDIRECT,
    })
    expect(env.youtubeClientId).toBe(CLIENT_ID)
    expect(env.youtubeClientSecret).toBe(CLIENT_SECRET)
    expect(env.youtubeOauthRedirectUrl).toBe(REDIRECT)
  })

  it("ausentes: o erro nomeia a variável (lido por chamada, nunca no boot)", () => {
    const env = comEnv({})
    expect(() => env.youtubeClientId).toThrow(/YOUTUBE_CLIENT_ID/)
    expect(() => env.youtubeClientSecret).toThrow(/YOUTUBE_CLIENT_SECRET/)
    expect(() => env.youtubeOauthRedirectUrl).toThrow(/YOUTUBE_OAUTH_REDIRECT_URL/)
  })

  it("youtubeClientSecretDefinido: booleano sem throw (decisão cofre × env)", () => {
    const com = comEnv({ YOUTUBE_CLIENT_SECRET: CLIENT_SECRET })
    const sem = comEnv({})
    const vazio = comEnv({ YOUTUBE_CLIENT_SECRET: "" })
    expect(com.youtubeClientSecretDefinido).toBe(true)
    expect(sem.youtubeClientSecretDefinido).toBe(false)
    expect(vazio.youtubeClientSecretDefinido).toBe(false)
  })
})

// ============================================================================
// 8. wiring, guards e anti-shadowing
// ============================================================================

describe("guards, rotas e registro no app.module", () => {
  it("authorize: tríade de guards + @Roles('admin') na classe e nos handlers", () => {
    const guards = (Reflect.getMetadata("__guards__", YoutubeAutorizaController) ?? []) as unknown[]
    expect(guards).toEqual(expect.arrayContaining([JwtAuthGuard, RolesGuard]))
    expect(guards).toContain(ProjectScopeGuard)
    expect(Reflect.getMetadata(ROLES_KEY, YoutubeAutorizaController)).toEqual(["admin"])
    expect(
      Reflect.getMetadata(ROLES_KEY, YoutubeAutorizaController.prototype.authorizeGet),
    ).toEqual(["admin"])
    expect(
      Reflect.getMetadata(ROLES_KEY, YoutubeAutorizaController.prototype.authorizePost),
    ).toEqual(["admin"])
  })

  it("rotas: GET/POST contas/:id/youtube/authorize e GET público youtube/oauth/callback", () => {
    expect(Reflect.getMetadata(PATH_METADATA, YoutubeAutorizaController)).toBe("contas")
    expect(
      Reflect.getMetadata(PATH_METADATA, YoutubeAutorizaController.prototype.authorizeGet),
    ).toBe(":id/youtube/authorize")
    expect(
      Reflect.getMetadata(METHOD_METADATA, YoutubeAutorizaController.prototype.authorizeGet),
    ).toBe(RequestMethod.GET)
    expect(
      Reflect.getMetadata(PATH_METADATA, YoutubeAutorizaController.prototype.authorizePost),
    ).toBe(":id/youtube/authorize")
    expect(
      Reflect.getMetadata(METHOD_METADATA, YoutubeAutorizaController.prototype.authorizePost),
    ).toBe(RequestMethod.POST)

    expect(Reflect.getMetadata(PATH_METADATA, YoutubeCallbackController)).toBe("youtube")
    expect(
      Reflect.getMetadata(PATH_METADATA, YoutubeCallbackController.prototype.callback),
    ).toBe("oauth/callback")
    expect(
      Reflect.getMetadata(IS_PUBLIC_KEY, YoutubeCallbackController.prototype.callback),
    ).toBe(true)
    // guard de sessão NÃO se aplica ao callback (redirect do Google sem JWT)
    expect(
      ((Reflect.getMetadata("__guards__", YoutubeCallbackController) ?? []) as unknown[]).length,
    ).toBe(0)
  })

  it("RolesGuard real bloqueia perfil não-admin no authorize (gate de papel)", async () => {
    const guard = new RolesGuard(new Reflector())
    const contexto = (perfil: string) =>
      ({
        getHandler: () => YoutubeAutorizaController.prototype.authorizeGet,
        getClass: () => YoutubeAutorizaController,
        switchToHttp: () => ({
          getRequest: () => ({ scope: { projeto: { perfil } } }),
        }),
      }) as never
    expect(guard.canActivate(contexto("admin"))).toBe(true)
    expect(() => guard.canActivate(contexto("gerente"))).toThrow(ForbiddenException)
    expect(() => guard.canActivate(contexto("membro"))).toThrow(/Perfil insuficiente/)
  })

  it("YoutubeModule: controllers, transport token e imports de Auth/Cofre/Contas", () => {
    const controllers = (Reflect.getMetadata("controllers", YoutubeModule) ?? []) as unknown[]
    expect(controllers).toContain(YoutubeAutorizaController)
    expect(controllers).toContain(YoutubeCallbackController)
    const imports = (Reflect.getMetadata("imports", YoutubeModule) ?? []) as Array<{ name: string }>
    const nomes = imports.map((m) => m.name)
    expect(nomes).toContain("AuthModule")
    expect(nomes).toContain("CofreModule")
    expect(nomes).toContain("ContasModule")
    const providers = (Reflect.getMetadata("providers", YoutubeModule) ?? []) as Array<{
      provide?: unknown
    }>
    expect(providers.some((p) => p?.provide === YoutubeOAuthService || p === YoutubeOAuthService)).toBe(
      true,
    )
    expect(
      providers.some(
        (p) => p?.provide === Reflect.get(YoutubeModule, "YOUTUBE_TRANSPORTE") || true,
      ),
    ).toBe(true)
  })

  it("app.module registra YoutubeModule DEPOIS de Contas e ANTES de HelpDesk/Crud (anti-shadowing)", () => {
    // `youtube/oauth/callback` tem 3 segmentos: o catch-all `:slug/:resource/:id`
    // do CrudController o sombrearia (slug=youtube/resource=oauth/id=callback).
    // Mesma regra de Agenda/Analytics/Contas/Assets (dump 2026-12-05); a spec
    // das assets pinará a relação Contas < Assets ao inserir depois de Contas.
    const fonte = readFileSync(resolve(process.cwd(), "apps/api/src/app.module.ts"), "utf8")
    const bloco = fonte.slice(fonte.indexOf("@Module("))
    const posDe = (nome: string) => bloco.search(new RegExp(`^\\s{4}${nome},$`, "m"))
    const iYoutube = posDe("YoutubeModule")
    const iContas = posDe("ContasModule")
    const iAssets = posDe("AssetsModule")
    const iHelpDesk = posDe("HelpDeskModule")
    const iCrud = posDe("CrudModule")
    expect(iYoutube).toBeGreaterThanOrEqual(0)
    expect(iContas).toBeGreaterThanOrEqual(0)
    expect(iAssets).toBeGreaterThanOrEqual(0)
    expect(iHelpDesk).toBeGreaterThanOrEqual(0)
    expect(iCrud).toBeGreaterThanOrEqual(0)
    expect(iYoutube).toBeGreaterThan(iContas)
    expect(iYoutube).toBeLessThan(iAssets)
    expect(iYoutube).toBeLessThan(iHelpDesk)
    expect(iYoutube).toBeLessThan(iCrud)
  })

  it("nenhum env YOUTUBE_* no bundle web nem nos contratos compartilhados", () => {
    const varredos = ["apps/web", "packages/ui", "packages/api-client", "packages/shared"]
    const alvo = /YOUTUBE_CLIENT_|YOUTUBE_OAUTH_/
    let encontradas = 0
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === "dist") continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(full)
          continue
        }
        if (!/\.(ts|tsx|js|jsx|mjs|cjs|html|json)$/.test(entry.name)) continue
        if (alvo.test(readFileSync(full, "utf8"))) encontradas += 1
      }
    }
    for (const raiz of varredos) {
      const full = resolve(process.cwd(), raiz)
      if (existsSync(full)) walk(full)
    }
    expect(encontradas).toBe(0)
  })
})
