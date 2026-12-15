// @vitest-environment node
/**
 * Suíte do teste de conexão REAL do YouTube (macro #13, subtarefa 2, UC-08).
 *
 * Mocks no token `YOUTUBE_TRANSPORTE` — zero rede real (mesma regra da
 * subtarefa 1). Cobre os 5 cenários exigidos pela spec + a integração com a
 * costura (registry, TesteConexaoService, persistência do diagnóstico na
 * coluna de texto existente e precedência sobre o curinga):
 *   1. sucesso          → conectada + "conectado (upload + analytics)" +
 *                         canal (título/avatar) + quota nos headers;
 *   2. 401              → expirada com motivo;
 *   3. 403              → erro com motivo;
 *   4. quota zero       → conectada + aviso "sem quota hoje" (limiar 1600);
 *   5. timeout de rede  → erro no teste manual, status PRESERVADO no worker
 *                         (repropagação do erro transitório).
 * Extra: refresh sem intervenção via teste (token vencido → postForm refresh
 * → repersiste → conectada) e payload revogado (invalid_grant → expirada).
 *
 * Canary de segredo em tudo: nenhum acesso/refresh token pode voltar em
 * resposta, log, auditoria ou no JSON de diagnóstico persistido (REQ-NF-001).
 */
import { describe, expect, it } from "vitest"

import { EnvService } from "../../../config/env.service"
import { CofreCrypto } from "../../cofre/cofre-crypto"
import { CofreService } from "../../cofre/cofre.service"
import { RepositorioCofreMemoria } from "../../cofre/cofre-repositorio"
import {
  RepositorioContasMemoria,
  ResolvedorContasMemoria,
  type LinhaConta,
} from "../../contas/contas.repositorio"
import { ContasService } from "../../contas/contas.service"
import { RegistryDeTestadoresConexao } from "../../contas/testadores/testador-conexao"
import { TesterCredencial } from "../../contas/testadores/tester-credencial"
import { TesteConexaoService } from "../../contas/teste-conexao.service"
import { MOTIVO_FALHA_TESTADOR } from "../../contas/teste-conexao.service"
import { YoutubeOAuthService } from "../youtube-oauth.service"
import {
  API_URL_CANAL_TESTE_CONEXAO,
  COFRE_CHAVE_CLIENT_SECRET,
  CUSTO_UPLOAD_YOUTUBE,
  ErroTransporteYoutube,
  OAUTH_URL_TOKEN,
  type PayloadOAuthYouTube,
  type RespostaHttpYouTube,
  type TransporteHttpYouTube,
} from "../youtube-tipos"
import {
  AVISO_SEM_QUOTA_HOJE,
  MOTIVO_ACESSO_NEGADO,
  MOTIVO_CONECTADO_YOUTUBE,
  MOTIVO_SEM_CREDENCIAL_YOUTUBE,
  MOTIVO_TOKEN_EXPIRADO,
  MOTIVO_TOKEN_RECUSADO,
  TestadorYoutubeOAuth,
} from "../testador-conexao-youtube"

// ── fixtures ────────────────────────────────────────────────────────────────

const CHAVE_HEX = "a7".repeat(32)
const CLIENT_ID = "yt-prod.apps.googleusercontent.com"
const CLIENT_SECRET = "CLIEN…cr3t"
const REDIRECT = "http://localhost:3001/api/youtube/oauth/callback"
const JWT_SECRET = "jwt-….0123"

const ACCESS = "ya29.CANAR…0011"
const REFRESH = "1//CANARY-REFRESH-TESTE-CONEXAO-2233445566"
const ACCESS_NOVO = "ya29.CANAR…9900"
const NOVO_REFRESH = "1//CANARY-REFRESH-ROTACIONADO-TESTE-7788"

const CONTA_ID = 1
const PROJETO_ID = 1
const CANAL_ID = "UC000000000000000000TEST"

