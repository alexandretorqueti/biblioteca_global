/**
 * Composição do contexto do agente provisionado (Vitrine IA — macro #10,
 * posição 7/11 — subtarefa 2). REQ-F-016, REQ-F-017, REQ-NF-001.
 *
 * Funções PURAS e determinísticas — o worker orquestra, aqui só se monta o
 * conteúdo. Toda fonte de dado é o próprio pedido (personalidade v1 +
 * dados do negócio + documentos ingeridos): dois clientes nunca dividem
 * arquivo (segregação por cliente, requisito não-funcional de isolamento).
 *
 * Mapeamento dos arquivos de contexto (enum do console, máx. 8):
 * - identidade/tom/regras da PERSONALIDADE → `SOUL.md` + `IDENTITY.md`;
 * - dados do NEGÓCIO do pedido → `USER.md`;
 * - conhecimento dos DOCUMENTOS ingeridos → `AGENTS.md` (instruções de uso)
 *   + `MEMORY.md` (o texto extraído em si);
 * - limite de 1.000.000 de caracteres por arquivo (contrato do console) —
 *   truncamento por code points com sinalização para log do worker.
 *
 * Link de acesso e script de embed (REQ-F-017): derivados do `agentId` e da
 * base pública configurada (`VITRINE_WEB_BASE_URL`) — sem hardcode de host.
 */
import {
  VITRINE_PERSONALIDADE_ARQUIVOS_MAX,
  VITRINE_PERSONALIDADE_ARQUIVO_MAX_BYTES,
  VITRINE_PERSONALIDADE_ARQUIVO_NOME_MAX,
  VITRINE_PERSONALIDADE_DESCRICAO_MAX,
  VITRINE_TEXTO_LIVRE_MAX_CHARS,
  type PersonalidadeResponseV1,
} from "@biblioteca-global/shared"
import {
  ARQUIVO_CONTEXTO_MAX,
  type AgenteContextoArquivoNome,
} from "./provisionamento.contratos"

/** Nome determinístico do agente por pedido (chave da deduplicação no console). */
export const NOME_AGENTE_PREFIXO = "vitrine-pedido-"

export function nomeAgenteDoPedido(pedidoId: number): string {
  return `${NOME_AGENTE_PREFIXO}${pedidoId}`
}

/** Subcaminho do workspace (relativo à raiz do env) — um diretório por cliente. */
export function subcaminhoDoPedido(pedidoId: number): string {
  return `vitrine-ia/pedido-${pedidoId}`
}

/**
 * Link definitivo do agente: `${base}/vitrine-ia/agente/${agentId}` (rota da
 * subtarefa 3). Rejeita resultado maior que `link_agente varchar(300)` —
 * falha limpa ANTES de persistir/entregar valor truncado.
 */
export function montarLinkAcesso(baseUrl: string, agentId: string): string {
  const raiz = baseUrl.trim().replace(/\/+$/, "")
  if (!raiz) {
    throw new Error("VITRINE_WEB_BASE_URL configurado sem valor útil — impossível montar o link do agente")
  }
  const link = `${raiz}/vitrine-ia/agente/${encodeURIComponent(agentId.trim())}`
  if (link.length > 300) {
    throw new Error(`link do agente excede 300 caracteres (${link.length}) — revise VITRINE_WEB_BASE_URL/agentId`)
  }
  return link
}

/** Snippet de embed (iframe) apontando para o MESMO link definitivo (REQ-F-017). */
export function montarScriptEmbed(linkAcesso: string): string {
  return [
    "<!-- Global Tecnologia — atendente virtual (Vitrine IA) -->",
    "<script type=\"text/javascript\">",
    "  (function () {",
    `    var src = ${JSON.stringify(linkAcesso)};`,
    "    var iframe = document.createElement('iframe');",
    "    iframe.src = src;",
    "    iframe.title = 'Atendente Virtual';",
    "    iframe.loading = 'lazy';",
    "    iframe.style.position = 'fixed';",
    "    iframe.style.right = '16px';",
    "    iframe.style.bottom = '16px';",
    "    iframe.style.width = '370px';",
    "    iframe.style.height = '540px';",
    "    iframe.style.maxWidth = 'calc(100vw - 32px)';",
    "    iframe.style.border = '0';",
    "    iframe.style.borderRadius = '12px';",
    "    iframe.style.boxShadow = '0 8px 24px rgba(0, 0, 0, 0.18)';",
    "    iframe.style.background = '#ffffff';",
    "    document.body.appendChild(iframe);",
    "  })();",
    "</script>",
  ].join("\n")
}

