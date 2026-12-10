/**
 * Vitrine IA — templates de e-mail dos pedidos (macro vitrine-ia —
 * tarefa 1158, subtarefa 1; R4/R1).
 *
 * Funções PURAS (sem I/O, sem rede): recebem os dados do pedido e devolvem
 * HTML simples de coluna única com estilos inline (responsivo mobile,
 * identidade da Vitrine IA) + versão texto-plano alternativa. Sem
 * dependência nova — apenas string template.
 *
 * O link de acompanhamento usa a base pública configurada
 * (`VITRINE_WEB_BASE_URL`) recebida por parâmetro — nenhum host hardcoded
 * aqui (mesma regra do `provisionamento.contexto.ts`).
 */

export interface DadosPedidoEmail {
  nomeContato: string
  email: string
  planoNome: string
  ciclo: "mensal" | "anual"
  precoMensal: number
  precoSetup: number | null
  telefone?: string | null
  informacoesNegocio?: string | null
  token: string
  baseWeb: string
}

export interface DadosMudancaStatusEmail {
  nomeContato: string
  email: string
  planoNome: string
  novoStatus: string
  token: string
  baseWeb: string
}

/** Rótulos amigáveis do status (contrato da tarefa 1158). */
const ROTULOS_STATUS: Record<string, string> = {
  criado: "Recebido",
  aguardando_pagamento: "Aguardando pagamento",
  pago: "Pagamento confirmado",
  provisionando: "Em processamento",
  entregue: "Pronto/Entregue",
  falha: "Falha no processamento",
}

/** Valor monetário em BRL (sem dependência — Intl do Node 22). */
function brl(valor: number): string {
  try {
    return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(valor)
  } catch {
    return `${valor.toFixed(2)} BRL`
  }
}

/** Escapa entidades HTML (os valores vêm do formulário do cliente). */
function esc(valor: string | null | undefined): string {
  return (valor ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

/** Monta o link de acompanhamento na base pública configurada. */
export function linkAcompanhamentoPedido(baseWeb: string, token: string): string {
  const base = baseWeb.replace(/\/+$/, "")
  return `${base}/vitrine-ia/pedido/${token}`
}

/**
 * Orientação de primeiro acesso incluída SOMENTE no e-mail 'entregue'
 * (task-p16-1262, subtarefa 2 — aditivo: demais statuses permanecem com o
 * mesmo corpo). O cadastro do cliente no core acontece na mesma transição
 * de entrega; o login é o padrão da biblioteca (código por e-mail na
 * primeira vez; senha opcional depois em Meus Dados).
 */
export const ORIENTACAO_PRIMEIRO_ACESSO_ENTREGUE =
  "Entre com o código enviado ao seu e-mail — defina sua senha depois em Meus Dados."

// ── Base comum (coluna única, estilos inline, mobile-first) ─────────────

const COR_PRIMARIA = "#2563eb"
const COR_TEXTO = "#1f2937"
const COR_SUAVE = "#6b7280"
const COR_FUNDO = "#f9fafb"
const COR_BORDA = "#e5e7eb"

function envolverPagina(assunto: string, corpo: string): string {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(assunto)}</title>
</head>
<body style="margin:0;padding:0;background:${COR_FUNDO};font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COR_FUNDO};padding:16px 0;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border:1px solid ${COR_BORDA};border-radius:8px;">
          <tr>
            <td style="padding:24px 20px;">
              ${corpo}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`
}

function cabecalho(): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
  <tr>
    <td style="border-bottom:2px solid ${COR_PRIMARIA};padding-bottom:12px;">
      <span style="color:${COR_PRIMARIA};font-size:18px;font-weight:bold;">Vitrine IA</span>
      <span style="color:${COR_SUAVE};font-size:13px;margin-left:8px;">loja de atendentes virtuais</span>
    </td>
  </tr>
</table>`
}

function rodape(link: string): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:24px;">
  <tr>
    <td style="border-top:1px solid ${COR_BORDA};padding-top:16px;font-size:12px;color:${COR_SUAVE};text-align:center;">
      <a href="${esc(link)}" style="color:${COR_PRIMARIA};text-decoration:none;font-weight:bold;">Acompanhar meu pedido</a><br>
      Vitrine IA — Global Tecnologia
    </td>
  </tr>
</table>`
}

/** Botão (bloco clicável largo — padrão mobile). */
function botao(link: string, texto: string): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0 8px;">
  <tr>
    <td align="center" style="background:${COR_PRIMARIA};border-radius:6px;">
      <a href="${esc(link)}" style="display:inline-block;padding:12px 24px;color:#ffffff;font-size:15px;font-weight:bold;text-decoration:none;border-radius:6px;">${esc(texto)}</a>
    </td>
  </tr>
</table>`
}

