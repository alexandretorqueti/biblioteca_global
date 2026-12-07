/**
 * helpdesk-tarefa-contrato.ts — Contrato machine-readable de criação de tarefa
 * emitido pelo agente HelpDesk na resposta ao usuário.
 *
 * Formato canônico (o único ensinado por `INSTRUCAO_CONTRATO_TAREFA_HELPDESK`
 * — o texto do prompt não muda por causa das tolerâncias abaixo):
 *   criar_tarefa {"titulo":"...","descricao":"..."}
 *
 * `extrairContratoTarefa` é tolerante a variações comuns de emissão do modelo,
 * para que a solicitação nunca se perca por formatação (tolerâncias (a)-(e),
 * cada uma coberta por teste unitário em
 * __tests__/helpdesk-tarefa-contrato.spec.ts):
 *   (a) bloco dentro de code fence (``` ou ~~~) — o fence que só envolve o
 *       bloco é removido junto do texto visível;
 *   (b) JSON multi-linha, desde que a linha inicial comece com o token;
 *   (c) aspas curvas (“ ” ’ ‘) na estrutura do JSON — normalizadas para
 *       retas antes do parse (apenas para o parse; nunca no texto visível);
 *   (d) texto colado após o JSON — o objeto termina na chave de fechamento
 *       balanceada e o resto da linha é ignorado;
 *   (e) token em qualquer capitalização (CRIAR_TAREFA, criar_Tarefa ...).
 *
 * O bloco é extraído no ponto único de persistência da resposta do agente
 * (persistirRespostaAgente), removido do texto visível e substituído pela
 * confirmação da tarefa draft criada. Sem bloco reconhecido → nenhuma tarefa
 * é criada e o texto é persistido (com a sanitização padrão). O campo
 * `tokenPresente` distingue "token com JSON irrecuperável" de "sem token",
 * servindo de base às métricas de conformidade da resposta.
 */

/** Token do contrato (palavra-chave que abre a linha de contrato). */
export const TOKEN_CONTRATO_TAREFA = "criar_tarefa"

/**
 * Texto canônico da instrução de emissão do bloco de contrato. Usado pelo
 * prompt persistido (AGENT_PROMPT_CATALOG) e pelo fallback do bridge, para
 * que a linha exata exigida pelo backend e a do prompt sejam a mesma string.
 */
export const INSTRUCAO_CONTRATO_TAREFA_HELPDESK =
  'Ao identificar uma solicitação de alteração, responda normalmente ao usuário e, no FINAL da resposta, inclua UMA única linha com o bloco de contrato no formato exato: criar_tarefa {"titulo":"<título objetivo da solicitação>","descricao":"<descrição completa da solicitação>"} — JSON válido em UMA linha única, sem aspas internas nem quebras de linha. O sistema remove essa linha do texto visível e cria a tarefa draft automaticamente.'

/**
 * Prompt curto do retry corretivo (subtarefa 3 — task
 * helpdesk-contrato-garantias): usado quando a resposta do agente não contém
 * nenhum token de contrato e a pergunta é solicitação clara de alteração.
 * Cita literalmente a instrução canônica (`INSTRUCAO_CONTRATO_TAREFA_HELPDESK`)
 * e pede apenas a reemissão da MESMA resposta final com a linha de contrato —
 * sem re-argumentar o conteúdo. O eco dessa chamada nunca é persistido nem
 * enviado ao core; só o contrato extraído dele é aproveitado.
 */
export const PROMPT_RETRY_CONTRATO_TAREFA =
  "Sua resposta final não incluiu a linha de contrato de tarefa. " +
  "Reemita a MESMA resposta final que você já deu ao usuário — não altere nem re-argumente o conteúdo — " +
  `apenas cumprindo agora a seguinte instrução: ${INSTRUCAO_CONTRATO_TAREFA_HELPDESK}`

/** Limite da coluna `text` em helpdesk_mensagens (varchar 10000). */
export const LIMITE_TEXTO_MENSAGEM = 10_000

export interface ContratoTarefaHelpDesk {
  titulo: string
  descricao: string
}