/** Trunca por CODE POINTS (nunca parte surrogate par) no limite de caracteres. */
export function truncarPorCodePoints(texto: string, limite: number): string {
  const pontos = Array.from(texto)
  return pontos.length > limite ? pontos.slice(0, limite).join("") : texto
}

/** Trunca por BYTES UTF-8 preservando code points (limite do contrato de arquivos). */
export function truncarPorBytesUtf8(texto: string, limiteBytes: number): string {
  if (Buffer.byteLength(texto, "utf8") <= limiteBytes) return texto
  let bytes = 0
  let saida = ""
  for (const ch of texto) {
    const custo = Buffer.byteLength(ch, "utf8")
    if (bytes + custo > limiteBytes) break
    bytes += custo
    saida += ch
  }
  return saida
}

// ============================================================================
// Insumos estruturados (o worker lê do banco e passa para cá)
// ============================================================================

export interface PedidoParaContexto {
  id: number
  nomeNegocio: string
  nomeContato: string
  email: string
  telefone: string
  informacoesNegocio: string | null
  ciclo: "mensal" | "anual"
  /** Nome do plano (resolvido pelo worker via pedidos.plano_id → planos.nome). */
  planoNome: string
  /**
   * Nome do agente escolhido pelo cliente (task-p16-1254, coluna
   * `pedidos.nome_agente`) — `null` em pedidos legados ou sem nome: nesse
   * caso vale o nome forjado (`personalidade.identidade.nome`). Quando
   * presente, é imposto deterministicamente em IDENTITY.md/SOUL.md, mesmo
   * que o parser do Forjador devolva outro nome.
   */
  nomeAgente: string | null
}

export interface DocumentoParaContexto {
  id: number
  nomeOriginal: string | null
  tipoConteudo: "pdf" | "docx" | "txt" | "texto_livre"
  /** Texto extraído pelo ingest (`null` = ainda não ingerido ou falhou). */
  textoExtraido: string | null
}

/**
 * Item de treinamento do cliente (tabela `treinamentos_cliente`) para a
 * recomposição de contexto — subtarefa 4 da tarefa "Ambiente Administrativo
 * do Cliente". `conteudo` já vem normalizado do ingest de upload/texto; a
 * recomposição é PURA: o MEMORY.md é remontado inteiro a cada execução, de
 * modo que reexecução nunca duplica a seção.
 */
export interface TreinamentoParaContexto {
  id: number
  tipoConteudo: "texto_livre" | "txt"
  nomeOriginal: string | null
  conteudo: string | null
}

/**
 * Descrição do negócio para o request v1 do gerador — sempre ≥
 * `VITRINE_PERSONALIDADE_DESCRICAO_MIN` e ≤ MAX, mesmo com
 * `informacoes_negocio` ausente/curta (compõe com os dados fixos do pedido;
 * falhar por tamanho seria retry inútil de um erro determinístico).
 */
export function comporDescricaoNegocio(pedido: PedidoParaContexto): string {
  const partes = [
    pedido.informacoesNegocio?.trim(),
    `Negócio: ${pedido.nomeNegocio}`,
    `Contato: ${pedido.nomeContato}`,
    `Plano: ${pedido.planoNome} (${pedido.ciclo})`,
  ].filter((parte): parte is string => Boolean(parte))
  return truncarPorCodePoints(partes.join(" — "), VITRINE_PERSONALIDADE_DESCRICAO_MAX)
}

/**
 * Texto livre do cliente (documento `texto_livre` já normalizado pelo
 * ingest) com o teto do contrato de request.
 */
export function extrairTextoLivre(documentos: DocumentoParaContexto[]): string {
  const texto = documentos
    .filter((doc) => doc.tipoConteudo === "texto_livre")
    .map((doc) => doc.textoExtraido?.trim() ?? "")
    .filter(Boolean)
    .join("\n\n")
  return truncarPorCodePoints(texto, VITRINE_TEXTO_LIVRE_MAX_CHARS)
}

