/**
 * Motivo estruturado da verificação pós-deploy (tela de verificação pós-deploy,
 * task-p2-1380, subtarefa 1) — lado API.
 *
 * Hoje o detalhe (`GET motor-v3/verificacoes-pos-deploy/:id`) mostra
 * status `failed`/`inconclusive` sem dizer POR QUE falhou (a causa vive
 * espalhada em três lugares persistidos). Este módulo deriva um
 * `motivo = {codigo, descricao, fonte, detalhes}` determinístico, com
 * prioridade fixa:
 *
 *   1. `evento` — linhas de `tarefa_eventos` gravadas por
 *      `PostDeployVerifier.safeRecord(batchId, evento, payload)` sob a chave
 *      `batch:<batchId>` (`postdeploy_physical_wall`,
 *      `postdeploy_inconclusive_empty_raw`,
 *      `postdeploy_manual_verification_required`,
 *      `postdeploy_verification_finished`, `postdeploy_prelog_failure`);
 *   2. `verdict_json` — o próprio veredito persistido (`{wall:true,
 *      signature}`, `parseable:false`, shape `MANUAL`, `INCONCLUSIVO` com
 *      findings/raw);
 *   3. `operation_log` — última linha `phase='failed'` de
 *      `motor_operation_log` vinculada ao lote (reason_code/result_json).
 *
 * Nenhuma fonte ⇒ `null` (fallback explícito na UI; nunca inventa motivo).
 *
 * O módulo é PURO (sem pool, sem I/O), no padrão "espelho fiel" já usado em
 * `api/deploy-bloco-motivos.ts`: a API NestJS NÃO importa motor-v3 em runtime
 * (pacote ESM autocontido); `removerCredenciaisDeTexto` é cópia deliberada de
 * `motor-v3/src/monitor/PostDeployTargetResolution.ts` (backstop
 * `sanitizarVereditoPostDeploy`) e a paridade é travada por teste no spec
 * `gerenteagentes.service.verificacoes-pos-deploy.spec.ts`.
 */

/** Fonte persistida de onde o motivo foi derivado (ordem = prioridade). */
export type FonteMotivoVerificacao = 'evento' | 'verdict_json' | 'operation_log';

export interface MotivoVerificacaoPosDeploy {
  codigo: string;
  descricao: string;
  fonte: FonteMotivoVerificacao;
  detalhes: Record<string, unknown> | null;
}

/**
 * Estado PROPAGADO de consistência (tarefa revisão-da-incongruente, subtarefa 3).
 *
 * Quando a tarefa-origem de uma verificação INCONGRUENTE recebeu CONSISTENTE
 * propagado pela cadeia de correções (registro em
 * `motor_postdeploy_propagacoes_consistencia`, migration 0149), a verificação
 * devolve este campo ADITIVO. O veredito persistido NÃO muda: `status` e
 * `verdict_json` continuam INCONGRUENTE (histórico/auditoria).
 */
export interface ConsistenciaPropagada {
  /** external_id da tarefa corretiva cujo CONSISTENTE resolveu a origem. */
  por: string | null;
  /** batch_id da verificação que gerou a propagação (quando da corrente verificacao é o próprio, ou o lote propagador). */
  em: string | null;
  /** Cadeia de tarefas percorrida na propagação (do ancestral direto até a raiz). */
  cadeia: number[];
}

/**
 * Normaliza os campos propagados a partir de colunas cruas do SQL.
 * Devolve `null` quando nada foi propagado (ausência = comportamento antigo).
 */
export function montarConsistenciaPropagada(entrada: {
  propagadaPor?: unknown;
  em?: unknown;
  cadeia?: unknown;
}): ConsistenciaPropagada | null {
  const texto = (v: unknown): string | null => {
    if (v === null || v === undefined) return null;
    const s = String(v).trim();
    return s === '' ? null : s;
  };
  const por = texto(entrada.propagadaPor);
  const em = texto(entrada.em);
  const cadeiaBruta = Array.isArray(entrada.cadeia) ? entrada.cadeia : [];
  const cadeia = cadeiaBruta
    .map((item) => Number(item))
    .filter((n) => Number.isFinite(n))
  if (por === null && em === null && cadeia.length === 0) return null;
  return { por, em, cadeia };
}

