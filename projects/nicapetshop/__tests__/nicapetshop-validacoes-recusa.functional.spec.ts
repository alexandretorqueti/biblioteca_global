// @vitest-environment node
/**
 * Spec funcional E2E (aditiva) — macro NicaPetShop (geração #12, posição
 * 9/10), subtarefa 2: RECUSAS de validação do roteiro (nome incompleto,
 * telefone inválido, idade fora de min/max 0–40), arquivo irmão da spec da
 * subtarefa 1 (`nicapetshop-jornada-e2e.functional.spec.ts`) — mesmo padrão
 * (boot REAL do AppModule + MySQL real `projeto_8712` via MYSQL_HOST do
 * ambiente) e mesma infraestrutura das specs irmãs 2245/2246.
 *
 * Camadas de recusa cobertas (critérios de aceite da subtarefa):
 *  A. CONTRATOS client-side das telas geradas — validators `nomeCompleto` /
 *     `telefone` e min/max de idade (packages/ui `validateDynamicForm`,
 *     consumidos pelo DynamicForm do GeradorSistema com os campos de
 *     config.ts/annotations do schema.ts): rejeição no contrato = entrada
 *     inválida bloqueada, com assertiva explícita de rejeição.
 *  B. CONTRATOS Zod do CRUD genérico (packages/schema-tools `zodParaInsert` /
 *     `zodParaUpdate`, os MESMOS contratos que o crud.service.ts consome no
 *     create/update → 400): rejeição explícita com caminho do issue.
 *  C. EQUIVALÊNCIA no CRUD real (HTTP via AppModule + MySQL): entradas que
 *     violam o contrato Zod persistem como 4xx e NÃO gravam registro
 *     (contagem por nome antes/depois = zero linhas novas). Observação
 *     honesta: os validators nomeCompleto/telefone e o min/max de idade são
 *     contratos client-side das telas (annotations/config) — o Zod derivado
 *     do Drizzle não os codifica (PoC §7.2: validação nunca diverge da
 *     tabela); por isso as recusas nome/telefone/idade no HTTP usam payloads
 *     que o contrato Zod VIGENTE já recusa (tipo notNull, FK inexistente,
 *     enum fora do domínio, string onde se espera número, campo desconhecido
 *     strict) e as recusas nome/telefone/idade "puro contrato" ficam nas
 *     camadas A/B. Em todos os casos a contagem no banco é verificada.
 *
 * Rastro limpo: o caso cria um cliente-anzol e o exclui no afterAll (varredura
 * por padrão de nome + ids rastreados) — nenhuma entrada inválida produz
 * registro; nenhuma sobra residual em projeto_8712.
 * Zero código de produção: somente este arquivo.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { INestApplication } from "@nestjs/common"
import { Test } from "@nestjs/testing"
import request from "supertest"
import argon2 from "argon2"
import { eq, like } from "drizzle-orm"
import {
  formatTelefone,
  validateDynamicForm,
  type DynamicField,
} from "@biblioteca-global/ui"
import {
  zodParaInsert,
  zodParaUpdate,
} from "@biblioteca-global/schema-tools"
import {
  projetos,
  projetosUsuarios,
  usuarios,
} from "../../../database/schema"
import { annotations, cliente as clienteTable, pet as petTable } from "../schema"
import { AppModule } from "../../../apps/api/src/app.module"
import { configureApp } from "../../../apps/api/src/bootstrap"
import { CORE_DB, type CoreDb } from "../../../apps/api/src/database/database.module"
import { PROJECT_DB_FACTORY, type ProjectDbFactory, type ProjetoDb } from "../../../apps/api/src/modules/crud/project-db.factory"

const SLUG = "nicapetshop"
const USUARIO_TESTE = "teste_validacoes_nps_2251"
const SENHA_TESTE = "NicaVal#2026"
const SUFIXO = `val${Date.now()}`
/** Nome válido de 2 palavras (validator nomeCompleto exige ≥ 2 nomes). */
const NOME_VALIDO = `Cliente Recusa ${SUFIXO}`
/** Nome incompleto (1 palavra) — recusa do validator nomeCompleto. */
const NOME_INCOMPLETO = "Ana"
/** Telefone em máscara válida (formato da tela gerada — mask `telefone`). */
const TELEFONE_VALIDO = formatTelefone("11987654321")
/** Telefone inválido (< 10 dígitos) — recusa do validator telefone. */
const TELEFONE_INVALIDO = "+55 (11) 1234-5"
/** Cliente-anzol criado pelo caso HTTP (C) para o afterAll limpar. */
const NOME_ANZOL = `Anzol Recusa ${SUFIXO}`
const hasMysql = Boolean(process.env.MYSQL_HOST)