/**
 * Material dos documentos para o request v1: máx. 10 arquivos de até
 * 256 KiB (utf8) — entradas vazias/truncadas a nada são omitidas.
 */
export function comporArquivosPersonalidade(
  documentos: DocumentoParaContexto[],
): Array<{ nome: string; conteudo: string }> {
  return documentos
    .filter((doc) => doc.tipoConteudo !== "texto_livre")
    .map((doc) => {
      const conteudo = (doc.textoExtraido ?? "").trim()
      if (!conteudo) return null
      const nome = (doc.nomeOriginal ?? `documento-${doc.id}`).trim() || `documento-${doc.id}`
      return {
        nome: truncarPorCodePoints(nome, VITRINE_PERSONALIDADE_ARQUIVO_NOME_MAX),
        conteudo: truncarPorBytesUtf8(conteudo, VITRINE_PERSONALIDADE_ARQUIVO_MAX_BYTES),
      }
    })
    .filter((item): item is { nome: string; conteudo: string } => item !== null && item.conteudo !== "")
    .slice(0, VITRINE_PERSONALIDADE_ARQUIVOS_MAX)
}

// ============================================================================
// Arquivos de contexto do agente (segregados por cliente)
// ============================================================================

export interface ArquivoContextoComposto {
  nome: AgenteContextoArquivoNome
  conteudo: string
}

/**
 * Compõe os 5 arquivos de contexto do agente a partir EXCLUSIVAMENTE do
 * material deste pedido (personalidade + negócio + documentos + treinamentos
 * do cliente). Retorna a lista de arquivos já dentro dos limites do console
 * e os nomes dos que foram truncados (para log do worker). `treinamentos` é
 * opcional (default `[]`) para manter o comportamento do provisionamento
 * inicial, que ainda não tem itens de treinamento.
 */
export function comporArquivosContexto(params: {
  personalidade: PersonalidadeResponseV1
  pedido: PedidoParaContexto
  documentos: DocumentoParaContexto[]
  treinamentos?: TreinamentoParaContexto[]
}): { arquivos: ArquivoContextoComposto[]; truncados: string[] } {
  const { personalidade, pedido } = params
  // task-p16-1254: override determinístico — o nome escolhido pelo cliente
  // vence o nome forjado na apresentação (IDENTITY/SOUL); sem nome,
  // comportamento idêntico ao anterior (nome forjado).
  const nomeApresentacao = pedido.nomeAgente ?? personalidade.identidade.nome
  const brutos: Array<{ nome: AgenteContextoArquivoNome; conteudo: string }> = [
    { nome: "IDENTITY.md", conteudo: comporIdentidade(personalidade, nomeApresentacao) },
    { nome: "SOUL.md", conteudo: comporSoul(personalidade, nomeApresentacao) },
    { nome: "USER.md", conteudo: comporUser(pedido) },
    { nome: "AGENTS.md", conteudo: comporAgents(pedido) },
    { nome: "MEMORY.md", conteudo: comporMemory(params.documentos, pedido, params.treinamentos ?? []) },
  ]

  const truncados: string[] = []
  const arquivos = brutos.map((arquivo) => {
    if (Array.from(arquivo.conteudo).length > ARQUIVO_CONTEXTO_MAX) {
      truncados.push(arquivo.nome)
      return { ...arquivo, conteudo: truncarPorCodePoints(arquivo.conteudo, ARQUIVO_CONTEXTO_MAX) }
    }
    return arquivo
  })
  return { arquivos, truncados }
}

function comporIdentidade(p: PersonalidadeResponseV1, nomeApresentacao: string): string {
  const linhas = [
    "# IDENTITY — quem eu sou",
    "",
    `- Nome: ${nomeApresentacao}`,
    `- Papel: ${p.identidade.papel}`,
    `- Missão: ${p.identidade.missao}`,
    `- Traços: ${p.identidade.tracos.join(", ")}`,
    "",
    "Sou o atendente virtual provisionado pela Vitrine IA para UM único",
    "cliente. Atendo apenas pelo escopo desta identidade.",
  ]
  return linhas.join("\n")
}