interface ResultadoExtracao {
  textoVisivel: string
  contrato: ContratoTarefaHelpDesk | null
  /**
   * Verdadeiro quando alguma linha da resposta começa com o token do contrato
   * (em qualquer capitalização), ainda que o JSON tenha se mostrado
   * irrecuperável — base para as métricas de conformidade (contrato_válido ×
   * token_presente_com_JSON_inválido × contrato_ausente).
   */
  tokenPresente: boolean
}

/**
 * Tolerância (e): token no início da linha (já aparada), em qualquer
 * capitalização, seguido de espaço em branco ou de fim de linha —
 * `criar_tarefaXYZ {...}` não é reconhecido, e `criar_tarefa` sozinho na
 * linha é aceito como início de JSON na linha seguinte (tolerância (b)).
 */
const REGEX_TOKEN_NO_INICIO = /^criar_tarefa(?:\s|$)/iu

/** Comprimento do token fatiado da linha candidata (independe de capitalização). */
const TAMANHO_TOKEN = TOKEN_CONTRATO_TAREFA.length

/**
 * Identifica o marcador de code fence no início de uma linha (``` ou ~~~,
 * com ou sem info string). Usado apenas para a tolerância (a) — remover o
 * fence que envolve exclusivamente o bloco de contrato.
 */
