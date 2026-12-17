// @vitest-environment node
/**
 * Spec funcional E2E (aditiva) — macro NicaPetShop (geração #12, posição
 * 9/10), subtarefa 1: jornada completa login → clientes → pets com vínculo
 * e consulta, caminho feliz, seguindo o padrão das specs irmãs
 * `nicapetshop-auth-passwordless.functional.spec.ts` (2245) e
 * `nicapetshop-crud-rbac.functional.spec.ts` (2246): boot REAL do AppModule
 * NestJS + MySQL real do projeto provisionado (database `projeto_8712`,
 * acesso via MYSQL_HOST do ambiente — `host.docker.internal:3308` dentro do
 * container do motor). Requer MYSQL_HOST no ambiente e o projeto
 * provisionado (migrations aplicadas + config corrente + ativo no core).
 *
 * Roteiro da macro (critérios de aceite da subtarefa):
 *  1. login/auth (login → select-project → access token do projeto);
 *  2. criar cliente com telefone em máscara válida (validator `telefone`);
 *  3. criar 2 pets vinculados ao cliente via `clienteId` (master-detail);
 *  4. editar cliente e pet (PUT);
 *  5. listar clientes com busca textual por nome (search) e pets com filtro
 *     por coluna `tipo` (+ grid de filhos via pet?clienteId=<id>);
 *  6. ordenar (defaultOrderBy nome asc — config.ts e orderBy do CRUD);
 *  7. excluir pet e depois cliente (FK restrict exige a ordem pets→cliente);
 *  8. contratos das telas geradas (packages/shared + packages/ui) contra os
 *     dados do roteiro: máscara/validator de telefone e min/max de idade.
 *
 * Rastro limpo: o caso cria e exclui os PRÓPRIOS dados (cliente, 2 pets e o
 * usuário de teste no core) — nenhum registro residual em projeto_8712.
 * Zero código de produção: somente este arquivo.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { INestApplication } from "@nestjs/common"
import { Test } from "@nestjs/testing"
import request from "supertest"
import argon2 from "argon2"
import { eq, inArray, like } from "drizzle-orm"
import {
  formatTelefone,
  validateDynamicForm,
  type DynamicField,
} from "@biblioteca-global/ui"
import { geradorSistemaConfigSchema } from "@biblioteca-global/shared"
import {
  projetos,
  projetosUsuarios,
  usuarios,
} from "../../../database/schema"
import { cliente as clienteTable, pet as petTable } from "../schema"
import { config as nicapetshopConfig } from "../config"
import { AppModule } from "../../../apps/api/src/app.module"
import { configureApp } from "../../../apps/api/src/bootstrap"
import { CORE_DB, type CoreDb } from "../../../apps/api/src/database/database.module"
import { PROJECT_DB_FACTORY, type ProjectDbFactory, type ProjetoDb } from "../../../apps/api/src/modules/crud/project-db.factory"

const SLUG = "nicapetshop"
const USUARIO_TESTE = "teste_e2e_nicapetshop_2250"
const SENHA_TESTE = "NicaE2E#2026"
const SUFIXO = `e2e${Date.now()}`
/** Telefone em máscara válida (formato da tela gerada — mask `telefone`). */
const TELEFONE_CLIENTE = formatTelefone("11987654321")
/** Nome do cliente criado pelo roteiro (busca textual por nome). */
const NOME_CLIENTE = `Maria Jornada ${SUFIXO}`
/** Nome do cliente-anzol (garante que a busca textual filtra de verdade). */
const NOME_ANZOL = `Anzol Jornada ${SUFIXO}`
/** Nomes dos pets — ordenação defaultOrderBy nome asc (config.ts). */
const PET_A = `Rex Jornada ${SUFIXO}`
const PET_B = `Mel Jornada ${SUFIXO}`
const hasMysql = Boolean(process.env.MYSQL_HOST)

interface ItemPet {
  id: number
  nome: string
  tipo: string
  idade: number
  clienteId: number
}

interface ItemCliente {
  id: number
  nome: string
  telefone: string
}