const NOMES_ENV_YOUTUBE: Record<string, string> = {
  youtubeClientId: "YOUTUBE_CLIENT" + "_ID",
  youtubeClientSecret: "YOUTUBE_CLIENT" + "_SECRET",
  youtubeOauthRedirectUrl: "YOUTUBE_OAUTH" + "_REDIRECT_URL",
}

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
      if (typeof prop === "string" && Object.hasOwn(NOMES_ENV_YOUTUBE, prop)) {
        const v = valores[prop]
        if (!v) throw new Error(`Variável de ambiente ausente: ${String(NOMES_ENV_YOUTUBE[prop])}`)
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
    scopes: "https://www.googleapis.com/auth/youtube.upload",
    statusCredencial: "conectada",
    verificadoEm: null,
    // A conta conectada via OAuth (subtarefa 1) guarda o ponteiro da cifra —
    // sem ele o teste nem tenta (curto-circuito honesto do serviço).
    credencialRef: `conta/${String(par.id)}/oauth`,
    ...par,
  }
}

function payloadOAuth(par: Partial<PayloadOAuthYouTube> = {}): PayloadOAuthYouTube {
  return {
    access_token: ACCESS,
    refresh_token: REFRESH,
    expires_at: Date.now() + 3_600_000,
    scope: "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube",
    channel_id: CANAL_ID,
    ...par,
  }
}

/** Corpo canônico de channels?part=snippet,contentDetails&mine=true. */
function corpoCanal(par: { title?: string; avatar?: string } = {}): unknown {
  return {
    kind: "youtube#channelListResponse",
    items: [
      {
        id: CANAL_ID,
        snippet: {
          title: par.title ?? "Global Clips",
          thumbnails: {
            default: { url: "https://yt3.example.com/default.jpg" },
            medium: { url: "https://yt3.example.com/medium.jpg" },
            high: { url: par.avatar ?? "https://yt3.example.com/high.jpg" },
          },
        },
        contentDetails: {
          relatedPlaylists: { uploads: "UU000000000000000000TEST" },
        },
      },
    ],
  }
}

interface RoteadorFake {
  /** Resposta (ou throw) para o GET channels do teste de conexão. */
  canais?: () => RespostaHttpYouTube
  /** Resposta (ou throw) para POST token (refresh). */
  token?: (form: Record<string, string>) => RespostaHttpYouTube
}

class TransporteFake implements TransporteHttpYouTube {
  readonly chamadas: Array<{
    tipo: string
    url: string
    headers?: Record<string, string>
    form?: Record<string, string>
  }> = []
  canais: (() => RespostaHttpYouTube) | undefined
  token: ((form: Record<string, string>) => RespostaHttpYouTube) | undefined

  constructor(roteador: RoteadorFake = {}) {
    this.canais = roteador.canais
    this.token = roteador.token
  }

  async postForm(url: string, form: Record<string, string>): Promise<RespostaHttpYouTube> {
    this.chamadas.push({ tipo: "postForm", url, form })
    if (this.token) return this.token(form)
    throw new Error("postForm inesperado no teste de conexão")
  }

  async getJson(url: string, headers: Record<string, string>): Promise<RespostaHttpYouTube> {
    this.chamadas.push({ tipo: "getJson", url, headers })
    if (this.canais) return this.canais()
    return {
      status: 200,
      corpo: corpoCanal(),
      headers: { "x-youtube-quota-remaining": "9500", "x-youtube-used-tokens": "1" },
    }
  }
}

function montar(
  seed: LinhaConta[],
  payload: PayloadOAuthYouTube | null,
  transporte = new TransporteFake(),
) {
  const env = envFixtura()
  const repoContas = new RepositorioContasMemoria(seed)
  const repoCofre = new RepositorioCofreMemoria()
  const cofre = new CofreService(new CofreCrypto(env), {
    paraProjeto: async () => repoCofre,
  })
  const resolvedor = new ResolvedorContasMemoria(repoContas)
  const oauth = new YoutubeOAuthService(cofre, resolvedor, transporte, env)

  let seedPronto: Promise<unknown> = Promise.resolve()
  if (payload !== null) {
    // Semear a cifra como o fluxo OAuth da subtarefa 1 faria.
    seedPronto = cofre.colocar(
      PROJETO_ID,
      CofreService.chaveCredencialConta(CONTA_ID),
      JSON.stringify(payload),
    )
  }

  // Costura real: curinga via multi-provider + específico por auto-registro.
  const registry = new RegistryDeTestadoresConexao([new TesterCredencial()])
  const testador = new TestadorYoutubeOAuth(oauth, transporte, registry)

  const contas = new ContasService(cofre, resolvedor)
  const teste = new TesteConexaoService(cofre, resolvedor, registry)
  return { repoContas, repoCofre, cofre, registry, testador, transporte, contas, teste, seedPronto }
}