function marcadorFence(linha: string): "```" | "~~~" | null {
  const correspondencia = /^\s*(`{3,}|~{3,})/.exec(linha)
  if (!correspondencia) return null
  return (correspondencia[1] ?? "").startsWith("`") ? "```" : "~~~"
}

/**
 * Tolerância (c): converte aspas curvas (“ ” ’ ‘) em retas. Aplicada SOMENTE
 * ao texto candidato do JSON antes do parse de fallback — nunca ao texto
 * visível persistido (conteúdo do usuário permanece íntegro).
 */
function normalizarAspasCurvas(texto: string): string {
  return texto
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
}

/**
 * Localiza o primeiro objeto JSON balanceado em `texto` (implementa as
 * tolerâncias (b) e (d): varre quebras de linha e para na chave de
 * fechamento balanceada, ignorando o que vier depois). Respeita strings e
 * escapes; texto truncado/sem fechamento → `null` (nenhum JSON é
 * autoconstruído).
 */
function localizarObjetoJson(texto: string): { json: string; fim: number } | null {
  const inicio = texto.indexOf("{")
  if (inicio === -1) return null
  let profundidade = 0
  let dentroString = false
  let escapando = false
  for (let i = inicio; i < texto.length; i += 1) {
    const caractere = texto.charAt(i)
    if (dentroString) {
      if (escapando) {
        escapando = false
        continue
      }
      if (caractere === "\\") {
        escapando = true
        continue
      }
      if (caractere === '"') dentroString = false
      continue
    }
    if (caractere === '"') {
      dentroString = true
      continue
    }
    if (caractere === "{") {
      profundidade += 1
      continue
    }
    if (caractere === "}") {
      profundidade -= 1
      if (profundidade === 0) return { json: texto.slice(inicio, i + 1), fim: i + 1 }
    }
  }
  return null
}

/**
 * Converte o JSON localizado em contrato válido: primeiro parseia o texto
 * como está (valores com aspas curvas legítimas preservados); se falhar, nova
 * tentativa após a normalização da tolerância (c). `titulo` e `descricao`
 * precisam ser strings não vazias — caso contrário, `null`.
 */
function interpretarJsonContrato(json: string): ContratoTarefaHelpDesk | null {
  const normalizado = normalizarAspasCurvas(json)
  const candidatos = normalizado === json ? [json] : [json, normalizado]
  for (const candidato of candidatos) {
    let parsed: unknown
    try {
      parsed = JSON.parse(candidato)
    } catch {
      continue
    }
    if (typeof parsed !== "object" || parsed === null) continue
    const registro = parsed as Record<string, unknown>
    const titulo = typeof registro.titulo === "string" ? registro.titulo.trim() : ""
    const descricao = typeof registro.descricao === "string" ? registro.descricao.trim() : ""
    if (titulo.length > 0 && descricao.length > 0) return { titulo, descricao }
  }
  return null
}

/**
 * Tenta materializar um contrato a partir da cauda de uma linha-candidata:
 * 1º) varre e parseia o texto como veio (valores com aspas curvas legítimas
 * são preservados — o parse as-is tem prioridade); 2º) se não obteve êxito,
 * normaliza TODAS as aspas curvas (tolerância (c)) e refaz a varredura — com
 * aspas retas, a varredura de balanceamento também recupera JSONs em que o
 * texto curvo quebraria a paridade de strings. A substituição curva→reta é
 * 1:1 em comprimento, então o offset `fim` continua mapeando a mesma linha.
 */
function extrairContratoDaCauda(cauda: string): { contrato: ContratoTarefaHelpDesk; fim: number } | null {
  const localizacaoBruta = localizarObjetoJson(cauda)
  if (localizacaoBruta) {
    const valido = interpretarJsonContrato(localizacaoBruta.json)
    if (valido) return { contrato: valido, fim: localizacaoBruta.fim }
  }
  const caudaNormalizada = normalizarAspasCurvas(cauda)
  if (caudaNormalizada !== cauda) {
    const localizacaoNormalizada = localizarObjetoJson(caudaNormalizada)
    if (localizacaoNormalizada) {
      const valido = interpretarJsonContrato(localizacaoNormalizada.json)
      if (valido) return { contrato: valido, fim: localizacaoNormalizada.fim }
    }
  }
  return null
}

/** Sanitização padrão do texto persistido: colapso de linhas em branco e limite da coluna. */
function sanitizarTextoVisivel(texto: string): string {
  const normalizado = texto.replace(/\n{3,}/g, "\n\n").trim()
  return normalizado.length > LIMITE_TEXTO_MENSAGEM ? normalizado.slice(0, LIMITE_TEXTO_MENSAGEM) : normalizado
}

/**
 * Extrai o bloco de contrato do texto da resposta do agente.
 *
 * Regras (cobertas por teste em __tests__/helpdesk-tarefa-contrato.spec.ts):
 * - é reconhecido quando uma linha começa com o token `criar_tarefa`
 *   (qualquer capitalização — tolerância (e)) seguido de espaço; o JSON pode
 *   estar na mesma linha, colado em linhas seguintes (tolerância (b)) ou
 *   dentro de code fence (tolerância (a));
 * - o objeto JSON termina na primeira chave de fechamento balanceada; texto
 *   colado depois é ignorado (tolerância (d)); aspas curvas na estrutura são
 *   normalizadas antes do parse de fallback (tolerância (c));
 * - o JSON é validado: `titulo` e `descricao` devem ser strings não vazias;
 * - sem contrato reconhecido, nenhum bloco é removido (a resposta é
 *   persistida com a sanitização padrão de linhas em branco e limite da
 *   coluna), e `tokenPresente` informa se houve token com JSON irrecuperável;
 * - o bloco removido inclui o code fence que o envolve exclusivamente.
 */
export function extrairContratoTarefa(texto: string): ResultadoExtracao {
  const limpo = (typeof texto === "string" ? texto : "").trim()
  if (!limpo) return { textoVisivel: "", contrato: null, tokenPresente: false }

  const linhas = limpo.split("\n")

  // Estado de fence por linha (tolerância (a)): só removemos um ```/~~~
  // adjacente quando ele é o abridor real do bloco — um fechamento de fence
  // de outro trecho (ex.: exemplo de código logo antes do contrato) não pode
  // ser confundido com abridor.
  const dentroFence: boolean[] = linhas.map(() => false)
  const abridorFence: number[] = linhas.map(() => -1)
  let fenceAberto: { indice: number; marcador: "```" | "~~~" } | null = null
  for (let i = 0; i < linhas.length; i += 1) {
    const marcador = marcadorFence(linhas[i] ?? "")
    if (fenceAberto && marcador === fenceAberto.marcador) {
      fenceAberto = null
      continue
    }
    if (!fenceAberto && marcador) {
      fenceAberto = { indice: i, marcador }
      continue
    }
    dentroFence[i] = fenceAberto !== null
    abridorFence[i] = fenceAberto ? fenceAberto.indice : -1
  }

  let tokenPresente = false
  let contrato: ContratoTarefaHelpDesk | null = null
  let indiceInicio = -1
  let indiceFim = -1

  for (let i = 0; i < linhas.length; i += 1) {
    const linha = (linhas[i] ?? "").trim()
    if (!REGEX_TOKEN_NO_INICIO.test(linha)) continue
    tokenPresente = true

    // Candidato = do fim do token até o resto da resposta; varredura
    // balanceada decide quantas linhas o JSON efetivamente ocupou
    // (tolerâncias (b) e (d)).
    let cauda = linha.slice(TAMANHO_TOKEN)
    for (let j = i + 1; j < linhas.length; j += 1) {
      cauda += `\n${linhas[j] ?? ""}`
    }

    const localizado = extrairContratoDaCauda(cauda)
    if (!localizado) continue

    contrato = localizado.contrato
    indiceInicio = i
    indiceFim = i + cauda.slice(0, localizado.fim).split("\n").length - 1
    break
  }

  if (contrato === null || indiceInicio === -1) {
    return { textoVisivel: sanitizarTextoVisivel(limpo), contrato: null, tokenPresente }
  }

  // Tolerância (a): remove o fence delimitador somente quando o bloco de
  // contrato é o conteúdo exclusivo entre o abridor e o fechamento (linhas
  // em branco são permitidas). Um fence com outro texto, ou um fechamento de
  // fence de outro trecho logo antes da linha de contrato, não é removido.
  if (dentroFence[indiceInicio]) {
    const indiceAbridor = abridorFence[indiceInicio] ?? -1
    if (indiceAbridor >= 0) {
      const marcadorAbridor = marcadorFence(linhas[indiceAbridor] ?? "")
      let conteudoAntes = false
      for (let b = indiceAbridor + 1; b < indiceInicio; b += 1) {
        if ((linhas[b] ?? "").trim() !== "") {
          conteudoAntes = true
          break
        }
      }
      let fechamentoEncontrado = false
      let k = indiceFim + 1
      if (!conteudoAntes) {
        for (; k < linhas.length; k += 1) {
          const linhaK = linhas[k] ?? ""
          const marcadorK = marcadorFence(linhaK)
          if (marcadorK) {
            fechamentoEncontrado = marcadorK === marcadorAbridor
            break
          }
          if (linhaK.trim() !== "") break
        }
        if (k === linhas.length) fechamentoEncontrado = true
      }
      if (fechamentoEncontrado) {
        indiceInicio = indiceAbridor
        indiceFim = k <= indiceFim ? indiceFim : k
      }
    }
  }

  const visivel = [...linhas.slice(0, indiceInicio), ...linhas.slice(indiceFim + 1)].join("\n")
  return { textoVisivel: sanitizarTextoVisivel(visivel), contrato, tokenPresente: true }
}

/**
 * Confirmação exibida ao usuário quando a tarefa draft foi criada a partir do
 * bloco de contrato (mesma forma usada por `confirmarTarefa`).
 *
 * Assinatura aditiva (subtarefa 4 — task helpdesk-contrato-garantias): o
 * `sufixo` opcional permite explicitar ao usuário a origem do registro (ex.:
 * `SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE` no fallback sem perda). Sem
 * sufixo, o texto retornado é exatamente o canônico anterior — chamadas
 * existentes inalteradas.
 */
export function textoConfirmacaoTarefa(
  tarefa: { id: number; externalId: string; status: string },
  sufixo?: string,
): string {
  const base = `Solicitação registrada como tarefa draft ${tarefa.externalId} (id ${tarefa.id}). Estado atual: ${tarefa.status}.`
  const extra = (typeof sufixo === "string" ? sufixo : "").trim()
  return extra ? `${base} ${extra}` : base
}

/**
 * Sufixo de confirmação usado pelo fallback sem perda (subtarefa 4): a tarefa
 * draft foi criada pelo sistema a partir da solicitação do usuário, sem
 * contrato `criar_tarefa` emitido pelo agente. Diferencia visualmente o
 * registro automático do registro originado do contrato do agente.
 */
export const SUFIXO_TAREFA_REGISTRADA_AUTOMATICAMENTE = "(registrada automaticamente)"

/**
 * Título do fallback sem perda (subtarefa 4): a PRIMEIRA FRASE da solicitação
 * do usuário (`pergunta`), cortada em `.`, `!`, `?` ou nova linha, com espaços
 * colapsados e teto de 100 characters. O teto é aplicado por code point
 * (nunca parte um par substituto — sem mojibake; a gravação já é utf8mb4 pelo
 * service). Pergunta vazia → primeiros 100 chars do `textoVisivel` (colapsados
 * e com o mesmo teto seguro — a solicitação nunca fica sem título).
 */
function limitar100CodePoints(texto: string): string {
  let titulo = ""
  for (const codePoint of texto) {
    if ((titulo + codePoint).length > 100) break
    titulo += codePoint
  }
  return titulo.trim()
}

export function tituloFallbackTarefa(pergunta: string, textoVisivel: string): string {
  const origemPergunta = (typeof pergunta === "string" ? pergunta : "").trim()
  const origemVisivel = (typeof textoVisivel === "string" ? textoVisivel : "").trim()
  const origem = origemPergunta || origemVisivel
  if (!origem) return ""
  if (!origemPergunta) {
    // Pergunta vazia: primeiros 100 chars do texto visível (sem corte de
    // frase — é transcrição direta do que o usuário verá).
    return limitar100CodePoints(origem.replace(/\s+/g, " ").trim())
  }
  // Corte na primeira fronteira de frase: nova linha, `!`, `?` ou `.` seguido
  // de espaço/fim (pontos internos a palavras, como "www.exemplo.br", não
  // cortam; ".com " no fim de domínio seguido de espaço é ambígua e corta —
  // aceitável: o título é heurístico e a descrição carrega o texto integral).
  const primeiraFrase = origemPergunta.split(/[\n!?]|\.(?=\s|$)/)[0]?.trim() || origemPergunta
  return limitar100CodePoints(primeiraFrase.replace(/\s+/g, " ").trim())
}

/**
 * Sufixo persistido no final da resposta do agente quando um contrato válido
 * (`criar_tarefa`) foi emitido, mas a criação da tarefa draft FALHOU (qualquer
 * motivo: agente não vinculado ao projeto, projeto inativo, Gerente de
 * Agentes indisponível, erro do motor). Sem ele, a perda da solicitação só
 * apareceria no log do container — aqui o usuário recebe um sinal explícito.
 * Anexado APÓS o texto visível (e após a prefixo de reprocessamento, quando
 * aplicável), de modo que a guarda de idempotência por prefixo (texto visível
 * puro) continua reconhecendo a mensagem como já persistida.
 */
export const TEXTO_FALHA_TAREFA_DRAFT =
  "Não foi possível registrar a solicitação como tarefa; o atendimento humano foi acionado."

/**
 * Motivo canônico do evento `helpdesk.tarefa_draft_falhou` quando o contrato
 * `criar_tarefa` é válido, mas o projeto gerenciado não está cadastrado em
 * `projetos_captados` (falha de `criarTarefaDraft` antes de chegar ao Gerente
 * de Agentes). Mantido aqui para que o payload do evento e o WARN do log
 * usem a MESMA frase canônica.
 */
export const MOTIVO_TAREFA_DRAFT_PROJETO_NAO_CADASTRADO = "projeto não cadastrado em projetos_captados"

/**
 * Confirmação exibida quando a tarefa draft equivalente JÁ existia e foi
 * reutilizada pela guarda anti-duplicidade (subtarefa 2): nada foi criado —
 * o contrato satisfaz uma tarefa pré-existente.
 */
export function textoReutilizacaoTarefa(tarefa: { id: number; externalId: string }): string {
  return `Já existe uma tarefa draft equivalente (${tarefa.externalId}, id ${tarefa.id}) — nenhuma tarefa nova foi criada.`
}

/**
 * Normalização do título para comparação na guarda anti-duplicidade de
 * tarefa draft (subtarefa 2): trim + lower + colapso de espaços internos.
 * Documentada como a única forma aceita para "mesmo título".
 */
export function normalizarTituloTarefa(titulo: string): string {
  return (typeof titulo === "string" ? titulo : "").trim().toLowerCase().replace(/\s+/g, " ")
}