/** Catálogo estável de códigos (a UI pode mapear por codigo). */
export const MOTIVO_CODIGOS = {
  paredeFisica: 'parede_fisica_verificacao',
  inconclusivoSemResposta: 'inconclusivo_sem_resposta',
  vereditoNaoParseavel: 'veredito_nao_parseavel',
  verificacaoManual: 'verificacao_manual',
  verificacaoFalhou: 'verificacao_falhou',
  vereditoInconclusivo: 'veredito_inconclusivo',
  vereditoInvalido: 'veredito_invalido',
  falhaOperacional: 'falha_operacional_verificacao',
  verificacaoTravada: 'verificacao_travada',
  /** R5 (subtarefa 4): limbo pending+parede+retries esgotados terminalizado — aguardando humano. */
  limboParedeAwaitingHuman: 'limbo_parede_aguardando_humano',
} as const;

/** Status do ENUM que recebem `motivo` (demais status ⇒ null). */
const STATUS_COM_MOTIVO = new Set(['failed', 'inconclusive', 'awaiting_human']);

/**
 * Backstop de credenciais — CÓPIA FIEL de `removerCredenciaisDeTexto`
 * (`motor-v3/src/monitor/PostDeployTargetResolution.ts`), usado por
 * `sanitizarVereditoPostDeploy`. Todo texto derivado de resposta de modelo
 * (findings/raw/erro do worker) passa por aqui antes de sair na resposta HTTP.
 */