/** Linha de resumo (rótulo em negrito + valor). */
function linhaResumo(rotulo: string, valor: string): string {
  return `<tr>
    <td style="padding:6px 0;font-size:14px;color:${COR_SUAVE};width:140px;vertical-align:top;">${esc(rotulo)}</td>
    <td style="padding:6px 0;font-size:14px;color:${COR_TEXTO};font-weight:bold;">${esc(valor)}</td>
  </tr>`
}

// ── Assuntos (R1: assunto claro) ────────────────────────────────────────

export function assuntoConfirmacaoPedido(): string {
  return "Parabéns! Seu pedido foi recebido — Vitrine IA"
}

export function assuntoMudancaStatus(novoStatus: string): string {
  const rotulo = ROTULOS_STATUS[novoStatus] ?? novoStatus
  return `Seu pedido mudou de status: ${rotulo} — Vitrine IA`
}

// ── Render (R4: HTML simples, coluna única, responsivo, identidade) ─────

/**
 * Confirmação do pedido (R1): congrats + resumo (plano, ciclo, valores,
 * dados informados) + token em texto + link clicável de acompanhamento.
 */
export function renderConfirmacaoPedido(dados: DadosPedidoEmail): string {
  const link = linkAcompanhamentoPedido(dados.baseWeb, dados.token)
  const cicloRotulo = dados.ciclo === "anual" ? "Anual" : "Mensal"
  const valores: string[] = []
  valores.push(`Mensalidade: ${brl(dados.precoMensal)}`)
  if (dados.precoSetup != null && dados.precoSetup > 0) valores.push(`Setup: ${brl(dados.precoSetup)}`)
  const totalCiclo = dados.precoMensal * (dados.ciclo === "anual" ? 12 : 1) + (dados.precoSetup ?? 0)
  valores.push(`Total ${dados.ciclo === "anual" ? "anual" : "do ciclo"}: ${brl(totalCiclo)}`)

  const resumo = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COR_FUNDO};border:1px solid ${COR_BORDA};border-radius:8px;margin:16px 0;padding:12px 16px;">
  ${linhaResumo("Plano", dados.planoNome)}
  ${linhaResumo("Ciclo", cicloRotulo)}
  ${linhaResumo("Valores", valores.join(" · "))}
  ${linhaResumo("Contato", dados.nomeContato)}
  ${dados.telefone ? linhaResumo("Telefone", dados.telefone) : ""}
  ${linhaResumo("E-mail", dados.email)}
  ${dados.informacoesNegocio ? linhaResumo("Sobre o negócio", dados.informacoesNegocio) : ""}
</table>`

  const tokenBloco = `<p style="margin:12px 0;font-size:13px;color:${COR_SUAVE};">
  Seu código de acompanhamento (guarde-o):<br>
  <span style="font-family:monospace;font-size:12px;color:${COR_TEXTO};word-break:break-all;">${esc(dados.token)}</span>
</p>`

  const corpo = `${cabecalho()}
<h1 style="margin:20px 0 8px;font-size:22px;color:${COR_TEXTO};">Parabéns, <span style="color:${COR_PRIMARIA};">${esc(dados.nomeContato)}</span>!</h1>
<p style="margin:0 0 8px;font-size:15px;color:${COR_TEXTO};">Seu pedido foi recebido com sucesso. Nossa equipe já deu início ao atendimento.</p>
${resumo}
${tokenBloco}
${botao(link, "Acompanhar meu pedido")}
<p style="margin:8px 0 0;font-size:12px;color:${COR_SUAVE};text-align:center;">
  <a href="${esc(link)}" style="color:${COR_SUAVE};">${esc(link)}</a>