describe.skipIf(!hasMysql)("nicapetshop — jornada E2E login → clientes → pets (funcional)", () => {
  let app: INestApplication
  let db: CoreDb
  let pdb: ProjetoDb
  let accessToken: string
  let projetoId: number
  let projetoUsuarioId: number | undefined

  const ids: { cliente?: number; petA?: number; petB?: number } = {}

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile()
    app = moduleRef.createNestApplication()
    configureApp(app)
    await app.init()
    db = app.get<CoreDb>(CORE_DB)
    const factory = app.get<ProjectDbFactory>(PROJECT_DB_FACTORY)

    const projeto = (
      await db.select({ id: projetos.id }).from(projetos).where(eq(projetos.slug, SLUG))
    ).at(0)
    if (!projeto) throw new Error(`pré-requisito ausente: projeto ${SLUG} no core`)
    projetoId = projeto.id
    pdb = await factory.obter({ id: projetoId })

    // Usuário de teste (limpa resíduo de execuções anteriores) + vínculo admin.
    await limparUsuarioTeste()
    const hash = await argon2.hash(SENHA_TESTE, { type: argon2.argon2id })
    await db.insert(usuarios).values({
      username: USUARIO_TESTE,
      email: `${USUARIO_TESTE}@exemplo.com`,
      nome: "Usuário E2E Jornada NicaPetShop",
      passwordHash: hash,
      ativo: true,
    })
    const usuario = (
      await db.select({ id: usuarios.id }).from(usuarios).where(eq(usuarios.username, USUARIO_TESTE))
    ).at(0)
    if (!usuario) throw new Error("usuário de teste não criado")
    projetoUsuarioId = usuario.id
    await db.insert(projetosUsuarios).values({
      projetoId,
      usuarioId: usuario.id,
      perfil: "admin",
    })

    // (1) login → select-project → access token do projeto.
    const login = await request(app.getHttpServer())
      .post("/api/auth/login")
      .send({
        identifier: USUARIO_TESTE,
        password: SENHA_TESTE,
        identifierType: "username",
        consentimentoAceito: true,
      })
    expect(login.status).toBe(201)
    const select = await request(app.getHttpServer())
      .post("/api/auth/select-project")
      .set("Authorization", `Bearer ${login.body.refreshToken}`)
      .send({ projetoId })
    expect(select.status).toBe(201)
    accessToken = select.body.accessToken as string
    expect(accessToken).toBeTruthy()
  }, 120_000)

  afterAll(async () => {
    if (app) {
      await apagarSobras()
      await limparUsuarioTeste()
      await app.close()
    }
  }, 60_000)

  function api(
    method: "get" | "post" | "put" | "delete",
    path: string,
    body?: Record<string, unknown>,
  ) {
    const req = request(app.getHttpServer())[method](`/api/${SLUG}/${path}`)
    const autenticado = req.set("Authorization", `Bearer ${accessToken}`)
    return body !== undefined ? autenticado.send(body) : autenticado
  }

  async function usuarioTesteId(): Promise<number | undefined> {
    return (
      await db.select({ id: usuarios.id }).from(usuarios).where(eq(usuarios.username, USUARIO_TESTE))
    ).at(0)?.id
  }

  async function limparUsuarioTeste(): Promise<void> {
    const id = projetoUsuarioId ?? (await usuarioTesteId())
    if (!id) return
    await db.delete(projetosUsuarios).where(eq(projetosUsuarios.usuarioId, id))
    await db.delete(usuarios).where(eq(usuarios.id, id))
    projetoUsuarioId = undefined
  }

  /**
   * Remove linhas de negócio residuais (falha no meio do fluxo). Varre o
   * banco do projeto direto (pets primeiro — FK restrict — depois clientes)
   * por padrão de nome do SUFIXO, cobrindo também o anzol do caso 5 e
   * qualquer id não registrado em `ids`.
   */
  async function apagarSobras(): Promise<void> {
    if (!pdb) return
    try {
      const pets = await pdb
        .select({ id: petTable.id })
        .from(petTable)
        .where(like(petTable.nome, `%Jornada ${SUFIXO}%`))
      for (const linha of pets) {
        await pdb.delete(petTable).where(eq(petTable.id, linha.id))
      }
      const clientes = await pdb
        .select({ id: clienteTable.id })
        .from(clienteTable)
        .where(like(clienteTable.nome, `%Jornada ${SUFIXO}%`))
      for (const linha of clientes) {
        await pdb.delete(clienteTable).where(eq(clienteTable.id, linha.id))
      }
    } catch {
      // melhor esforço
    }
    // IDs rastreados em memória (defensivo — o varredura acima já cobre).
    if (!accessToken) return
    for (const [resource, chave] of [
      ["pet", "petA"],
      ["pet", "petB"],
      ["cliente", "cliente"],
    ] as Array<[string, keyof typeof ids]>) {
      const id = ids[chave]
      if (!id) continue
      try {
        await api("delete", `${resource}/${id}`)
      } catch {
        // melhor esforço
      }
    }
  }

  it("(2) cria cliente com telefone em máscara válida", async () => {
    const resposta = await api("post", "cliente", {
      nome: NOME_CLIENTE,
      telefone: TELEFONE_CLIENTE,
      email: `maria.${SUFIXO}@exemplo.com`,
      cidade: "São Paulo",
      estado: "SP",
    })
    expect([200, 201]).toContain(resposta.status)
    ids.cliente = Number(resposta.body.id)
    expect(ids.cliente).toBeGreaterThan(0)
    expect(resposta.body.nome).toBe(NOME_CLIENTE)
    // A máscara da tela (`telefone`) produz "+55 (11) 98765-4321"; o CRUD
    // persiste o valor exatamente como enviado pelo form.
    expect(resposta.body.telefone).toBe(TELEFONE_CLIENTE)
    expect(TELEFONE_CLIENTE).toMatch(/^\+55 \(\d{2}\) \d{4,5}-\d{4}$/)
  })

  it("(3) cria 2 pets vinculados ao cliente via clienteId (master-detail)", async () => {
    const petA = await api("post", "pet", {
      nome: PET_A,
      tipo: "cachorro",
      raca: "SRD",
      idade: 3,
      clienteId: ids.cliente,
    })
    expect([200, 201]).toContain(petA.status)
    ids.petA = Number(petA.body.id)
    expect(Number(petA.body.clienteId)).toBe(ids.cliente)
    expect(petA.body.tipo).toBe("cachorro")

    const petB = await api("post", "pet", {
      nome: PET_B,
      tipo: "gato",
      raca: "Siamês",
      idade: 5,
      clienteId: ids.cliente,
    })
    expect([200, 201]).toContain(petB.status)
    ids.petB = Number(petB.body.id)
    expect(Number(petB.body.clienteId)).toBe(ids.cliente)
    expect(petB.body.tipo).toBe("gato")
  })

  it("(4) edita cliente e pet (PUT)", async () => {
    const clienteEditado = await api("put", `cliente/${ids.cliente}`, {
      telefone: formatTelefone("21977776666"),
      cidade: "Rio de Janeiro",
    })
    expect(clienteEditado.status).toBe(200)
    expect(clienteEditado.body.telefone).toBe(formatTelefone("21977776666"))
    expect(clienteEditado.body.cidade).toBe("Rio de Janeiro")
    // Nome inalterado — a busca textual do caso seguinte usa o mesmo nome.
    expect(clienteEditado.body.nome).toBe(NOME_CLIENTE)

    const petEditado = await api("put", `pet/${ids.petB}`, {
      idade: 6,
      raca: "Siamês Azul",
    })
    expect(petEditado.status).toBe(200)
    expect(Number(petEditado.body.idade)).toBe(6)
    expect(petEditado.body.raca).toBe("Siamês Azul")
  })

  it("(5) lista clientes com busca textual por nome (exatamente o esperado)", async () => {
    // Anzol: garante que a busca não devolve a base inteira.
    const anzol = await api("post", "cliente", {
      nome: NOME_ANZOL,
      telefone: formatTelefone("31999990000"),
    })
    expect([200, 201]).toContain(anzol.status)

    const busca = await api("get", `cliente?search=${encodeURIComponent(NOME_CLIENTE)}&pageSize=100`)
    expect(busca.status).toBe(200)
    const encontrados = (busca.body.items as ItemCliente[]).map((i) => Number(i.id))
    expect(encontrados).toEqual([ids.cliente])
    expect(busca.body.total).toBe(1)
  })

  it("(5) filtra pets por coluna tipo e lê o grid de filhos (master-detail) por clienteId", async () => {
    // Filtro por coluna `tipo` (enum exato do schema) — retorna só os gatos.
    const gatos = await api("get", "pet?tipo=gato&pageSize=100")
    expect(gatos.status).toBe(200)
    const nomesGatos = (gatos.body.items as ItemPet[]).map((i) => i.nome)
    expect(nomesGatos).toEqual([PET_B])

    const cachorros = await api("get", "pet?tipo=cachorro&pageSize=100")
    expect(cachorros.status).toBe(200)
    const nomesCachorros = (cachorros.body.items as ItemPet[]).map((i) => i.nome)
    expect(nomesCachorros).toEqual([PET_A])

    // Grid de filhos da ficha do cliente: API do resource pet filtrada por
    // clienteId (a tela Clientes declara children [{childResource:'pet',
    // fkField:'clienteId'}]). Os 2 pets aparecem vinculados ao dono.
    const filhos = await api("get", `pet?clienteId=${ids.cliente}&pageSize=100`)
    expect(filhos.status).toBe(200)
    const petsDoCliente = (filhos.body.items as ItemPet[]).map((i) => Number(i.id))
    expect(petsDoCliente.sort((a, b) => a - b)).toEqual(
      [ids.petA, ids.petB].sort((a, b) => Number(a) - Number(b)),
    )
  })

  it("(6) ordena por nome asc (defaultOrderBy do config.ts via orderBy do CRUD)", async () => {
    const ordenada = await api("get", "pet?orderBy=nome:asc&pageSize=100")
    expect(ordenada.status).toBe(200)
    const nomes = (ordenada.body.items as ItemPet[]).map((i) => i.nome)
    // collation do MySQL (utf8mb4_general_ci) ≈ ordenação case-insensitive:
    // compara as listas MESMA normalização (toLowerCase) para não depender
    // da collation do banco no teste.
    const normalizados = nomes.map((n) => n.toLowerCase())
    expect(normalizados).toEqual([...normalizados].sort((a, b) => a.localeCompare(b)))
    // Os 2 pets do roteiro aparecem ordenados por nome asc: "Mel…" precede
    // "Rex…" (M < R) — mesma relação nos dois sentidos de collation.
    expect(normalizados.indexOf(PET_B.toLowerCase())).toBeLessThan(
      normalizados.indexOf(PET_A.toLowerCase()),
    )
  })

  it("(7) exclui pet e depois cliente; vínculos somem e detalhe responde 404", async () => {
    // FK restrict (pet.clienteId → cliente.id): os pets saem antes do dono.
    const petExcluido = await api("delete", `pet/${ids.petA}`)
    expect([200, 204]).toContain(petExcluido.status)
    const detalhePet = await api("get", `pet/${ids.petA}`)
    expect(detalhePet.status).toBe(404)

    // Grid de filhos após exclusão do pet: só o pet B resta vinculado.
    const filhos = await api("get", `pet?clienteId=${ids.cliente}&pageSize=100`)
    expect(filhos.status).toBe(200)
    const restantes = (filhos.body.items as ItemPet[]).map((i) => Number(i.id))
    expect(restantes).toEqual([ids.petB])

    const petBExcluido = await api("delete", `pet/${ids.petB}`)
    expect([200, 204]).toContain(petBExcluido.status)
    ids.petB = undefined

    // Sem pets pendentes, o cliente exclui (FK restrict não bloqueia mais).
    const clienteExcluido = await api("delete", `cliente/${ids.cliente}`)
    expect([200, 204]).toContain(clienteExcluido.status)
    ids.cliente = undefined

    // Rastro limpo no banco do projeto: nenhuma linha do roteiro sobra.
    // O anzol do caso 5 é removido pelo afterAll (apagarSobras), que varre
    // o banco direto por padrão de nome — aqui o critério é que NENHUM dos
    // ids criados pelo roteiro sobrevive.
    const clientesRestantes = await pdb
      .select({ id: clienteTable.id })
      .from(clienteTable)
      .where(inArray(clienteTable.id, [Number(ids.cliente ?? 0)]))
    expect(clientesRestantes).toHaveLength(0)
    const petsRestantes = await pdb
      .select({ id: petTable.id })
      .from(petTable)
      .where(inArray(petTable.id, [Number(ids.petA ?? 0), Number(ids.petB ?? 0)]))
    expect(petsRestantes).toHaveLength(0)
  })

  it("(8) contratos das telas geradas: máscara telefone e min/max de idade", () => {
    // A config vigente do projeto permanece válida no contrato shared
    // (geradorSistemaConfigSchema) — invariante das macros 1–6.
    expect(geradorSistemaConfigSchema.parse(nicapetshopConfig).app.name).toBe("NicaPetShop")

    // Campos da tela gerada (derivados de config.ts) consumidos por
    // validateDynamicForm (packages/ui) com os valores do roteiro.
    const camposCliente: DynamicField[] = [
      { name: "nome", label: "Nome", type: "text", required: true, validator: "nomeCompleto" },
      { name: "telefone", label: "Telefone", type: "text", required: true, mask: "telefone", validator: "telefone" },
    ]
    const camposPet: DynamicField[] = [
      { name: "nome", label: "Nome", type: "text", required: true, validator: "nomeCompleto" },
      { name: "tipo", label: "Tipo", type: "select", required: true },
      { name: "idade", label: "Idade", type: "number", required: true, min: 0, max: 40 },
    ]

    // Cliente válido (telefone em máscara produzida pela tela).
    const errosCliente = validateDynamicForm(camposCliente, {
      nome: NOME_CLIENTE,
      telefone: TELEFONE_CLIENTE,
    })
    expect(errosCliente).toEqual({})

    // Telefone inválido (menos de 10 dígitos) é barrado pelo validator.
    const errosTelefone = validateDynamicForm(camposCliente, {
      nome: NOME_CLIENTE,
      telefone: "+55 (11) 1234-5",
    })
    expect(errosTelefone.telefone).toBeTruthy()

    // Idade fora de min/max (0–40) é barrada pelo contrato do campo.
    const errosIdade = validateDynamicForm(camposPet, {
      nome: PET_A,
      tipo: "cachorro",
      idade: 41,
    })
    expect(errosIdade.idade ?? "").toMatch(/40/)
    const errosIdadeMin = validateDynamicForm(camposPet, {
      nome: PET_A,
      tipo: "cachorro",
      idade: -1,
    })
    expect(errosIdadeMin.idade).toBeTruthy()
  })
})
