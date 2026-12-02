/**
 * Spec funcional — endpoints HTTP de gestão de organizações/colaboradores
 * (macro gestao-de-tarefas-global-10, subtarefa 3).
 *
 * Espelha gestao-tarefas-global-tenancy.functional.spec.ts: app Nest real
 * (AppModule inteiro, mesmo pipeline do main via configureApp), supertest,
 * login real POST /api/auth/login + select-project por projeto, fixtures com
 * run-id (Date.now()) em core.usuarios e no banco do projeto, e afterAll que
 * limpa o banco ANTES de app.close() (o pool do PROJECT_DB_FACTORY morre com
 * a app — desmontar antes deixaria o cleanup órfão).
 *
 * Cobre o ACEITE da subtarefa:
 * - bootstrap master fim a fim (organização + primeiro admin + perfil admin
 *   no pivot projetos_usuarios verificado no core; o novo admin logado
 *   acessa rotas do projeto sem 403);
 * - isolamento entre organizações (admin A × admin B; master vê todas);
 * - contratos de erro 403/404/409/400 das 7 rotas `:slug/admin/...`;
 * - desvincular → 403 do usuário antes vinculado (tenancy real);
 * - não-sombreamento: GET :slug/colaboradores?usuarioId= (CRUD) e
 *   POST :slug/tarefas/:id/delegar (fluxo) seguem respondendo pelos módulos
 *   originais; as rotas próprias do sino respondem pelo sino
 *   (:slug/notificacoes/nao-lidas/contagem); outro slug não executa a tenancy.
 *
 * LIMITAÇÕES PRÉ-EXISTENTES DA BASE (não são regressão deste módulo —
 * provadas por dump do stack Express em 2026-12-02):
 * 1. `GET :slug/notificacoes` (2 segmentos) e `GET :slug/visoes/resumo`
 *    (3 segmentos) são casadas antes pelo CrudController (`:slug/:resource`
 *    /`:slug/:resource/:id`) porque os módulos do sino/visões importam
 *    CrudModule — o que posiciona o CrudController antes deles no grafo
 *    (HelpDeskModule é o primeiro importador estático de CrudModule no
 *    AppModule, e o RoutesScanner registra na ordem de inserção DFS). Este
 *    estado é idêntico antes e depois da fiação de :slug/admin/...: as
 *    asserções abaixo pinam o fingerprint do respondedor da base (CRUD →
 *    shape {items} / 404 "Resource não encontrado") para provar que a
 *    subtarefa não alterou a roteamento alheio. Corrigir a precedência do
 *    sino/visões exige mover/reordenar módulos de outras macros e afeta
 *    sino/visões exige mover/reordenar módulos de outras macros e afeta
 *    gestao-tarefas-global-tenancy.functional.spec.ts (que hoje valida o
 *    shape CRUD nesses caminhos) — fora do escopo desta subtarefa.
 * 2. fluxo/visões/anexos declaram `req` sem `@Req()` (lição 2026-12-02) →
 *    quando casados pelos módulos próprios, esses handlers respondem 500
 *    hoje. A asserção de delegação aceita {200,400,409,500} e rejeita 404
 *    ("Cannot …") — prova que a rota pertence ao módulo original agora e
 *    continuará provando quando o bug for corrigido.
 *
 * Execução SEPARADA do runner (os *.functional.spec.ts são excluídos por
 * design do scripts/run-vitest.mjs): ver docs/evidencias/
 * macro-gestao-de-tarefas-global-10-st3-checklist-entrega.md.
 */
// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { INestApplication } from "@nestjs/common"
import { Test } from "@nestjs/testing"
import request from "supertest"
import argon2 from "argon2"
import { and, eq, inArray } from "drizzle-orm"
import {
  projetos,
  projetosUsuarios,
  usuarios,
} from "../../../../../../database/schema"
import {
  anexos,
  areas,
  colaboradores as colaboradoresProjeto,
  historicoTarefas,
  mensagensTarefa,
  notificacoes,
  organizacoes as organizacoesProjeto,
  regrasRecorrencia,
  tags,
  tarefaTags,
  tarefas,
} from "../../../../../../projects/gestao-de-tarefas-global/schema"
import { AppModule } from "../../../app.module"
import { configureApp } from "../../../bootstrap"
import { CORE_DB, type CoreDb } from "../../../database/database.module"
import {
  PROJECT_DB_FACTORY,
  type ProjectDbFactory,
  type ProjetoDb,
} from "../../crud/project-db.factory"