function comporSoul(p: PersonalidadeResponseV1, nomeApresentacao: string): string {
  const regras = p.regras.map((regra, i) => `${i + 1}. **${regra.situacao}** → ${regra.acao}`).join("\n")
  const linhas = [
    `# SOUL — como eu me comporto (${nomeApresentacao})`,
    "",
    "## Tom de voz",
    `- Estilo: ${p.tom.estilo}`,
    `- Formalidade: ${p.tom.formalidade}`,
    p.tom.vocabulario.length ? `- Vocabulário preferido: ${p.tom.vocabulario.join(", ")}` : null,
    `- Emojis: ${p.tom.usarEmojis ? "permitidos com moderação" : "não usar"}`,
    "",
    "## Regras de conduta",
    regras,
    "",
    "## Transbordo para humano",
    p.transbordo.ativo
      ? [
          "Ativo. Condições:",
          ...p.transbordo.condicoes.map((condicao) => `- ${condicao}`),
          `Mensagem padrão: "${p.transbordo.mensagem}"`,
        ].join("\n")
      : "Desativado nesta configuração — resolver tudo no escopo da base de conhecimento.",
  ]
  return linhas.filter((linha) => linha !== null).join("\n")
}

function comporUser(pedido: PedidoParaContexto): string {
  const linhas = [
    "# USER — o cliente que atendo",
    "",
    `- Negócio: ${pedido.nomeNegocio}`,
    `- Contato: ${pedido.nomeContato}`,
    `- E-mail: ${pedido.email}`,
    `- Telefone: ${pedido.telefone}`,
    `- Plano: ${pedido.planoNome} (${pedido.ciclo})`,
    "",
    "## Informações do negócio fornecidas pelo cliente",
    pedido.informacoesNegocio?.trim() || "_(nenhuma informação adicional cadastrada)_",
  ]
  return linhas.join("\n")
}

function comporAgents(pedido: PedidoParaContexto): string {
  return [
    "# AGENTS — regras de operação deste atendente",
    "",
    `Este agente atende EXCLUSIVAMENTE ${pedido.nomeNegocio} (pedido ${pedido.id}).`,
    "",
    "- Toda a base de conhecimento própria está em `MEMORY.md`; os dados do",
    "  cliente em `USER.md`; identidade e comportamento em `IDENTITY.md` e",
    "  `SOUL.md`.",
    "- NUNCA misture dados, documentos ou respostas de outros clientes — este",
    "  workspace é isolado por contrato.",
    "- Ao não saber algo, siga as regras de conduta e o transbordo definidos",
    "  em `SOUL.md`; nunca invente informação do negócio.",
  ].join("\n")
}

function comporMemory(
  documentos: DocumentoParaContexto[],
  pedido: PedidoParaContexto,
  treinamentos: TreinamentoParaContexto[] = [],
): string {
  const blocos = documentos
    .filter((doc) => (doc.textoExtraido ?? "").trim())
    .map((doc) => {
      const rotulo = doc.nomeOriginal?.trim() || `${doc.tipoConteudo}-${doc.id}`
      return `## Fonte: ${rotulo}\n\n${doc.textoExtraido!.trim()}`
    })
  // Seção de treinamento DEPOIS dos documentos (ordem fixa do contrato da
  // subtarefa 4) — blocos por item com rótulo estável, reconstruídos a cada
  // chamada (pureza ⇒ reexecução nunca duplica).
  const blocosTreinamento = [...treinamentos]
    .sort((a, b) => a.id - b.id)
    .filter((item) => (item.conteudo ?? "").trim())
    .map((item) => {
      const rotulo = item.nomeOriginal?.trim() || `${item.tipoConteudo}-${item.id}`
      return `### ${rotulo} (treinamento ${item.id})\n\n${item.conteudo!.trim()}`
    })
  const cabecalho = [
    `# MEMORY — conhecimento de ${pedido.nomeNegocio} (pedido ${pedido.id})`,
    "",
    blocos.length
      ? "Texto extraído dos documentos enviados pelo cliente no pedido."
      : "_(nenhum conhecimento ingerido ainda — o cliente pode complementar depois)_",
    "",
  ]
  const secaoTreinamento = blocosTreinamento.length
    ? [
        "## Treinamento do cliente",
        "",
        "Conhecimentos adicionados pelo cliente na tela Treinamento do painel dele.",
        "",
        ...blocosTreinamento,
      ]
    : []
  return [...cabecalho, ...blocos, ...secaoTreinamento].join("\n")
}