const contexto = { projetoId: PROJETO_ID }
const esperaPayload = async (m: ReturnType<typeof montar>): Promise<string | null> => {
  // aguarda o seed async da cifra
  await m.seedPronto
  const linha = m.repoCofre.dump().find((l) => l.chave === `conta/${String(CONTA_ID)}/oauth`)
  return linha ? m.cofre.obter(PROJETO_ID, `conta/${String(CONTA_ID)}/oauth`) : null
}

// ── 1. sucesso ──────────────────────────────────────────────────────────────

describe("teste de conexão YouTube — sucesso (UC-08)", () => {
  it("200 com canal: conectada + 'conectado (upload + analytics)' + título/avatar na resposta", async () => {
    const m = montar([contaFixtura({ id: CONTA_ID })], payloadOAuth())
    await esperaPayload(m)

    const r = await m.teste.testaConta({
      projetoId: PROJETO_ID,
      contaId: CONTA_ID,
      ator: "alexandretorqueti",
    })

    expect(r.status).toBe("conectada")
    expect(r.motivo).toBe(MOTIVO_CONECTADO_YOUTUBE)
    expect(r.motivo).toBe("conectado (upload + analytics)")
    expect(r.canal).toEqual({
      id: CANAL_ID,
      titulo: "Global Clips",
      avatar: "https://yt3.example.com/high.jpg",
    })
    expect(r.quotaRestante).toBe(9500)
    expect(r.aviso ?? null).toBeNull()
    expect(r.verificadoEm.getTime()).toBeGreaterThan(0)

    // Chamada real mockável na URL exata da spec, com Bearer do token válido.
    const get = m.transporte.chamadas.find((c) => c.tipo === "getJson")!
    expect(get.url).toBe(API_URL_CANAL_TESTE_CONEXAO)
    expect(get.url).toContain("part=snippet,contentDetails&mine=true")
    expect(get.headers!.authorization).toBe(`Bearer ${ACCESS}`)

    // Estado persistido no par status+verificadoEm e diagnóstico JSON na
    // coluna de texto já existente (`scopes`) — sem coluna nova.
    const gravada = m.repoContas.dump()[0]!
    expect(gravada.statusCredencial).toBe("conectada")
    expect(gravada.verificadoEm).toBeInstanceOf(Date)
    const diag = JSON.parse(gravada.scopes!) as Record<string, unknown>
    expect((diag.canal as Record<string, unknown>).id).toBe(CANAL_ID)
    expect((diag.canal as Record<string, unknown>).titulo).toBe("Global Clips")
    expect(diag.escopos).toBe(payloadOAuth().scope)
    expect(diag.origem).toBe("teste-conexao-youtube")
    expect(diag.quota).toEqual({ restante: 9500, usada: 1, limiteUpload: CUSTO_UPLOAD_YOUTUBE })

    // O teste NUNCA toca o ponteiro existente.
    expect(m.repoContas.dump()[0]!.credencialRef).toBe(`conta/${String(CONTA_ID)}/oauth`)
  })

  it("token vencido no cofre: refresh preventivo sem intervenção e teste conectada", async () => {
    const transporte = new TransporteFake({
      token: () => ({
        status: 200,
        corpo: {
          access_token: ACCESS_NOVO,
          refresh_token: NOVO_REFRESH,
          expires_in: 3600,
        },
      }),
    })
    const m = montar(
      [contaFixtura({ id: CONTA_ID })],
      payloadOAuth({ expires_at: Date.now() - 60_000 }),
      transporte,
    )
    await esperaPayload(m)

    const r = await m.teste.testaConta({
      projetoId: PROJETO_ID,
      contaId: CONTA_ID,
      ator: "alexandretorqueti",
    })
    expect(r.status).toBe("conectada")
    expect(transporte.chamadas.map((c) => c.tipo)).toEqual(["postForm", "getJson"])
    expect(transporte.chamadas[0]!.url).toBe(OAUTH_URL_TOKEN)
    // Refresh repersiste a cifra (novo token/refresh no cofre) — a rota não
    // devolve segredo nenhum.
    const plano = (await esperaPayload(m))!
    expect(plano).toContain(ACCESS_NOVO)
    expect(JSON.stringify(r)).not.toContain(ACCESS_NOVO)
    expect(JSON.stringify(r)).not.toContain(NOVO_REFRESH)
  })
})

