/**
 * Compositor do bloco TOOLS.md das tools dinâmicas (macro #10, posição
 * 9/11 — subtarefa 2; REQ-F-026, REQ-NF-002).
 *
 * Espelha `vitrine-whatsapp/tools-whatsapp.ts`: conteúdo determinístico,
 * marcador versionado (`vitrine-integracoes:ferramentas:v1`) e nome de
 * arquivo do enum do OpenClaw Console (`TOOLS.md`). A propagação usa o
 * caminho JÁ EXISTENTE — `VitrineProvisionamentoService.escreverArquivosContexto`
 * (posição 7/11) / `PUT /api/agents/:id/files` (semântica aditiva por
 * arquivo) — este módulo NÃO registra endpoint nem fala HTTP.
 *
 * Diferença deliberada em relação ao bloco de alcance do WhatsApp: aqui o
 * conteúdo é um BLOCO delimitado (início/fim) que `aplicarBlocoFerramentas`
 * substitui ou acrescenta a um TOOLS.md preexistente sem tocar nos demais
 * blocos — compositores podem coexistir no mesmo arquivo, e regravar o
 * mesmo manifesto é idempotente.
 *
 * Segurança (REQ-NF-002): o bloco é derivado SOMENTE do manifesto validado
 * pelo contrato — que por construção não carrega credencial, ciphertext nem
 * cabeçalho sensível. O texto afirma explicitamente que a autenticação é
 * aplicada pelo executor e nunca aparece aqui.
 */
import type { FerramentaIntegracaoV1, ManifestoFerramentasV1 } from "./ferramentas-contrato"

/** Nome do arquivo de contexto propagado (enum do OpenClaw Console). */
export const ARQUIVO_TOOLS = "TOOLS.md"

/** Marcador versão 1 do bloco de ferramentas (substituível por leitores futuros). */
export const MARCADOR_BLOCO_FERRAMENTAS = "vitrine-integracoes:ferramentas:v1"

const MARCADOR_INICIO = `<!-- ${MARCADOR_BLOCO_FERRAMENTAS} -->`
const MARCADOR_FIM = `<!-- /${MARCADOR_BLOCO_FERRAMENTAS} -->`

/** Cabeçalho padrão de um TOOLS.md gerado do zero (mesmo título do WhatsApp). */
const CABECALHO_ARQUIVO = "# TOOLS.md — ferramentas e canais do agente"

/** Uma tool em linhas de markdown (ordem de campos fixa → determinismo). */
function linhasDaFerramenta(ferramenta: FerramentaIntegracaoV1): string[] {
  const linhas: string[] = [
    `### ${ferramenta.slug} — ${ferramenta.nome}`,
    "",
    ferramenta.descricao,
    "",
    `- Método: **${ferramenta.metodo}** (somente leitura; escrita não existe neste contrato)`,
    `- URL base: ${ferramenta.urlBase}`,
    ferramenta.limiteRequisicoesMinuto === null
      ? "- Limite de requisições: sem limite configurado"
      : `- Limite de requisições: ${ferramenta.limiteRequisicoesMinuto} por minuto`,
  ]
  const headers = Object.entries(ferramenta.headersNaoSensiveis)
  if (headers.length === 0) {
    linhas.push("- Cabeçalhos fixos não sensíveis: (nenhum)")
  } else {
    linhas.push("- Cabeçalhos fixos não sensíveis:", ...headers.map(([nome, valor]) => `  - ${nome}: ${valor}`))
  }
  if (ferramenta.entradaSchema.parametros.length === 0) {
    linhas.push("- Parâmetros de consulta: (nenhum declarado no cadastro)")
  } else {
    linhas.push(
      "- Parâmetros de consulta:",
      ...ferramenta.entradaSchema.parametros.map(
        (p) =>
          `  - ${p.nome} (${p.tipo}${p.obrigatorio ? ", obrigatório" : ", opcional"})` +
          (p.descricao ? ` — ${p.descricao}` : ""),
      ),
    )
  }
  linhas.push("")
  return linhas
}

/**
 * Monta o BLOCO delimitado do TOOLS.md para o manifesto. Conteúdo
 * determinístico: mesmas entradas → mesma saída. Manifesto vazio é válido e
 * produz a afirmação explícita de "nenhuma tool" (é assim que uma
 * integração desativada DESAPARECE do contexto do agente na regravação).
 */
export function comporBlocoFerramentas(manifesto: ManifestoFerramentasV1): string {
  const linhas: string[] = [
    MARCADOR_INICIO,
    "## Ferramentas de integração (somente leitura)",
    "",
    `Contrato: ${manifesto.contratoVersao}. Autenticação das integrações é aplicada internamente pelo executor de integrações — credenciais NUNCA aparecem neste arquivo.`,
    "",
  ]
  if (manifesto.ferramentas.length === 0) {
    linhas.push("Nenhuma integração ativa — nenhuma tool disponível neste agente.", "")
  } else {
    for (const ferramenta of manifesto.ferramentas) {
      linhas.push(...linhasDaFerramenta(ferramenta))
    }
  }
  linhas.push(MARCADOR_FIM)
  return `${linhas.join("\n")}\n`
}

/**
 * Aplica o bloco ao conteúdo de um TOOLS.md (existente ou não):
 * - sem conteúdo prévio → arquivo novo com o cabeçalho padrão + bloco;
 * - bloco já presente (marcadores íntegros) → SUBSTITUI exatamente o bloco
 *   (demais blocos/introdução permanecem byte a byte; regravação do mesmo
 *   manifesto é idempotente);
 * - bloco corrompido (só o marcador de início) → do início até o fim do
 *   arquivo é substituído pelo bloco novo (autoreparo determinístico);
 * - sem bloco → acréscimo ao final, separado por linha em branco.
 */
export function aplicarBlocoFerramentas(
  manifesto: ManifestoFerramentasV1,
  conteudoAtual?: string | null,
): string {
  const bloco = comporBlocoFerramentas(manifesto)
  if (conteudoAtual === undefined || conteudoAtual === null || conteudoAtual.trim() === "") {
    return `${CABECALHO_ARQUIVO}\n\n${bloco}`
  }
  const inicio = conteudoAtual.indexOf(MARCADOR_INICIO)
  if (inicio !== -1) {
    const fimPos = conteudoAtual.indexOf(MARCADOR_FIM, inicio)
    const fim = fimPos === -1 ? conteudoAtual.length : fimPos + MARCADOR_FIM.length
    const antes = conteudoAtual.slice(0, inicio)
    const depois = conteudoAtual.slice(fim)
    return `${antes}${bloco}${comQuebraUna(depois)}`
  }
  return `${conteudoAtual.replace(/\n+$/, "")}\n\n${bloco}`
}

/** Garante exatamente uma quebra entre o bloco substituído e o resto. */
function comQuebraUna(resto: string): string {
  const conteudo = resto.replace(/^\n+/, "")
  return conteudo === "" ? "" : `\n${conteudo}`
}

/**
 * Compositor de conveniência: TOOLS.md completo do zero (cabeçalho padrão +
 * bloco de ferramentas). Para mesclar em arquivo existente, usar
 * `aplicarBlocoFerramentas`. O resultado cabe no limite do console
 * (1.000.000 chars) para qualquer manifesto plausível — a escrita remota é
 * validada de novo por `escreverArquivosContexto` no caminho existente.
 */
export function comporToolsIntegracoes(manifesto: ManifestoFerramentasV1): string {
  return aplicarBlocoFerramentas(manifesto, null)
}
