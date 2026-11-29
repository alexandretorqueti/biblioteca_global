// @vitest-environment node
import { describe, expect, it } from "vitest"
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common"
import type {
  LogAcessoDadosSensiveis,
  LgpdRepository,
} from "../lgpd.repository"
import type {
  PedidoDadosExport,
  PedidoRetificacaoRequest,
} from "@biblioteca-global/shared"
import type { ProjectScope } from "../../../common/types"
import { LgpdPedidosService } from "../lgpd-pedidos.service"
import type { LgpdPedidosRepository } from "../lgpd-pedidos.repository"

const TOKEN = "a".repeat(64)
const TOKEN_OUTRO = "b".repeat(64)
const TOKEN_INVALIDO = "curto-nao-e-hex-64"

function pacoteBase(): PedidoDadosExport {
  return {
    nomeNegocio: "Pizzaria do João",
    nomeContato: "João",
    email: "joao@example.com",
    telefone: "11987654321",
    informacoesNegocio: "Vendemos pizzas artesanais.",
    status: "entregue",
    consentimentoLgpd: true,
    criadoEm: "2026-11-01T10:00:00.000Z",
    emAtualizacao: "2026-11-02T10:00:00.000Z",
    documentos: [
      {
        nomeOriginal: "manual.pdf",
        mimeType: "application/pdf",
        tipoConteudo: "pdf",
        tamanhoBytes: 1234,
        textoExtraido: "cardápio completo da casa",
      },
    ],
    agente: {
      nome: "Atendente Pizzaria",
      status: "ativo",
      personalidade: { versao: 1, tom: "amigável" },
      linkAcesso: "https://chat.example.com/p",
      scriptEmbed: "<script src=...></script>",
    },
  }
}

class FakePedidosRepository implements LgpdPedidosRepository {
  dados: PedidoDadosExport | undefined = pacoteBase()
  retificacoes: PedidoRetificacaoRequest[] = []
  anonimacoes: string[] = []

  async exportarDados(token: string): Promise<PedidoDadosExport | undefined> {
    return token === TOKEN ? this.dados : undefined
  }

  async retificarDados(token: string, dados: PedidoRetificacaoRequest): Promise<boolean> {
    if (token !== TOKEN || !this.dados) return false
    this.retificacoes.push(dados)
    this.dados = { ...this.dados, ...dados }
    return true
  }

  async anonimizarDados(token: string): Promise<{ pedidoId: number } | undefined> {
    if (token !== TOKEN || !this.dados) return undefined
    this.anonimacoes.push(token)
    this.dados = {
      ...this.dados,
      nomeNegocio: "Negócio Removido",
      nomeContato: "Titular Removido",
      email: "marcador@anon.invalid",
      telefone: "01234567890123456789",
      informacoesNegocio: null,
      documentos: this.dados.documentos.map((doc) => ({ ...doc, textoExtraido: null })),
      agente: this.dados.agente ? { ...this.dados.agente, nome: null, personalidade: null, linkAcesso: null, scriptEmbed: null } : null,
    }
    return { pedidoId: 1 }
  }
}

class FakeAuditoria implements Pick<LgpdRepository, "registrarAcesso"> {
  logs: LogAcessoDadosSensiveis[] = []

  async registrarAcesso(log: LogAcessoDadosSensiveis): Promise<void> {
    this.logs.push(log)
  }
}

function scope(
  slug = "biblioteca-global",
  perfil: "admin" | "operador" = "admin",
  usuarioId = 3,
): ProjectScope {
  return {
    usuario: {
      id: usuarioId,
      nome: "Admin Global",
      username: "admin",
      email: "admin@example.com",
      telefone: null,
      cpf: null,
    },
    projeto: { id: 1, nome: slug, slug, perfil },
  }
}

function setup() {
  const repo = new FakePedidosRepository()
  const auditoria = new FakeAuditoria()
  const service = new LgpdPedidosService(repo, auditoria as unknown as LgpdRepository)
  return { repo, auditoria, service }
}

describe("LgpdPedidosService.autorizar", () => {
  it("recusa escopo de outro projeto (estranho) em todas as operações", async () => {
    const { service, repo, auditoria } = setup()
    const estranho = scope("vitrine-ia-loja-de-atendentes-virtuais", "admin")
    await expect(service.exportar(estranho, TOKEN, null)).rejects.toBeInstanceOf(ForbiddenException)
    await expect(service.retificar(estranho, TOKEN, { email: "x@x.com" }, null)).rejects.toBeInstanceOf(ForbiddenException)
    await expect(service.excluir(estranho, TOKEN, null)).rejects.toBeInstanceOf(ForbiddenException)
    expect(repo.retificacoes).toHaveLength(0)
    expect(repo.anonimacoes).toHaveLength(0)
    expect(auditoria.logs).toHaveLength(0)
  })

  it("recusa perfil não-admin mesmo no projeto global", async () => {
    const { service } = setup()
    await expect(
      service.exportar(scope("biblioteca-global", "operador"), TOKEN, null),
    ).rejects.toBeInstanceOf(ForbiddenException)
  })

  it("permite o contexto admin global (titular representado pelo token)", async () => {
    const { service } = setup()
    await expect(service.exportar(scope(), TOKEN, null)).resolves.toMatchObject({
      email: "joao@example.com",
    })
  })
})