export function removerCredenciaisDeTexto(texto: string): string {
  if (!texto) return texto
  let out = texto
  // mysql://user:senha@host/db → mysql://***@host/db (userinfo inteiro)
  out = out.replace(/(\/\/)[^\s/@]+:[^\s@/]+(@)/g, '$1***$2')
  // chave: valor (password/senha/token/secret/credencial — `(?:_\w+)?` aceita
  // sufixos de coluna compostos, ex. `db_password_criptografado`, sem casar
  // palavras como "secretaria")
  out = out.replace(
    /(\b(?:db_)?(?:password|passwd|pwd|senha|secret|token|credencial)(?:_\w+)?\b(\s*[:=]\s*))(["'])(.*?)\3/gi,
    (_m, key: string, _sep: string, q: string) => `${key}${q}***${q}`,
  )
  out = out.replace(
    /(\b(?:db_)?(?:password|passwd|pwd|senha|secret|token|credencial)(?:_\w+)?\b\s*[:=]\s*)([^\s,;}'"\]]+)/gi,
    '$1***',
  )
  // --password=<val> / --password ***
  out = out.replace(/(--(?:password|pass|pwd))(?:\s*=\s*|\s+)(\S+)/gi, '$1=***')
  // -p<val> (short flag do mysql; -p sozinho, -port e palavras puramente
  // alfabéticas não casam — senha real de CLI quase sempre tem dígito/símbolo,
  // o compromisso evita corromper evidência legítima tipo `-pprojeto`)
  out = out.replace(/(^|\s)-p(?=[^*\s])([A-Za-z0-9+/=_-]{2,})/g, (m, pre: string, val: string) =>
    /[0-9+/=_-]/.test(val) ? `${pre}-p***` : m,
  )
  return out
}

/** Sanitiza + limita tamanho de qualquer string que vá para o motivo. */
function limparTexto(valor: unknown, max = 600): string | null {
  if (typeof valor !== 'string') return null
  const cru = valor.trim()
  if (cru === '') return null
  const limpo = removerCredenciaisDeTexto(cru)
  return limpo.length > max ? `${limpo.slice(0, max)}…` : limpo
}

/** Cópia sanitizada e limitada de estruturas aninhadas (payloads/verdict). */
function sanitizarDetalhes(valor: unknown, profundidade = 0): unknown {
  if (valor === null || valor === undefined) return null
  if (typeof valor === 'string') return limparTexto(valor, 600)
  if (typeof valor === 'number' || typeof valor === 'boolean') return valor
  if (profundidade >= 3) return null
  if (Array.isArray(valor)) {
    return valor.slice(0, 20).map((item) => sanitizarDetalhes(item, profundidade + 1))
  }
  if (typeof valor === 'object') {
    const saida: Record<string, unknown> = {}
    for (const [chave, item] of Object.entries(valor as Record<string, unknown>).slice(0, 30)) {
      saida[chave] = sanitizarDetalhes(item, profundidade + 1)
    }
    return saida
  }
  return null
}

/** payload de `tarefa_eventos` chega como objeto (JSON) ou string — tolera ambos. */
function comoObjeto(valor: unknown): Record<string, unknown> {
  if (valor !== null && typeof valor === 'object' && !Array.isArray(valor)) {
    return valor as Record<string, unknown>
  }
  if (typeof valor === 'string' && valor.trim() !== '') {
    try {
      const parsed = JSON.parse(valor) as unknown
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      /* payload não-JSON: ignora (nunca derruba a rota) */
    }
  }
  return {}
}

export interface EventoPosDeploy {
  evento?: unknown
  payload?: unknown
  created_at?: unknown
}

/**
 * Eventos que descrevem motivo, em ordem de prioridade quando há mais de um na
 * mesma verificação (ex.: `postdeploy_verification_finished` é gravado ANTES da
 * parede física; o mais específico vence).
 */
const EVENTOS_PRIORIDADE = [
  'postdeploy_physical_wall',
  'postdeploy_inconclusive_empty_raw',
  'postdeploy_inconclusive_no_raw',
  'postdeploy_verification_run_empty_blocked',
  'postdeploy_manual_verification_required',
  'postdeploy_verification_failed',
  'postdeploy_verification_finished',
  'postdeploy_prelog_failure',
  'postdeploy_running_stale_terminal',
  'postdeploy_wall_limbo_awaiting_human',
] as const

function motivoDeEvento(evento: string, payload: Record<string, unknown>): MotivoVerificacaoPosDeploy | null {
  switch (evento) {
    case 'postdeploy_physical_wall': {
      const assinatura = limparTexto(payload['signature'], 120)
      const rotulo = limparTexto(payload['label'], 200)
      const erro = limparTexto(payload['error'], 400)
      return {
        codigo: MOTIVO_CODIGOS.paredeFisica,
        descricao:
          `Verificação atingiu parede física do worker` +
          `${rotulo ? ` (${rotulo})` : assinatura ? ` (${assinatura})` : ''}` +
          ` — não é veredito do modelo${erro ? `: ${erro}` : '.'}`,
        fonte: 'evento',
        detalhes: sanitizarDetalhes({
          signature: assinatura,
          label: rotulo,
          error: erro,
          attempts: payload['attempts'] ?? null,
          model: payload['model'] ?? null,
        }) as Record<string, unknown>,
      }
    }
    case 'postdeploy_inconclusive_empty_raw':
    case 'postdeploy_inconclusive_no_raw':
    case 'postdeploy_verification_run_empty_blocked': {
      const erro = limparTexto(payload['error'], 400)
      return {
        codigo: MOTIVO_CODIGOS.inconclusivoSemResposta,
        descricao:
          'Verificação retornou INCONCLUSIVO com resposta vazia — parede física, não veredito do modelo' +
          `${erro ? `: ${erro}` : '.'}`,
        fonte: 'evento',
        detalhes: sanitizarDetalhes({
          error: erro,
          attempts: payload['attempts'] ?? null,
          model: payload['model'] ?? null,
          retryCount: payload['retryCount'] ?? null,
          blockReason: payload['blockReason'] ?? null,
        }) as Record<string, unknown>,
      }
    }
    case 'postdeploy_manual_verification_required': {
      const instrucao = limparTexto(payload['instruction'], 300)
      return {
        codigo: MOTIVO_CODIGOS.verificacaoManual,
        descricao:
          'Deploy manual: verificação humana obrigatória — sem evidência automática do motor' +
          `${instrucao ? ` (${instrucao})` : '.'}`,
        fonte: 'evento',
        detalhes: sanitizarDetalhes({ instruction: instrucao }) as Record<string, unknown>,
      }
    }
    case 'postdeploy_verification_finished':
    case 'postdeploy_verification_failed': {
      const erro = limparTexto(payload['error'], 400)
      const sucesso = payload['success']
      // Evento é gravado também em sucesso (consistent) — só descreve falha
      // quando houve erro ou success=false.
      if (erro === null && sucesso !== false) return null
      return {
        codigo: MOTIVO_CODIGOS.verificacaoFalhou,
        descricao: `Verificação pós-deploy falhou${erro ? `: ${erro}` : ' sem mensagem de erro do worker.'}`,
        fonte: 'evento',
        detalhes: sanitizarDetalhes({
          success: sucesso ?? null,
          attempts: payload['attempts'] ?? null,
          model: payload['model'] ?? null,
          error: erro,
        }) as Record<string, unknown>,
      }
    }
    case 'postdeploy_running_stale_terminal': {
      return {
        codigo: MOTIVO_CODIGOS.verificacaoTravada,
        descricao:
          'Verificação encerrada como travada (stale): execução running sem heartbeat e retries esgotados — inspeção humana.',
        fonte: 'evento',
        detalhes: sanitizarDetalhes(payload) as Record<string, unknown>,
      }
    }
    case 'postdeploy_wall_limbo_awaiting_human': {
      const assinatura = limparTexto(payload['signature'], 120)
      return {
        codigo: MOTIVO_CODIGOS.limboParedeAwaitingHuman,
        descricao:
          'Verificação saiu do limbo (pending com veredito de parede física e retries esgotados) — encerrada como awaiting_human: nenhuma reemissão automática (reabrir repetiria a mesma parede). Use "Refazer" para nova tentativa conscientemente.',
        fonte: 'evento',
        detalhes: sanitizarDetalhes({
          signature: assinatura,
          retryCount: payload['retryCount'] ?? null,
          maxRetries: payload['maxRetries'] ?? null,
          via: payload['via'] ?? null,
        }) as Record<string, unknown>,
      }
    }
    case 'postdeploy_prelog_failure': {
      const erro = limparTexto(payload['error'], 400)
      const estagio = limparTexto(payload['stage'], 120)
      return {
        codigo: MOTIVO_CODIGOS.falhaOperacional,
        descricao:
          `Verificação falhou antes do registro inicial${estagio ? ` (estágio ${estagio})` : ''}` +
          `${erro ? `: ${erro}` : '.'}`,
        fonte: 'evento',
        detalhes: sanitizarDetalhes(payload) as Record<string, unknown>,
      }
    }
    default:
      return null
  }
}

/** Motivo derivado do próprio `verdict_json` persistido (fonte 2). */
function motivoDoVerdict(
  verdict: Record<string, unknown> | null,
  verdictParseError: boolean,
  manual: boolean,
): MotivoVerificacaoPosDeploy | null {
  if (verdictParseError) {
    return {
      codigo: MOTIVO_CODIGOS.vereditoInvalido,
      descricao: 'verdict_json persistido não é um JSON válido — sem veredito do modelo para explicar a falha.',
      fonte: 'verdict_json',
      detalhes: { verdictParseError: true },
    }
  }
  if (verdict === null) return null

  if (verdict['wall'] === true) {
    const assinatura = limparTexto(verdict['signature'], 120)
    return {
      codigo: MOTIVO_CODIGOS.paredeFisica,
      descricao:
        `Verificação atingiu parede física do worker` +
        `${assinatura ? ` (${assinatura})` : ''} — não é veredito do modelo.`,
      fonte: 'verdict_json',
      detalhes: { wall: true, signature: assinatura },
    }
  }

  if (manual) {
    return {
      codigo: MOTIVO_CODIGOS.verificacaoManual,
      descricao: 'Deploy manual: verificação humana obrigatória — sem evidência automática do motor.',
      fonte: 'verdict_json',
      detalhes: { status: 'MANUAL', manualVerificationRequired: true },
    }
  }

  const status = typeof verdict['status'] === 'string' ? (verdict['status'] as string) : null
  const parseable = verdict['parseable']
  const raw = typeof verdict['raw'] === 'string' ? (verdict['raw'] as string) : '';
  const findings = Array.isArray(verdict['findings']) ? (verdict['findings'] as unknown[]) : []

  if (parseable === false || status === null) {
    const rawVazio = raw.trim() === ''
    const trecho = limparTexto(raw.slice(-300), 300)
    return {
      codigo: rawVazio ? MOTIVO_CODIGOS.inconclusivoSemResposta : MOTIVO_CODIGOS.vereditoNaoParseavel,
      descricao: rawVazio
        ? 'Verificação retornou INCONCLUSIVO com resposta vazia do modelo (raw vazio) — sem veredito.'
        : 'Resposta do modelo fora do contrato: não foi possível extrair o VEREDITO (parseable=false).',
      fonte: 'verdict_json',
      detalhes: sanitizarDetalhes({
        status,
        parseable: parseable ?? null,
        rawVazio,
        rawTrecho: trecho,
        findings,
      }) as Record<string, unknown>,
    }
  }

  const primeiroFinding = comoObjeto(findings[0])
  const descricaoFinding = limparTexto(primeiroFinding['description'], 300)

  if (status === 'INCONCLUSIVO') {
    return {
      codigo: MOTIVO_CODIGOS.vereditoInconclusivo,
      descricao:
        `Veredito INCONCLUSIVO do modelo${descricaoFinding ? `: ${descricaoFinding}` : ' sem findings detalhados.'}`,
      fonte: 'verdict_json',
      detalhes: sanitizarDetalhes({ status, parseable: true, findings }) as Record<string, unknown>,
    }
  }

  if (status === 'INCONGRUENTE') {
    return {
      codigo: MOTIVO_CODIGOS.verificacaoFalhou,
      descricao:
        `Veredito INCONGRUENTE do modelo${descricaoFinding ? `: ${descricaoFinding}` : ' — divergências apontadas no veredito.'}`,
      fonte: 'verdict_json',
      detalhes: sanitizarDetalhes({ status, parseable: true, findings }) as Record<string, unknown>,
    }
  }

  const reasonCode = limparTexto(verdict['reasonCode'], 120)
  return {
    codigo: MOTIVO_CODIGOS.falhaOperacional,
    descricao:
      `Falha operacional registrada no veredito${reasonCode ? ` (${reasonCode})` : ''}.`,
    fonte: 'verdict_json',
    detalhes: sanitizarDetalhes(verdict) as Record<string, unknown>,
  }
}

/** Motivo derivado da última linha `failed` do log operacional (fonte 3). */
function motivoDoOperationLog(linha: Record<string, unknown>): MotivoVerificacaoPosDeploy | null {
  const reasonCode = limparTexto(linha['reason_code'] ?? linha['reasonCode'], 120)
  const result = comoObjeto(linha['result_json'] ?? linha['resultJson'])
  const input = comoObjeto(linha['input_json'] ?? linha['inputJson'])
  const erro = limparTexto(result['error'], 400) ?? limparTexto(result['motivo'], 400) ?? limparTexto(input['error'], 400)
  if (reasonCode === null && erro === null) return null
  const parede = reasonCode === 'postdeploy_physical_wall'
  const verificacaoFalhou = reasonCode === 'postdeploy_verification_failed'
  return {
    codigo: parede
      ? MOTIVO_CODIGOS.paredeFisica
      : verificacaoFalhou
        ? MOTIVO_CODIGOS.verificacaoFalhou
        : MOTIVO_CODIGOS.falhaOperacional,
    descricao:
      (parede
        ? 'Verificação atingiu parede física do worker (log operacional)'
        : verificacaoFalhou
          ? 'Verificação pós-deploy falhou (log operacional)'
          : `Falha registrada no log operacional da verificação${reasonCode ? ` (${reasonCode})` : ''}`) +
      `${erro ? `: ${erro}` : '.'}`,
    fonte: 'operation_log',
    detalhes: sanitizarDetalhes({
      reasonCode,
      operationLogId: linha['id'] ?? null,
      createdAt: linha['created_at'] ?? linha['createdAt'] ?? null,
      error: erro,
      result,
      input,
    }) as Record<string, unknown>,
  }
}

export interface EntradaMotivoVerificacao {
  status: string
  verdict: Record<string, unknown> | null
  verdictParseError: boolean
  manual: boolean
  /** Linhas de `tarefa_eventos` do lote (`batch:<batchId>`), mais recentes primeiro. */
  eventos?: EventoPosDeploy[]
  /** Última linha `failed` de `motor_operation_log` vinculada ao lote. */
  operacaoLog?: Record<string, unknown> | null
}

/**
 * Deriva o motivo estruturado com prioridade determinística
 * evento → verdict_json → operation_log. `null` quando o status não é
 * failed/inconclusive ou quando nenhuma fonte persistida explica a falha.
 */
export function derivarMotivoVerificacao(entrada: EntradaMotivoVerificacao): MotivoVerificacaoPosDeploy | null {
  if (!STATUS_COM_MOTIVO.has(entrada.status)) return null

  // 1) eventos de `tarefa_eventos` (batch:<batchId>) — mais específico primeiro
  const eventos = entrada.eventos ?? []
  for (const nome of EVENTOS_PRIORIDADE) {
    const achado = eventos.find((e) => String(e.evento ?? '') === nome)
    if (!achado) continue
    const motivo = motivoDeEvento(nome, comoObjeto(achado.payload))
    if (motivo) return motivo
  }

  // 2) o próprio verdict_json persistido
  const doVerdict = motivoDoVerdict(entrada.verdict, entrada.verdictParseError, entrada.manual)
  if (doVerdict) return doVerdict

  // 3) última linha 'failed' do log operacional vinculada ao lote
  if (entrada.operacaoLog) {
    const doLog = motivoDoOperationLog(entrada.operacaoLog)
    if (doLog) return doLog
  }

  return null
}