const SLUG = "gestao-de-tarefas-global"
const SLUG_MASTER = "biblioteca-global"
const RUN = Date.now()
const SENHA = "GestaoAdm#2026"
const hasMysql = Boolean(process.env.MYSQL_HOST)

const U = {
  master: `go_adm_mstr_${RUN}`, // admin na sessão master (biblioteca-global)
  mops: `go_adm_mops_${RUN}`, // perfil NÃO-admin na sessão master
  adminA: `go_adm_a_${RUN}`, // admin da organização A (sessão gestao)
  adminB: `go_adm_b_${RUN}`, // admin da organização B
  gerente: `go_adm_ger_${RUN}`, // colaborador ativo com perfil gerente → 409
  dsv: `go_adm_dsv_${RUN}`, // colaborador ativo operador → caso desvincular
  boot: `go_adm_boot_${RUN}`, // primeiro admin criado pelo bootstrap (sem pivot inicial)
  off: `go_adm_off_${RUN}`, // usuário global INATIVO (400 ao vincular)
}

describe.skipIf(!hasMysql)(
  "Gestão de organizações — endpoints HTTP admin (funcional)",
  () => {
    let app: INestApplication
    let db: CoreDb
    let pdb: ProjetoDb
    let projetoGestaoId: number
    let projetoMasterId: number

    // Ids criados (preenchidos em beforeAll / durante os testes).
    const ids: Record<keyof typeof U, number> = {
      master: 0,
      mops: 0,
      adminA: 0,
      adminB: 0,
      gerente: 0,
      dsv: 0,
      boot: 0,
      off: 0,
    }
    const tk: {
      master?: string
      mops?: string
      adminA?: string
      adminB?: string
      gerente?: string
      dsv?: string
      boot?: string
    } = {}
    const org: { A: number; B: number; boot: number } = { A: 0, B: 0, boot: 0 }
    const colab: { A: number; B: number; gerente: number; dsv: number; boot: number } = {
      A: 0,
      B: 0,
      gerente: 0,
      dsv: 0,
      boot: 0,
    }
    const semeado: { areaA: number; tarefaA: number } = { areaA: 0, tarefaA: 0 }

    // ======================================================================
    // Infraestrutura de teste
    // ======================================================================

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile()
      app = moduleRef.createNestApplication()
      configureApp(app)
      await app.init()
      db = app.get<CoreDb>(CORE_DB)
      const factory = app.get<ProjectDbFactory>(PROJECT_DB_FACTORY)

      const projetoGestao = (
        await db.select({ id: projetos.id }).from(projetos).where(eq(projetos.slug, SLUG))
      ).at(0)
      if (!projetoGestao) throw new Error(`pré-requisito ausente: projeto ${SLUG} no core`)
      projetoGestaoId = Number(projetoGestao.id)

      const projetoMaster = (
        await db
          .select({ id: projetos.id })
          .from(projetos)
          .where(eq(projetos.slug, SLUG_MASTER))
      ).at(0)
      if (!projetoMaster) throw new Error(`pré-requisito ausente: projeto ${SLUG_MASTER} no core`)
      projetoMasterId = Number(projetoMaster.id)

      pdb = await factory.obter({ id: projetoGestaoId })

      await limparFixtures()

      // Usuários core. `boot` começa SEM pivot no projeto gestao — o
      // bootstrap master é quem deve criá-lo (prova E2E do vínculo).
      ids.master = await criarUsuario(U.master, {
        pivots: [{ projetoId: projetoMasterId, perfil: "admin" }],
      })
      ids.mops = await criarUsuario(U.mops, {
        pivots: [{ projetoId: projetoMasterId, perfil: "operador" }],
      })
      ids.adminA = await criarUsuario(U.adminA, {
        pivots: [{ projetoId: projetoGestaoId, perfil: "admin" }],
      })
      ids.adminB = await criarUsuario(U.adminB, {
        pivots: [{ projetoId: projetoGestaoId, perfil: "admin" }],
      })
      ids.gerente = await criarUsuario(U.gerente, {
        pivots: [{ projetoId: projetoGestaoId, perfil: "gerente" }],
      })
      ids.dsv = await criarUsuario(U.dsv, {
        pivots: [{ projetoId: projetoGestaoId, perfil: "operador" }],
      })
      ids.boot = await criarUsuario(U.boot, { pivots: [] })
      ids.off = await criarUsuario(U.off, { ativo: false, pivots: [] })

      // Organizações A e B com colaborador ativo vinculado (sessões reais).
      org.A = await criarOrg(`Org A ${RUN}`)
      org.B = await criarOrg(`Org B ${RUN}`)
      colab.A = await criarColab(org.A, `Colab A ${RUN}`, `colab-a.${RUN}@exemplo.com`, ids.adminA)
      colab.B = await criarColab(org.B, `Colab B ${RUN}`, `colab-b.${RUN}@exemplo.com`, ids.adminB)
      colab.gerente = await criarColab(
        org.A,
        `Colab Gerente ${RUN}`,
        `colab-ger.${RUN}@exemplo.com`,
        ids.gerente,
      )
      colab.dsv = await criarColab(
        org.A,
        `Colab DSV ${RUN}`,
        `colab-dsv.${RUN}@exemplo.com`,
        ids.dsv,
      )

      // Tarefa na org A para as sondas de não-sombreamento (fluxo/delegar).
      const [area] = await pdb
        .insert(areas)
        .values({ organizacaoId: org.A, nome: `Área Adm ${RUN}` })
        .$returningId()
      semeado.areaA = Number(area!.id)
      const [tag] = await pdb
        .insert(tags)
        .values({ organizacaoId: org.A, nome: `tag-adm-${RUN}` })
        .$returningId()
      const [tarefa] = await pdb
        .insert(tarefas)
        .values({
          organizacaoId: org.A,
          titulo: `Tarefa Adm ${RUN}`,
          areaId: semeado.areaA,
          responsavelId: colab.A,
          criadoPorId: colab.A,
        })
        .$returningId()
      semeado.tarefaA = Number(tarefa!.id)
      await pdb
        .insert(tarefaTags)
        .values({ tarefaId: semeado.tarefaA, tagId: Number(tag!.id) })

      // Tokens por projeto-sessão.
      tk.master = await login(U.master, projetoMasterId)
      tk.mops = await login(U.mops, projetoMasterId)
      tk.adminA = await login(U.adminA, projetoGestaoId)
      tk.adminB = await login(U.adminB, projetoGestaoId)
      tk.gerente = await login(U.gerente, projetoGestaoId)
      tk.dsv = await login(U.dsv, projetoGestaoId)
    }, 240_000)

    afterAll(async () => {
      if (!app) return
      // Ordem obrigatória: limpar dados ANTES de app.close() (lição 2026-11-27).
      try {
        await limparFixtures()
      } finally {
        await app.close()
      }
    }, 120_000)

    async function criarUsuario(
      username: string,
      opts: {
        ativo?: boolean;
        pivots: Array<{ projetoId: number; perfil: "admin" | "gerente" | "operador" | "visualizador" }>;
      },
    ): Promise<number> {
      const hash = await argon2.hash(SENHA, { type: argon2.argon2id })
      await db.insert(usuarios).values({
        username,
        email: `${username}@exemplo.com`,
        nome: `Usuário ${username}`,
        passwordHash: hash,
        ativo: opts.ativo ?? true,
      })
      const usuario = (
        await db.select({ id: usuarios.id }).from(usuarios).where(eq(usuarios.username, username))
      ).at(0)
      if (!usuario) throw new Error(`usuário ${username} não criado`)
      for (const p of opts.pivots) {
        await db
          .insert(projetosUsuarios)
          .values({ projetoId: p.projetoId, usuarioId: usuario.id, perfil: p.perfil })
      }
      return Number(usuario.id)
    }

    async function login(username: string, projetoId: number): Promise<string> {
      const servidor = app.getHttpServer()
      const login = await request(servidor)
        .post("/api/auth/login")
        .send({ identifier: username, password: SENHA, identifierType: "username", consentimentoAceito: true })
      expect(login.status, `login ${username}`).toBe(201)
      const select = await request(servidor)
        .post("/api/auth/select-project")
        .set("Authorization", `Bearer ${login.body.refreshToken}`)
        .send({ projetoId })
      expect(select.status, `select-project ${username}`).toBe(201)
      expect(select.body.accessToken).toBeTruthy()
      return select.body.accessToken as string
    }

    async function criarOrg(nome: string): Promise<number> {
      const [row] = await pdb.insert(organizacoesProjeto).values({ nome }).$returningId()
      return Number(row!.id)
    }

    async function criarColab(
      organizacaoId: number,
      nome: string,
      email: string,
      usuarioId: number,
    ): Promise<number> {
      const [row] = await pdb
        .insert(colaboradoresProjeto)
        .values({ organizacaoId, nome, email, ativo: true, usuarioId })
        .$returningId()
      return Number(row!.id)
    }

    /** Requisição autenticada. `path` já carrega o slug da URL (ex.: `${SLUG}/admin/...`). */
    function api(
      token: string | undefined,
      method: "get" | "post" | "put",
      path: string,
      body?: Record<string, unknown>,
    ) {
      expect(token, "token de sessão indisponível").toBeTruthy()
      const req = request(app.getHttpServer())[method](`/api/${path}`).set(
        "Authorization",
        `Bearer ${token}`,
      )
      return body !== undefined ? req.send(body) : req
    }

    async function limparFixtures(): Promise<void> {
      if (db) {
        const usernames = Object.values(U)
        const linhas = await db
          .select({ id: usuarios.id })
          .from(usuarios)
          .where(inArray(usuarios.username, usernames))
        const userIds = linhas.map((l) => Number(l.id))
        if (userIds.length > 0) {
          await db.delete(projetosUsuarios).where(inArray(projetosUsuarios.usuarioId, userIds))
          await db.delete(usuarios).where(inArray(usuarios.id, userIds))
        }
      }
      if (pdb) {
        const orgIds = [org.A, org.B, org.boot].filter((v) => v > 0)
        if (orgIds.length > 0) {
          const tarefaIds = (
            await pdb.select({ id: tarefas.id }).from(tarefas).where(inArray(tarefas.organizacaoId, orgIds))
          ).map((t) => Number(t.id))
          if (tarefaIds.length > 0) {
            await pdb.delete(tarefaTags).where(inArray(tarefaTags.tarefaId, tarefaIds))
            await pdb.delete(mensagensTarefa).where(inArray(mensagensTarefa.tarefaId, tarefaIds))
            await pdb.delete(historicoTarefas).where(inArray(historicoTarefas.tarefaId, tarefaIds))
            await pdb.delete(anexos).where(inArray(anexos.tarefaId, tarefaIds))
          }
          await pdb.delete(notificacoes).where(inArray(notificacoes.organizacaoId, orgIds))
          await pdb.delete(tarefas).where(inArray(tarefas.organizacaoId, orgIds))
          await pdb.delete(regrasRecorrencia).where(inArray(regrasRecorrencia.organizacaoId, orgIds))
          await pdb.delete(tags).where(inArray(tags.organizacaoId, orgIds))
          await pdb.delete(areas).where(inArray(areas.organizacaoId, orgIds))
          await pdb
            .delete(colaboradoresProjeto)
            .where(inArray(colaboradoresProjeto.organizacaoId, orgIds))
          await pdb.delete(organizacoesProjeto).where(inArray(organizacoesProjeto.id, orgIds))
        }
      }
    }

    // ======================================================================
    // 1. Bootstrap master — fim a fim
    // ======================================================================

    it("bootstrap master: cria org + primeiro admin + perfil admin no pivot; admin novo acessa o projeto sem 403", async () => {
      const resposta = await api(tk.master, "post", `${SLUG_MASTER}/admin/organizacoes`, {
        nome: `Org Bootstrap ${RUN}`,
        descricao: "criada pelo bootstrap E2E da subtarefa 3",
        admin: {
          usuarioId: ids.boot,
          nome: `Admin Boot ${RUN}`,
          email: `admin-boot.${RUN}@exemplo.com`,
        },
      })
      expect(resposta.status).toBe(201)
      org.boot = Number(resposta.body.organizacaoId)
      colab.boot = Number(resposta.body.colaborador.id)
      expect(org.boot).toBeGreaterThan(0)
      expect(resposta.body.colaborador.usuarioId).toBe(ids.boot)
      expect(resposta.body.colaborador.ativo).toBe(true)

      // Persistência no banco do projeto.
      const [orgRow] = await pdb
        .select()
        .from(organizacoesProjeto)
        .where(eq(organizacoesProjeto.id, org.boot))
      expect(orgRow!.nome).toBe(`Org Bootstrap ${RUN}`)
      const [colabRow] = await pdb
        .select()
        .from(colaboradoresProjeto)
        .where(eq(colaboradoresProjeto.id, colab.boot))
      expect(Number(colabRow!.organizacaoId)).toBe(org.boot)
      expect(Number(colabRow!.usuarioId)).toBe(ids.boot)
      expect(Boolean(colabRow!.ativo)).toBe(true)

      // Perfil admin no pivot do CORE — sem isso o novo admin nem loga no projeto.
      const pivot = (
        await db
          .select({ perfil: projetosUsuarios.perfil })
          .from(projetosUsuarios)
          .where(
            and(
              eq(projetosUsuarios.projetoId, projetoGestaoId),
              eq(projetosUsuarios.usuarioId, ids.boot),
            ),
          )
      ).at(0)
      expect(pivot?.perfil).toBe("admin")

      // O novo admin loga e acessa rotas do projeto SEM 403.
      tk.boot = await login(U.boot, projetoGestaoId)
      const tarefasResp = await api(tk.boot, "get", `${SLUG}/tarefas?pageSize=5`)
      expect(tarefasResp.status, "novo admin não pode tomar 403 do tenancy").toBe(200)
      expect(Array.isArray(tarefasResp.body.items)).toBe(true)
      // Isolamento imediato: ele não vê a tarefa da Org A.
      const idsTarefas = (tarefasResp.body.items as Array<{ id: number }>).map((t) => Number(t.id))
      expect(idsTarefas).not.toContain(semeado.tarefaA)

      const colabPorUsuario = await api(
        tk.boot,
        "get",
        `${SLUG}/colaboradores?usuarioId=${ids.boot}`,
      )
      expect(colabPorUsuario.status).toBe(200)
      const idsColab = (colabPorUsuario.body.items as Array<{ id: number }>).map((c) => Number(c.id))
      expect(idsColab).toContain(colab.boot)

      // E já opera as próprias rotas de gestão (papel admin da organização).
      const listaColab = await api(tk.boot, "get", `${SLUG}/admin/colaboradores`)
      expect(listaColab.status).toBe(200)
      expect(
        (listaColab.body as Array<{ id: number }>).map((c) => Number(c.id)),
      ).toEqual([colab.boot])
    })

    // ======================================================================
    // 2. Listagens e isolamento entre organizações
    // ======================================================================

    it("GET admin/organizacoes: master vê todas; admin A recebe apenas a própria (papelDaSessao)", async () => {
      const master = await api(tk.master, "get", `${SLUG_MASTER}/admin/organizacoes`)
      expect(master.status).toBe(200)
      expect(master.body.papelDaSessao).toBe("master")
      const idsMaster = (master.body.organizacoes as Array<{ id: number }>).map((o) => Number(o.id))
      expect(idsMaster).toContain(org.A)
      expect(idsMaster).toContain(org.B)
      expect(idsMaster).toContain(org.boot)

      const ladoA = await api(tk.adminA, "get", `${SLUG}/admin/organizacoes`)
      expect(ladoA.status).toBe(200)
      expect(ladoA.body.papelDaSessao).toBe("admin")
      const idsA = (ladoA.body.organizacoes as Array<{ id: number }>).map((o) => Number(o.id))
      expect(idsA).toContain(org.A)
      expect(idsA).not.toContain(org.B)
      expect(idsA).not.toContain(org.boot)
    })

    it("isolamento A×B: admin A não lista nem edita colaborador de B (404); B edita o próprio (200)", async () => {
      const listaA = await api(tk.adminA, "get", `${SLUG}/admin/colaboradores`)
      expect(listaA.status).toBe(200)
      const idsA = (listaA.body as Array<{ id: number }>).map((c) => Number(c.id))
      expect(idsA).toContain(colab.A)
      expect(idsA).toContain(colab.gerente)
      expect(idsA).not.toContain(colab.B)
      expect(idsA).not.toContain(colab.boot)

      const invasao = await api(tk.adminA, "put", `${SLUG}/admin/colaboradores/${colab.B}`, {
        nome: `invasão ${RUN}`,
      })
      expect(invasao.status).toBe(404)
      expect(String(invasao.body.message)).toMatch(/nesta organização/i)

      const editB = await api(tk.adminB, "put", `${SLUG}/admin/colaboradores/${colab.B}`, {
        nome: `Colab B editado ${RUN}`,
      })
      expect(editB.status).toBe(200)
      expect(editB.body.nome).toBe(`Colab B editado ${RUN}`)
      expect(Number(editB.body.organizacaoId)).toBe(org.B)

      // Desvincular colaborador de B por A → 404 (fora da organização).
      const desvinculaB = await api(
        tk.adminA,
        "put",
        `${SLUG}/admin/colaboradores/${colab.B}/usuario`,
        { usuarioId: null },
      )
      expect(desvinculaB.status).toBe(404)
    })

    // ======================================================================
    // 3. 403 — fronteiras de sessão
    // ======================================================================

    it("403: master em rota de colaborador; colaborador em POST admin/organizacoes; master sem perfil admin em POST", async () => {
      const masterEmColab = await api(tk.master, "get", `${SLUG}/admin/colaboradores`)
      expect(masterEmColab.status).toBe(403)
      // Mensagem da frontier MASTER (service/tenancy): master não opera
      // dados de negócio — o que importa no contrato é o 403 e a
      // identificação da causa na mensagem.
      expect(String(masterEmColab.body.message)).toMatch(/master/i)

      const colaboradorCriandoOrg = await api(tk.adminA, "post", `${SLUG}/admin/organizacoes`, {
        nome: `Org invasora ${RUN}`,
        admin: { usuarioId: ids.adminB, nome: "X", email: `x.${RUN}@exemplo.com` },
      })
      expect(colaboradorCriandoOrg.status).toBe(403)
      expect(String(colaboradorCriandoOrg.body.message)).toMatch(/master/i)

      // Sessão master com perfil operador → exigirMaster → 403.
      const masterNaoAdmin = await api(tk.mops, "post", `${SLUG_MASTER}/admin/organizacoes`, {
        nome: `Org sem permissão ${RUN}`,
        admin: { usuarioId: ids.boot, nome: "Y", email: `y.${RUN}@exemplo.com` },
      })
      expect(masterNaoAdmin.status).toBe(403)
      expect(String(masterNaoAdmin.body.message)).toMatch(/master/i)
      // ...e nada foi gravado.
      const lista = await api(tk.master, "get", `${SLUG_MASTER}/admin/organizacoes`)
      const nomes = (lista.body.organizacoes as Array<{ nome: string }>).map((o) => o.nome)
      expect(nomes).not.toContain(`Org sem permissão ${RUN}`)
    })

    // ======================================================================
    // 4. 404 — usuário global inexistente; fora da organização
    // ======================================================================

    it("404: usuarioId global inexistente no cadastro e no vínculo", async () => {
      const idFantasma = 999_999_999
      const post = await api(tk.adminA, "post", `${SLUG}/admin/colaboradores`, {
        nome: `Fantasma ${RUN}`,
        email: `fantasma.${RUN}@exemplo.com`,
        usuarioId: idFantasma,
      })
      expect(post.status).toBe(404)
      expect(String(post.body.message)).toMatch(/não existe/i)

      const put = await api(tk.adminA, "put", `${SLUG}/admin/colaboradores/${colab.gerente}/usuario`, {
        usuarioId: idFantasma,
      })
      expect(put.status).toBe(404)
      // Vínculo original preservado (validação antes da gravação).
      const lista = await api(tk.adminA, "get", `${SLUG}/admin/colaboradores`)
      const ger = (lista.body as Array<{ id: number; usuarioId: number | null }>).find(
        (c) => Number(c.id) === colab.gerente,
      )
      expect(ger?.usuarioId).toBe(ids.gerente)
    })

    // ======================================================================
    // 5. 409 — perfil != admin e duplicidade de vínculo ativo
    // ======================================================================

    it("409: perfil gerente bloqueado nas rotas de gestão (listagens e candidatos)", async () => {
      const colabs = await api(tk.gerente, "get", `${SLUG}/admin/colaboradores`)
      expect(colabs.status).toBe(409)
      expect(String(colabs.body.message)).toMatch(/perfil admin/i)

      const orgs = await api(tk.gerente, "get", `${SLUG}/admin/organizacoes`)
      expect(orgs.status).toBe(409)

      const candidatos = await api(tk.gerente, "get", `${SLUG}/admin/usuarios-candidatos?q=${RUN}`)
      expect(candidatos.status).toBe(409)
    })

    it("409: duplicidade de vínculo ativo por organização/usuário (POST e PUT)", async () => {
      // adminA já é usuário de colabA (ativo) na org A.
      const post = await api(tk.adminA, "post", `${SLUG}/admin/colaboradores`, {
        nome: `Duplicado ${RUN}`,
        email: `dup.${RUN}@exemplo.com`,
        usuarioId: ids.adminA,
      })
      expect(post.status).toBe(409)
      expect(String(post.body.message)).toMatch(/já está vinculado/i)

      const put = await api(tk.adminA, "put", `${SLUG}/admin/colaboradores/${colab.gerente}/usuario`, {
        usuarioId: ids.adminA,
      })
      expect(put.status).toBe(409)
      // Nada foi gravado: gerente mantém o próprio vínculo.
      const lista = await api(tk.adminA, "get", `${SLUG}/admin/colaboradores`)
      const ger = (lista.body as Array<{ id: number; usuarioId: number | null }>).find(
        (c) => Number(c.id) === colab.gerente,
      )
      expect(ger?.usuarioId).toBe(ids.gerente)
    })

    // ======================================================================
    // 6. 400 — payload divergente, q curto, body vazio, usuário inativo
    // ======================================================================

    it("400: organizacaoId divergente em camel e snake (nunca do body)", async () => {
      const camel = await api(tk.adminA, "post", `${SLUG}/admin/colaboradores`, {
        nome: `Desviado ${RUN}`,
        email: `desv.${RUN}@exemplo.com`,
        organizacaoId: org.B,
      })
      expect(camel.status).toBe(400)
      expect(String(camel.body.message)).toMatch(/organização é sempre a da sessão/i)

      const snake = await api(tk.adminA, "post", `${SLUG}/admin/colaboradores`, {
        nome: `Desviado snake ${RUN}`,
        email: `desvs.${RUN}@exemplo.com`,
        organizacao_id: org.B,
      })
      expect(snake.status).toBe(400)
      expect(String(snake.body.message)).toMatch(/organizacao_id/)

      // Na edição, mesma recusa.
      const put = await api(tk.adminA, "put", `${SLUG}/admin/colaboradores/${colab.A}`, {
        nome: `Rename ${RUN}`,
        organizacaoId: org.boot,
      })
      expect(put.status).toBe(400)
    })

    it("400: q curto na busca de candidatos; body vazio no update; usuário global inativo", async () => {
      const qCurto = await api(tk.adminA, "get", `${SLUG}/admin/usuarios-candidatos?q=a`)
      expect(qCurto.status).toBe(400)
      expect(String(qCurto.body.message)).toMatch(/ao menos 2 caracteres/i)

      const vazio = await api(tk.adminA, "put", `${SLUG}/admin/colaboradores/${colab.A}`, {})
      expect(vazio.status).toBe(400)
      expect(JSON.stringify(vazio.body)).toMatch(/ao menos um campo/i)

      const inativo = await api(tk.adminA, "post", `${SLUG}/admin/colaboradores`, {
        nome: `Inativo ${RUN}`,
        email: `inativo.${RUN}@exemplo.com`,
        usuarioId: ids.off,
      })
      expect(inativo.status).toBe(400)
      expect(String(inativo.body.message)).toMatch(/inativo/i)

      // Bootstrap com admin inativo também recusa antes de gravar.
      const bootInativo = await api(tk.master, "post", `${SLUG_MASTER}/admin/organizacoes`, {
        nome: `Org Inativo ${RUN}`,
        admin: { usuarioId: ids.off, nome: "Z", email: `z.${RUN}@exemplo.com` },
      })
      expect(bootInativo.status).toBe(400)
      expect(String(bootInativo.body.message)).toMatch(/inativo/i)

      // Candidatos válidos: resposta mínima (sem cpf/telefone) e só ativos.
      const busca = await api(tk.adminA, "get", `${SLUG}/admin/usuarios-candidatos?q=${RUN}`)
      expect(busca.status).toBe(200)
      expect(Array.isArray(busca.body)).toBe(true)
      const nomes = (busca.body as Array<{ username: string }>).map((u) => u.username)
      expect(nomes).toContain(U.adminB)
      expect(nomes, "usuário inativo nunca aparece como candidato").not.toContain(U.off)
      for (const item of busca.body as Array<Record<string, unknown>>) {
        expect(Object.keys(item).sort()).toEqual(["email", "id", "nome", "username"])
      }
    })

    // ======================================================================
    // 7. Não-sombreamento das rotas existentes do projeto
    // ======================================================================

    it("não-sombreamento: CRUD colaboradores?usuarioId= e sino (rotas próprias) respondem pelos módulos originais", async () => {
      const crud = await api(tk.adminA, "get", `${SLUG}/colaboradores?usuarioId=${ids.adminA}&pageSize=50`)
      expect(crud.status).toBe(200)
      const idsCrud = (crud.body.items as Array<{ id: number }>).map((c) => Number(c.id))
      expect(idsCrud).toContain(colab.A)

      // GET :slug/notificacoes (2 segmentos) tem respondedor CRUD na base —
      // shadowing pré-existente documentado no cabeçalho. O fingerprint
      // {items} pinado aqui é idêntico ao da base SEM os endpoints admin.
      const listaNotif = await api(tk.adminA, "get", `${SLUG}/notificacoes?pageSize=50`)
      expect(listaNotif.status, "GET :slug/notificacoes mudou de respondedor").toBe(200)
      expect(Array.isArray(listaNotif.body.items), "shape CRUD {items} esperava (base fingerprint)").toBe(true)

      // O sino responde pelas rotas PRÓPRIAS não colidentes (3+/4 segmentos):
      // contrato { contagem } — exclusivo do módulo de notificações.
      const sino = await api(tk.adminA, "get", `${SLUG}/notificacoes/nao-lidas/contagem`)
      expect(sino.status, "rota própria do sino sumiu do router").toBe(200)
      expect(typeof (sino.body as { contagem?: unknown }).contagem).toBe("number")
    })

    it("não-sombreamento: visões e fluxo mantêm os respondedores da base", async () => {
      // GET :slug/visoes/resumo: na base quem casava era o CrudController
      // (`:slug/:resource/:id` → resource 'visoes' → 404 "Resource não
      // encontrado") porque o módulo de visões importa CrudModule e entra
      // depois dele no grafo (shadowing pré-existente, ver cabeçalho). A
      // fiação de :slug/admin/... NÃO pode ter mudado isso — pino o
      // fingerprint exato do respondedor da base.
      const resumo = await api(tk.adminA, "get", `${SLUG}/visoes/resumo`)
      expect(resumo.status, `GET visoes/resumo status=${resumo.status}`).toBe(404)
      expect(String(resumo.body.message), "respondedor mudou de CRUD-base para outro módulo").toMatch(/resource n(?:ã|a)o encontrado/i)

      // POST :slug/tarefas/:id/delegar (4 segmentos): sem colisão com o CRUD;
      // atendida pelo módulo de fluxo. O 500 é o fingerprint pré-existente do
      // bug `req` sem @Req() na base (fora do escopo desta subtarefa); quando
      // corrigido, virá 200/4xx.
      const delegar = await api(
        tk.adminA,
        "post",
        `${SLUG}/tarefas/${semeado.tarefaA}/delegar`,
        { responsavelId: colab.gerente },
      )
      expect([200, 400, 409, 500], `POST tarefas/:id/delegar status=${delegar.status}`).toContain(
        delegar.status,
      )
    })

    it("outro slug não toca a tenancy: rotas de gestão respondem 404/403 sem consultar colaborador", async () => {
      // Token da sessão gestao usando outro slug na URL: fronteira do
      // controller (404) — o guard ficou transparente (nenhuma consulta de
      // tenancy; senão seria 403 "sem colaborador ativo").
      const colabDoc = await api(tk.adminA, "get", "documentacao/admin/colaboradores")
      expect(colabDoc.status).toBe(404)
      expect(String(colabDoc.body.message)).toMatch(/existe apenas no projeto gestao/i)

      const orgDoc = await api(tk.adminA, "get", "documentacao/admin/organizacoes")
      expect(orgDoc.status).toBe(403)
      expect(String(orgDoc.body.message)).toMatch(/não resolvido/i)
    })

    // ======================================================================
    // 8. Desvincular → 403 do usuário antes vinculado
    // ======================================================================

    it("desvincular (PUT :id/usuario null) → usuário antes vinculado passa a tomar 403 do tenancy", async () => {
      // Antes: dsv tem colaborador ativo (colab.dsv) na org A → acessa tarefas.
      const antes = await api(tk.dsv, "get", `${SLUG}/tarefas?pageSize=5`)
      expect(antes.status).toBe(200)

      const desvinc = await api(
        tk.adminA,
        "put",
        `${SLUG}/admin/colaboradores/${colab.dsv}/usuario`,
        { usuarioId: null },
      )
      expect(desvinc.status).toBe(200)
      expect(desvinc.body.usuarioId).toBeNull()
      expect(Number(desvinc.body.id)).toBe(colab.dsv) // registro preservado

      const depois = await api(tk.dsv, "get", `${SLUG}/tarefas?pageSize=5`)
      expect(depois.status).toBe(403)
      expect(String(depois.body.message)).toMatch(/colaborador ativo/i)

      // Re-vincular devolve o acesso (contrato de retorno do vínculo).
      const reivinc = await api(
        tk.adminA,
        "put",
        `${SLUG}/admin/colaboradores/${colab.dsv}/usuario`,
        { usuarioId: ids.dsv },
      )
      expect(reivinc.status).toBe(200)
      const deNovo = await api(tk.dsv, "get", `${SLUG}/tarefas?pageSize=5`)
      expect(deNovo.status).toBe(200)
    })
  },
)