describe("LgpdPedidosService.exportar", () => {
  it("retorna pedido + documentos + agente e audita com tipoDado=pedido", async () => {
    const { service, auditoria } = setup()
    const dados = await service.exportar(scope(), TOKEN, "127.0.0.1")
    expect(dados.documentos[0]?.textoExtraido).toBe("cardápio completo da casa")
    expect(dados.agente?.personalidade).toEqual({ versao: 1, tom: "amigável" })
    expect(auditoria.logs).toEqual([
      { usuarioId: 3, tipoDado: "pedido", acao: "exportacao", ip: "127.0.0.1" },
    ])
  })

  it("token inexistente → 404 sem auditoria", async () => {
    const { service, auditoria } = setup()
    await expect(service.exportar(scope(), TOKEN_OUTRO, null)).rejects.toBeInstanceOf(NotFoundException)
    expect(auditoria.logs).toHaveLength(0)
  })

  it("token malformado → 404 sem tocar o repositório", async () => {
    const { service, repo } = setup()
    await expect(service.exportar(scope(), TOKEN_INVALIDO, null)).rejects.toBeInstanceOf(NotFoundException)
    expect(repo.anonimacoes).toHaveLength(0)
  })
})

describe("LgpdPedidosService.retificar", () => {
  it("aplica somente os campos permitidos e devolve o pacote atualizado", async () => {
    const { service, repo, auditoria } = setup()
    const atualizado = await service.retificar(
      scope(),
      TOKEN,
      { nomeContato: "João Silva", telefone: "11912345678", informacoesNegocio: null },
      "10.0.0.1",
    )
    expect(repo.retificacoes).toEqual([
      { nomeContato: "João Silva", telefone: "11912345678", informacoesNegocio: null },
    ])
    expect(atualizado.nomeContato).toBe("João Silva")
    expect(atualizado.informacoesNegocio).toBeNull()
    expect(auditoria.logs[0]).toMatchObject({ tipoDado: "pedido", acao: "retificacao" })
  })

  it("payload com chave de fluxo (status) é rejeitado com 400 sem mutação", async () => {
    const { service, repo, auditoria } = setup()
    await expect(
      service.retificar(scope(), TOKEN, { email: "novo@x.com", status: "falha" }, null),
    ).rejects.toBeInstanceOf(BadRequestException)
    expect(repo.retificacoes).toHaveLength(0)
    expect(auditoria.logs).toHaveLength(0)
  })

  it("payload vazio, e-mail inválido e telefone sem DDD válido são rejeitados", async () => {
    const { service, repo } = setup()
    await expect(service.retificar(scope(), TOKEN, {}, null)).rejects.toBeInstanceOf(BadRequestException)
    await expect(service.retificar(scope(), TOKEN, { email: "nao-e-email" }, null)).rejects.toBeInstanceOf(BadRequestException)
    await expect(service.retificar(scope(), TOKEN, { telefone: "12345" }, null)).rejects.toBeInstanceOf(BadRequestException)
    expect(repo.retificacoes).toHaveLength(0)
  })

  it("pedido inexistente → 404 antes de qualquer mutação", async () => {
    const { service, repo, auditoria } = setup()
    await expect(
      service.retificar(scope(), TOKEN_OUTRO, { email: "novo@x.com" }, null),
    ).rejects.toBeInstanceOf(NotFoundException)
    expect(repo.retificacoes).toHaveLength(0)
    expect(auditoria.logs).toHaveLength(0)
  })
})

describe("LgpdPedidosService.excluir", () => {
  it("decreta a anonimização em cascata e audita a exclusão", async () => {
    const { service, repo, auditoria } = setup()
    const resposta = await service.excluir(scope(), TOKEN, "172.16.0.9")
    expect(resposta).toMatchObject({ ok: true, pedido_id: 1 })
    expect(repo.anonimacoes).toEqual([TOKEN])
    expect(auditoria.logs).toEqual([
      { usuarioId: 3, tipoDado: "pedido", acao: "exclusao", ip: "172.16.0.9" },
    ])
    expect(repo.dados).toMatchObject({
      nomeContato: "Titular Removido",
      informacoesNegocio: null,
      status: "entregue", // fluxo preservado
    })
    expect(repo.dados?.documentos[0]?.textoExtraido).toBeNull()
    expect(repo.dados?.agente?.linkAcesso).toBeNull()
  })

  it("operação repetida é idempotente (no-op com ok)", async () => {
    const { service, repo } = setup()
    const primeira = await service.excluir(scope(), TOKEN, null)
    const antes = repo.dados
    const segunda = await service.excluir(scope(), TOKEN, null)
    expect(segunda).toMatchObject({ ok: true, pedido_id: primeira.pedido_id })
    expect(repo.dados).toEqual(antes)
  })

  it("token desconhecido → 404 sem auditoria", async () => {
    const { service, auditoria } = setup()
    await expect(service.excluir(scope(), TOKEN_OUTRO, null)).rejects.toBeInstanceOf(NotFoundException)
    expect(auditoria.logs).toHaveLength(0)
  })
})