</p>
${rodape(link)}`

  return envolverPagina(assuntoConfirmacaoPedido(), corpo)
}

/**
 * Mudança de status (R2): novo status com rótulo amigável + mesmo link de
 * acompanhamento. Texto-plano alternativo na tag `text`.
 */
export function renderMudancaStatus(dados: DadosMudancaStatusEmail): string {
  const link = linkAcompanhamentoPedido(dados.baseWeb, dados.token)
  const rotulo = ROTULOS_STATUS[dados.novoStatus] ?? dados.novoStatus

  const corpo = `${cabecalho()}
<h1 style="margin:20px 0 8px;font-size:22px;color:${COR_TEXTO};">Olá, ${esc(dados.nomeContato)}</h1>
<p style="margin:0 0 8px;font-size:15px;color:${COR_TEXTO};">Seu pedido do plano <strong>${esc(dados.planoNome)}</strong> mudou de status:</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COR_FUNDO};border:1px solid ${COR_BORDA};border-radius:8px;margin:16px 0;padding:12px 16px;">
  ${linhaResumo("Novo status", rotulo)}
</table>
${dados.novoStatus === "entregue"
    ? `<p style="margin:0 0 8px;font-size:14px;color:${COR_TEXTO};">${esc(ORIENTACAO_PRIMEIRO_ACESSO_ENTREGUE)}</p>`
    : ""}
${botao(link, "Ver situação do pedido")}
<p style="margin:8px 0 0;font-size:12px;color:${COR_SUAVE};text-align:center;">
  <a href="${esc(link)}" style="color:${COR_SUAVE};">${esc(link)}</a>
</p>
${rodape(link)}`

  return envolverPagina(assuntoMudancaStatus(dados.novoStatus), corpo)
}

/**
 * Versão texto-plano (fallback de clientes sem HTML): o mesmo conteúdo sem
 * formatação. `renderConfirmacaoPedido`/`renderMudancaStatus` voltam o HTML;
 * os serviços usam estas funções para o campo `text` do e-mail (R4).
 */
export function textoPlanoConfirmacaoPedido(dados: DadosPedidoEmail): string {
  const link = linkAcompanhamentoPedido(dados.baseWeb, dados.token)
  const cicloRotulo = dados.ciclo === "anual" ? "anual" : "mensal"
  const valores: string[] = []
  valores.push(`mensalidade ${brl(dados.precoMensal)}`)
  if (dados.precoSetup != null && dados.precoSetup > 0) valores.push(`setup ${brl(dados.precoSetup)}`)
  valores.push(`total ${cicloRotulo} ${brl(dados.precoMensal * (dados.ciclo === "anual" ? 12 : 1) + (dados.precoSetup ?? 0))}`)
  return [
    "Parabéns! Seu pedido foi recebido — Vitrine IA.",
    "",
    `Olá, ${dados.nomeContato}!`,
    "Seu pedido foi recebido com sucesso. Nossa equipe já deu início ao atendimento.",
    "",
    `Plano: ${dados.planoNome} (ciclo ${cicloRotulo})`,
    `Valores: ${valores.join("; ")}.`,
    `Contato: ${dados.nomeContato} — ${dados.email}${dados.telefone ? ` — ${dados.telefone}` : ""}`,
    dados.informacoesNegocio ? `Sobre o negócio: ${dados.informacoesNegocio}` : "",
    "",
    `Seu código de acompanhamento (guarde-o): ${dados.token}`,
    "",
    `Acompanhe seu pedido: ${link}`,
    "",
    "Vitrine IA — Global Tecnologia",
  ]
    .filter((linha) => linha !== "")
    .join("\n")
}

export function textoPlanoMudancaStatus(dados: DadosMudancaStatusEmail): string {
  const link = linkAcompanhamentoPedido(dados.baseWeb, dados.token)
  const rotulo = ROTULOS_STATUS[dados.novoStatus] ?? dados.novoStatus
  return [
    assuntoMudancaStatus(dados.novoStatus),
    "",
    `Olá, ${dados.nomeContato}!`,
    `Seu pedido do plano ${dados.planoNome} mudou de status: ${rotulo}.`,
    ...(dados.novoStatus === "entregue" ? ["", ORIENTACAO_PRIMEIRO_ACESSO_ENTREGUE] : []),
    "",
    `Acompanhe seu pedido: ${link}`,
    "",
    "Vitrine IA — Global Tecnologia",
  ].join("\n")
}