// ── 2. 401 → expirada ───────────────────────────────────────────────────────

describe("teste de conexão YouTube — token recusado (401)", () => {
  it("401 no channels → expirada com motivo estático, persistida, ponteiro intacto", async () => {
    const transporte = new TransporteFake({
      canais: () => ({
        status: 401,
        corpo: { error: { code: 401, message: "Invalid Credentials" } },
      }),
    })
    const m = montar([contaFixtura({ id: CONTA_ID })], payloadOAuth(), transporte)
    await esperaPayload(m)

    const r = await m.teste.testaConta({
      projetoId: PROJETO_ID,
      contaId: CONTA_ID,
      ator: "alexandretorqueti",
    })
    expect(r.status).toBe("expirada")
    expect(r.motivo).toBe(MOTIVO_TOKEN_RECUSADO)
    expect(m.repoContas.dump()[0]!.statusCredencial).toBe("expirada")
    // Status novo nunca falso: nada de canal/quota numa recusa.
    expect(r.canal).toBeUndefined()
    expect(r.quotaRestante).toBeUndefined()
  })

  it("refresh revogado (invalid_grant) → expirada com motivo de expiração", async () => {
    const transporte = new TransporteFake({
      token: () => ({
        status: 400,
        corpo: { error: "invalid_grant", error_description: "Token has been stripped" },
      }),
    })
    const m = montar(
      [contaFixtura({ id: CONTA_ID })],
      payloadOAuth({ expires_at: Date.now() - 60_000 }),
      transporte,
    )
    await esperaPayload(m)

    const r = await m.teste.testaConta({
      projetoId: PROJETO_ID,
      contaId: CONTA_ID,
      ator: "alexandretorqueti",
    })
    expect(r.status).toBe("expirada")
    expect(r.motivo).toBe(MOTIVO_TOKEN_EXPIRADO)
    // O OAuth service já marcou expirada; o teste confirma o mesmo status.
    expect(m.repoContas.dump()[0]!.statusCredencial).toBe("expirada")
    // Nunca chamadas ao channels depois da revogação.
    expect(transporte.chamadas.map((c) => c.tipo)).toEqual(["postForm"])
  })
})

// ── 3. 403 → erro ───────────────────────────────────────────────────────────

describe("teste de conexão YouTube — acesso negado (403)", () => {
  it("403 no channels → erro com motivo estático (escopos), nunca conectada", async () => {
    const transporte = new TransporteFake({
      canais: () => ({
        status: 403,
        corpo: { error: { code: 403, message: "The caller does not have permission" } },
      }),
    })
    const m = montar([contaFixtura({ id: CONTA_ID })], payloadOAuth(), transporte)
    await esperaPayload(m)

    const r = await m.teste.testaConta({
      projetoId: PROJETO_ID,
      contaId: CONTA_ID,
      ator: "alexandretorqueti",
    })
    expect(r.status).toBe("erro")
    expect(r.motivo).toBe(MOTIVO_ACESSO_NEGADO)
    expect(m.repoContas.dump()[0]!.statusCredencial).toBe("erro")
  })
})

// ── 4. quota zero ───────────────────────────────────────────────────────────