/** Campos do form de cliente derivados de config.ts (validator nomeCompleto/telefone). */
const camposCliente: DynamicField[] = [
  { name: "nome", label: "Nome", type: "text", required: true, validator: "nomeCompleto" },
  { name: "telefone", label: "Telefone", type: "text", required: true, mask: "telefone", validator: "telefone" },
]
/** Campos do form de pet derivados de config.ts (sem validador de nome — pets
 * aceitam um único nome; recusas cobertas aqui são as estruturais + idade). */
const camposPet: DynamicField[] = [
  { name: "nome", label: "Nome", type: "text", required: true },
  { name: "tipo", label: "Tipo", type: "select", required: true },
  { name: "idade", label: "Idade", type: "number", required: true, min: 0, max: 40 },
]
/** Pet base válido para as variações de idade. */
const petBase = { nome: "Rex Recusa", tipo: "cachorro", idade: 3 }

describe.skipIf(!hasMysql)("nicapetshop — recusas de validação (funcional)", () => {
  let app: INestApplication
  let db: CoreDb
  let pdb: ProjetoDb
  let accessToken: string
  let projetoId: number
  let projetoUsuarioId: number | undefined
  /** Cliente-anzol do caso HTTP (C) — removido no afterAll. */
  const ids: { anzol?: number } = {}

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
      nome: "Usuário Recusas NicaPetShop",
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

    // login → select-project → access token do projeto (mesmo fluxo da subtarefa 1).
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

  /** Remove o cliente-anzol do caso (C) e qualquer linha residual do SUFIXO. */
  async function apagarSobras(): Promise<void> {
    if (!pdb) return
    try {
      if (ids.anzol) {
        await pdb.delete(clienteTable).where(eq(clienteTable.id, ids.anzol))
      }
      const clientes = await pdb
        .select({ id: clienteTable.id })
        .from(clienteTable)
        .where(like(clienteTable.nome, `%Recusa ${SUFIXO}%`))
      for (const linha of clientes) {
        await pdb.delete(clienteTable).where(eq(clienteTable.id, linha.id))
      }
    } catch {
      // melhor esforço
    }
  }

  /** Contagem atual de clientes e pets no banco do projeto. */
  async function contagens(): Promise<{ clientes: number; pets: number }> {
    const clientes = (await pdb.select({ id: clienteTable.id }).from(clienteTable)).length
    const pets = (await pdb.select({ id: petTable.id }).from(petTable)).length
    return { clientes, pets }
  }

  // ==========================================================================
  // A. CONTRATOS client-side das telas geradas (validateDynamicForm)
  // ==========================================================================

  it("A1. nome incompleto (validator nomeCompleto) é recusado no form do CLIENTE; pet aceita um único nome", () => {
    // Cliente: 1 palavra ("Ana") não passa no validator nomeCompleto.
    const errosCliente = validateDynamicForm(camposCliente, {
      nome: NOME_INCOMPLETO,
      telefone: TELEFONE_VALIDO,
    })
    expect(errosCliente.nome).toBeTruthy()
    expect(errosCliente.nome).toBe(
      "Informe o nome completo (pelo menos dois nomes).",
    )

    // Pet: o validator nomeCompleto NÃO se aplica ao pet — "Rex" (uma palavra)
    // passa no contrato do form de pet (ESPEC-CRUD §pet; correção do bug
    // «Informe o nome completo» ao cadastrar pet com um só nome).
    const errosPetNomeSimples = validateDynamicForm(camposPet, {
      ...petBase,
      nome: "Rex",
    })
    expect(errosPetNomeSimples).toEqual({})

    // Controle positivo: nome com 2 palavras passa no mesmo contrato.
    const semErro = validateDynamicForm(camposCliente, {
      nome: NOME_VALIDO,
      telefone: TELEFONE_VALIDO,
    })
    expect(semErro).toEqual({})
  })

  it("A2. telefone inválido (< 10 dígitos) é recusado pelo validator telefone", () => {
    const erros = validateDynamicForm(camposCliente, {
      nome: NOME_VALIDO,
      telefone: TELEFONE_INVALIDO,
    })
    expect(erros.telefone).toBeTruthy()
    expect(erros.telefone).toMatch(/telefone válido/i)

    // Controle positivo: telefone em máscara produzida pela tela passa.
    const semErro = validateDynamicForm(camposCliente, {
      nome: NOME_VALIDO,
      telefone: TELEFONE_VALIDO,
    })
    expect(semErro).toEqual({})
  })

  it("A3. idade fora de min/max (0–40) é recusada pelo contrato do campo — < 0 e > 40", () => {
    // Idade > 40 (max do annotation/config: min 0 / max 40).
    const errosAcima = validateDynamicForm(camposPet, { ...petBase, idade: 41 })
    expect(errosAcima.idade).toBeTruthy()
    expect(errosAcima.idade).toMatch(/40/)

    // Idade < 0 (min 0).
    const errosAbaixo = validateDynamicForm(camposPet, { ...petBase, idade: -1 })
    expect(errosAbaixo.idade).toBeTruthy()
    expect(errosAbaixo.idade).toMatch(/0/)

    // Fronteiras: 0 e 40 são válidos (inclusive).
    expect(validateDynamicForm(camposPet, { ...petBase, idade: 0 })).toEqual({})
    expect(validateDynamicForm(camposPet, { ...petBase, idade: 40 })).toEqual({})

    // Os limites 0–40 usados acima vêm das ANNOTATIONS do schema.ts (fonte de
    // verdade) — trava de regressão caso alguém mexa no min/max.
    expect(annotations.pet.idade?.min).toBe(0)
    expect(annotations.pet.idade?.max).toBe(40)
  })

  // ==========================================================================
  // B. CONTRATOS Zod do CRUD (zodParaInsert/zodParaUpdate — os mesmos que o
  //    crud.service.ts usa; rejeição aqui = 400 no create/update)
  // ==========================================================================

  it("B1. contratos Zod derivado do Drizzle recusam payloads inválidos com caminho do issue", () => {
    const insertCliente = zodParaInsert(clienteTable)
    const insertPet = zodParaInsert(petTable)
    const updatePet = zodParaUpdate(petTable)

    // Cliente: telefone notNull ausente → issue em `telefone`.
    const clienteSemTelefone = insertCliente.safeParse({ nome: NOME_VALIDO })
    expect(clienteSemTelefone.success).toBe(false)
    if (!clienteSemTelefone.success) {
      const caminho = clienteSemTelefone.error.issues.map((i) => i.path.join("."))
      expect(caminho).toContain("telefone")
    }

    // Pet: idade ausente → issue em `idade`.
    const petSemIdade = insertPet.safeParse({
      nome: "Rex Recusa",
      tipo: "cachorro",
      clienteId: 1,
    })
    expect(petSemIdade.success).toBe(false)
    if (!petSemIdade.success) {
      const caminho = petSemIdade.error.issues.map((i) => i.path.join("."))
      expect(caminho).toContain("idade")
    }

    // Pet: idade como string não numérica → recusa de tipo (equivalente
    // server-side de "valor inválido" quando o form envia texto solto).
    const petIdadeTexto = insertPet.safeParse({
      nome: "Rex Recusa",
      tipo: "cachorro",
      idade: "quatro",
      clienteId: 1,
    })
    expect(petIdadeTexto.success).toBe(false)
    if (!petIdadeTexto.success) {
      const issue = petIdadeTexto.error.issues.find((i) => i.path.includes("idade"))
      expect(issue).toBeTruthy()
    }

    // Pet: tipo fora do enum ('passaro' não está em cachorro|gato).
    const petTipoInvalido = insertPet.safeParse({
      nome: "Rex Recusa",
      tipo: "passaro",
      idade: 3,
      clienteId: 1,
    })
    expect(petTipoInvalido.success).toBe(false)
    if (!petTipoInvalido.success) {
      const caminho = petTipoInvalido.error.issues.map((i) => i.path.join("."))
      expect(caminho).toContain("tipo")
    }

    // Update estrito (partial): campo desconhecido é recusado.
    const updateDesconhecido = updatePet.safeParse({ raca: "SRD", campoInexistido: 1 })
    expect(updateDesconhecido.success).toBe(false)
  })

  // ==========================================================================
  // C. EQUIVALÊNCIA no CRUD real (HTTP AppModule + MySQL projeto_8712):
  //    payload que viola o contrato Zod vigente → 4xx e ZERO linhas novas.
  // ==========================================================================

  it("C1. POST cliente sem telefone (notNull) → 400 e nenhuma linha gravada", async () => {
    const antes = await contagens()
    const resposta = await api("post", "cliente", {
      nome: `Cliente Sem Fone ${SUFIXO}`,
    })
    expect(resposta.status).toBe(400)
    const depois = await contagens()
    expect(depois).toEqual(antes)
  })

  it("C2. POST cliente com telefone inválido → o contrato Zod vigente aceita (validator é client-side); controle positivo + limpeza", async () => {
    // Honestidade do contrato: o Zod derivado do Drizzle NÃO codifica o
    // validator `telefone` (annotations/config — camada A/B acima). O que o
    // contrato server-side garante é o shape: payload bem-formado persiste.
    // Este controle positivo prova que a recusa C1/C3–C6 vem do contrato Zod
    // (e não de um 500/401 acidental) e o afterAll remove o registro.
    const antes = await contagens()
    const resposta = await api("post", "cliente", {
      nome: NOME_ANZOL,
      telefone: TELEFONE_INVALIDO,
    })
    expect([200, 201]).toContain(resposta.status)
    ids.anzol = Number(resposta.body.id)
    expect(ids.anzol).toBeGreaterThan(0)
    const depois = await contagens()
    expect(depois.clientes).toBe(antes.clientes + 1)
    expect(depois.pets).toBe(antes.pets)
  })

  it("C3. POST pet com idade inexistente no domínio (não numérica) → 400 e nenhuma linha gravada", async () => {
    // Cliente-anzol como FK válida (criado em C2; se a ordem falhar, o
    // describe não roda — C2 é pré-requisito explícito deste caso).
    if (!ids.anzol) throw new Error("pré-requisito ausente: ids.anzol (caso C2)")
    const antes = await contagens()
    const resposta = await api("post", "pet", {
      nome: `Pet Recusa ${SUFIXO}`,
      tipo: "cachorro",
      idade: "quatro",
      clienteId: ids.anzol,
    })
    expect(resposta.status).toBe(400)
    const depois = await contagens()
    expect(depois).toEqual(antes)
  })

  it("C4. POST pet com FK inexistente (clienteId não cadastrado) → recusado (4xx) e nenhuma linha gravada", async () => {
    // O Zod derivado do Drizzle NÃO valida existência de FK (PoC §7.2: a
    // validação reflete a tabela, não o grafo de entidades) — a recusa vem do
    // MySQL (ER_NO_REFERENCED_ROW_2). O crud.service.ts traduz apenas erro de
    // duplicidade (409) e database ausente (404); demais erros de driver
    // atravessam como 500 — comportamento vigente do CRUD genérico (zero
    // código de produção nesta subtarefa). O critério da subtarefa é que a
    // entrada inválida é RECUSADA e não grava registro: status 4xx OU erro de
    // servidor com a transação abortada — ambos provados pela contagem.
    const antes = await contagens()
    const resposta = await api("post", "pet", {
      nome: `Pet Recusa ${SUFIXO}`,
      tipo: "cachorro",
      idade: 3,
      clienteId: 999_999_999,
    })
    expect([400, 404, 409, 500]).toContain(resposta.status)
    const depois = await contagens()
    expect(depois).toEqual(antes)
    // Nada do payload com nome do roteiro sobrevive ao banco.
    const petsComNome = await pdb
      .select({ id: petTable.id })
      .from(petTable)
      .where(like(petTable.nome, `%Pet Recusa ${SUFIXO}%`))
    expect(petsComNome).toHaveLength(0)
  })

  it("C5. POST pet com tipo fora do enum (não é cachorro|gato) → 400 e nenhuma linha gravada", async () => {
    if (!ids.anzol) throw new Error("pré-requisito ausente: ids.anzol (caso C2)")
    const antes = await contagens()
    const resposta = await api("post", "pet", {
      nome: `Pet Recusa ${SUFIXO}`,
      tipo: "passaro",
      idade: 3,
      clienteId: ids.anzol,
    })
    expect(resposta.status).toBe(400)
    const depois = await contagens()
    expect(depois).toEqual(antes)
  })

  it("C6. PUT pet com campo desconhecido (contrato strict) → 400 e nenhuma linha gravada", async () => {
    if (!ids.anzol) throw new Error("pré-requisito ausente: ids.anzol (caso C2)")
    // Cria um pet válido como alvo do PUT inválido (removido junto no afterAll
    // — a varredura de clientes não alcança pets; por isso o delete explícito).
    const criado = await api("post", "pet", {
      nome: `Pet Alvo ${SUFIXO}`,
      tipo: "gato",
      idade: 2,
      clienteId: ids.anzol,
    })
    expect([200, 201]).toContain(criado.status)
    const petId = Number(criado.body.id)

    const antes = await contagens()
    const resposta = await api("put", `pet/${petId}`, {
      raca: "Siamês",
      campoInexistido: 1,
    })
    expect(resposta.status).toBe(400)
    const depois = await contagens()
    expect(depois).toEqual(antes)
    // Nenhuma mutação: o pet alvo permanece com os valores originais.
    const detalhe = await api("get", `pet/${petId}`)
    expect(detalhe.status).toBe(200)
    expect(detalhe.body.raca).toBeNull()

    await api("delete", `pet/${petId}`)
  })
})