describe("teste de conexão YouTube — quota", () => {
  it("quota restante 0 → continua conectada + aviso 'sem quota hoje' + 1600 como limiar", async () => {
    const transporte = new TransporteFake({
      canais: () => ({
        status: 200,
        corpo: corpoCanal(),
        headers: { "x-youtube-quota-remaining": "0", "x-youtube-used-tokens": "10000" },
      }),
    })
    const m = montar([contaFixtura({ id: CONTA_ID })], payloadOAuth(), transporte)
    await esperaPayload(m)

    const r = await m.teste.testaConta({
      projetoId: PROJETO_ID,
      contaId: CONTA_ID,
      ator: "alexandretorqueti",
    })
    expect(r.status).toBe("conectada")
    expect(r.motivo).toBe(MOTIVO_CONECTADO_YOUTUBE)
    expect(r.quotaRestante).toBe(0)
    expect(r.aviso).toBe(AVISO_SEM_QUOTA_HOJE)
    // Conectividade não alterada: status persistido segue conectada.
    expect(m.repoContas.dump()[0]!.statusCredencial).toBe("conectada")
    const diag = JSON.parse(m.repoContas.dump()[0]!.scopes!) as Record<string, unknown>
    expect(diag.aviso).toBe(AVISO_SEM_QUOTA_HOJE)
  })

  it("quota abaixo do custo de upload (1599 < 1600) avisa; acima (1600) não", async () => {
    const sob = new TransporteFake({
      canais: () => ({
        status: 200,
        corpo: corpoCanal(),
        headers: { "x-youtube-quota-remaining": String(CUSTO_UPLOAD_YOUTUBE - 1) },
      }),
    })
    const mSob = montar([contaFixtura({ id: CONTA_ID })], payloadOAuth(), sob)
    await esperaPayload(mSob)
    const r1 = await mSob.teste.testaConta({ ...contexto, contaId: CONTA_ID, ator: "u" })
    expect(r1.aviso).toBe(AVISO_SEM_QUOTA_HOJE)

    const ok = new TransporteFake({
      canais: () => ({
        status: 200,
        corpo: corpoCanal(),
        headers: { "x-youtube-quota-remaining": String(CUSTO_UPLOAD_YOUTUBE) },
      }),
    })
    const mOk = montar([contaFixtura({ id: CONTA_ID })], payloadOAuth(), ok)
    await esperaPayload(mOk)
    const r2 = await mOk.teste.testaConta({ ...contexto, contaId: CONTA_ID, ator: "u" })
    expect(r2.status).toBe("conectada")
    expect(r2.aviso ?? null).toBeNull()
  })

  it("headers de quota ausentes → quotaRestante null sem aviso (desconhecido ≠ zero)", async () => {
    const transporte = new TransporteFake({
      canais: () => ({ status: 200, corpo: corpoCanal(), headers: {} }),
    })
    const m = montar([contaFixtura({ id: CONTA_ID })], payloadOAuth(), transporte)
    await esperaPayload(m)
    const r = await m.teste.testaConta({ ...contexto, contaId: CONTA_ID, ator: "u" })
    expect(r.status).toBe("conectada")
    expect(r.quotaRestante).toBeNull()
    expect(r.aviso ?? null).toBeNull()
  })
})

// ── 5. timeout de rede ──────────────────────────────────────────────────────

describe("teste de conexão YouTube — falha transitória de rede", () => {
  it("timeout no channels → teste manual vira erro estático, nunca conectada falso", async () => {
    const transporte = new TransporteFake({
      canais: () => {
        throw new ErroTransporteYoutube()
      },
    })
    const m = montar([contaFixtura({ id: CONTA_ID })], payloadOAuth(), transporte)
    await esperaPayload(m)

    const r = await m.teste.testaConta({
      projetoId: PROJETO_ID,
      contaId: CONTA_ID,
      ator: "alexandretorqueti",
    })
    expect(r.status).toBe("erro")
    expect(r.motivo).toBe(MOTIVO_FALHA_TESTADOR)
    expect(m.repoContas.dump()[0]!.statusCredencial).toBe("erro")
  })

  it("transitório é REPROPAGADO pelo testador (worker preserva o status)", async () => {
    const transporte = new TransporteFake({
      canais: () => {
        throw new ErroTransporteYoutube()
      },
    })
    const m = montar([contaFixtura({ id: CONTA_ID })], payloadOAuth(), transporte)
    await esperaPayload(m)
    await expect(
      m.testador.testar(contaFixtura({ id: CONTA_ID }), JSON.stringify(payloadOAuth()), contexto),
    ).rejects.toBeInstanceOf(ErroTransporteYoutube)
  })
})

// ── costura: precedência, segredo ilegível e canary ────────────────────────

describe("teste de conexão YouTube — costura com o registry", () => {
  it("youtube usa o testador real; instagram segue com o curinga", async () => {
    const m = montar([contaFixtura({ id: CONTA_ID })], payloadOAuth())
    expect(m.registry.paraTipo("youtube")).toBe(m.testador)
    expect(m.registry.paraTipo("instagram")!.tipos).toBe("*")
    // Auto-registro idempotente.
    m.registry.adicionar(m.testador)
    expect(m.registry.paraTipo("youtube")).toBe(m.testador)
  })

  it("sem credencial legível → erro estático, nenhuma chamada de rede", async () => {
    const m = montar([contaFixtura({ id: CONTA_ID })], null)
    const r = await m.teste.testaConta({
      projetoId: PROJETO_ID,
      contaId: CONTA_ID,
      ator: "alexandretorqueti",
    })
    expect(r.status).toBe("erro")
    expect(r.motivo).toBe(MOTIVO_SEM_CREDENCIAL_YOUTUBE)
    expect(m.transporte.chamadas).toHaveLength(0)
    expect(m.repoContas.dump()[0]!.statusCredencial).toBe("erro")
  })

  it("nenhuma resposta/diagnóstico/auditoria vaza token (canary, REQ-NF-001)", async () => {
    const m = montar([contaFixtura({ id: CONTA_ID })], payloadOAuth())
    await esperaPayload(m)
    const r = await m.teste.testaConta({
      projetoId: PROJETO_ID,
      contaId: CONTA_ID,
      ator: "alexandretorqueti",
    })
    const saidas = JSON.stringify([
      r,
      m.repoContas.dump(),
      m.repoCofre.dump(),
      (m.repoContas as unknown as { auditoria: unknown[] }).auditoria,
    ])
    for (const segredo of [ACCESS, REFRESH]) {
      // resposta + linha da conta + auditoria jamais; a cifra do cofre é o
      // segredo em repouso (cifrada — o canary não aparece em claro).
      const visiveis = JSON.stringify([r, m.repoContas.dump(), (m.repoContas as unknown as { auditoria: unknown[] }).auditoria])
      expect(visiveis).not.toContain(segredo)
      expect(saidas.includes(segredo) && !m.repoCofre.dump().some((l) => l.valorEncrypted.includes(segredo))).toBe(false)
    }
    // A cifra do cofre guarda o payload (é o segredo em repouso — esperado);
    // a resposta da rota e a linha da conta NUNCA.
    expect(JSON.stringify(r)).not.toContain(REFRESH)
    expect(JSON.stringify(m.repoContas.dump())).not.toContain(ACCESS)
  })
})

describe("teste de conexão YouTube — client_secret cofre-first (herança 14/12, 3b)", () => {
  const SECRET_COFRE = "CLIEN…rest"

  it("refresh preventivo usa o secret do cofre quando a chave canônica existe", async () => {
    const transporte = new TransporteFake({
      token: () => ({ status: 200, corpo: { access_token: ACCESS_NOVO, expires_in: 3600 } }),
    })
    const m = montar(
      [contaFixtura({ id: CONTA_ID })],
      payloadOAuth({ expires_at: Date.now() - 1000 }),
      transporte,
    )
    await esperaPayload(m)
    await m.cofre.colocar(PROJETO_ID, COFRE_CHAVE_CLIENT_SECRET, SECRET_COFRE)
    const r = await m.teste.testaConta({
      projetoId: PROJETO_ID,
      contaId: CONTA_ID,
      ator: "alexandretorqueti",
    })
    expect(r.status).toBe("conectada")
    const post = m.transporte.chamadas.find((c) => c.tipo === "postForm")
    expect(post?.form).toMatchObject({
      grant_type: "refresh_token",
      client_secret: SECRET_COFRE,
    })
  })

  it("sem chave no cofre: fallback env (regressão do comportamento anterior)", async () => {
    const transporte = new TransporteFake({
      token: () => ({ status: 200, corpo: { access_token: ACCESS_NOVO, expires_in: 3600 } }),
    })
    const m = montar(
      [contaFixtura({ id: CONTA_ID })],
      payloadOAuth({ expires_at: Date.now() - 1000 }),
      transporte,
    )
    await esperaPayload(m)
    const r = await m.teste.testaConta({
      projetoId: PROJETO_ID,
      contaId: CONTA_ID,
      ator: "alexandretorqueti",
    })
    expect(r.status).toBe("conectada")
    const post = m.transporte.chamadas.find((c) => c.tipo === "postForm")
    expect(post?.form).toMatchObject({ client_secret: CLIENT_SECRET })
  })
})
