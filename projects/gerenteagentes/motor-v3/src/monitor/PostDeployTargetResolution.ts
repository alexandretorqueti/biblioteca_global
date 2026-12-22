/**
 * Alvo efetivo de banco do runtime para a verificação pós-deploy
 * (tarefa cadastro-banco-projeto-canonical-1, subtarefa 6).
 *
 * Morte do falso-consistente (investigação 2026-12-22,
 * memory/2026-12-22-investigacao-posdeploy.md): a verificação 550 confirmou
 * `prestadores` em `projeto_6241` LOCAL (convenção) enquanto o CRUD consulta
 * o banco EXTERNO cadastrado em `core.projetos.db_*` (`bdportalemp`). O
 * verificador deve conferir tabelas/efeitos NO destino que o runtime usa —
 * resolvido pelo MESMO ponto canônico da subtarefa 5
 * (`deploy/ProjectDbResolution`, espelho da ProjectDbFactory) — nunca por
 * suposição.
 *
 * Este módulo é PURO (sem pool, sem I/O): a leitura do cadastro pertence ao
 * PostDeployVerifier; aqui vivem a classificação, a seção de prompt, o gate
 * do veredito CONSISTENTE e a sanitização de credenciais — todos testáveis
 * isoladamente.
 */

import { classificarCadastroDbProjeto, databasePorConvencao } from '../deploy/ProjectDbResolution.js'
import type { RowBrutoCadastroDb } from '../deploy/ProjectDbResolution.js'
import type { PostDeployVerdict } from './PostDeployVerdictParser.js'

/**
 * Alvo efetivo resolvido para um grupo de tarefas do batch (mesmo projeto de
 * plataforma). `rotulo` é exibível SEMPRE sem credenciais (host/porta/database
 * ou motivo) — nunca user, senha ou string de conexão.
 */
export type AlvoEfetivoPosDeploy =
  | { tipo: 'externo'; taskIds: string[]; rotulo: string; host: string; port: number; database: string }
  | { tipo: 'gerenciado'; taskIds: string[]; rotulo: string; database: string; host: string; porta: number; avisoCoreIlegivel?: boolean }
  | { tipo: 'incompleto'; taskIds: string[]; rotulo: string; camposAusentes: string[] }
  | { tipo: 'nao-resolvido'; taskIds: string[]; rotulo: string; motivo: string }

/**
 * Classifica o alvo efetivo de banco de um projeto a partir da linha de
 * cadastro lida de `core.projetos` (mesmas regras da ProjectDbFactory via
 * `classificarCadastroDbProjeto` — ponto único da subtarefa 5).
 *
 * - Sem mapeamento (`plataforma_projeto_id` nulo) ⇒ `nao-resolvido`: não há
 *   como derivar o destino; o prompt orienta conferir via diagnósticos, e o
 *   veredito não pode atestar banco.
 * - `core` ilegivel ⇒ `gerenciado` por convenção COM aviso (mesma decisão de
 *   ambiente da TestGateService — sem mapeamento de core não se trava a
 *   auditoria; o aviso é visível no prompt/evento, nunca silencioso).
 * - Cadastro completo ⇒ `externo` (host/porta/database do cadastro; a
 *   convenção `projeto_<id>` é PROIBIDA como prova de consistência).
 * - Cadastro parcial ⇒ `incompleto` (falha visível; NUNCA fallback para a
 *   convenção).
 * - Sem cadastro ⇒ `gerenciado` pela convenção (destino correto nesse caso).
 */
export function classificarAlvoEfetivo(input: {
  plataformaProjetoId: number | null
  rowCadastro: RowBrutoCadastroDb | undefined
  coreIlegivel?: boolean
  hostLocal: string
  portaLocal: number
  taskIds: string[]
}): AlvoEfetivoPosDeploy {
  const { plataformaProjetoId, rowCadastro, coreIlegivel, hostLocal, portaLocal, taskIds } = input

  if (plataformaProjetoId === null) {
    return {
      tipo: 'nao-resolvido',
      taskIds,
      rotulo: 'alvo não resolvido (sem mapeamento plataforma_projeto_id em projetos_captados)',
      motivo: 'sem mapeamento plataforma_projeto_id em projetos_captados',
    }
  }

  if (coreIlegivel) {
    const database = databasePorConvencao(plataformaProjetoId)
    return {
      tipo: 'gerenciado',
      taskIds,
      database,
      host: hostLocal,
      porta: portaLocal,
      avisoCoreIlegivel: true,
      rotulo: `GERENCIADO ${hostLocal}:${portaLocal}/${database} (aviso: cadastro em core.projetos ilegível — convenção usada por falta de acesso, NÃO por ausência de cadastro)`,
    }
  }

  const alvo = classificarCadastroDbProjeto(rowCadastro)
  if (alvo.tipo === 'externo') {
    return {
      tipo: 'externo',
      taskIds,
      host: alvo.host,
      port: alvo.port,
      database: alvo.database,
      rotulo: `EXTERNO ${alvo.host}:${alvo.port}/${alvo.database} (cadastrado em core.projetos.db_*)`,
    }
  }
  if (alvo.tipo === 'incompleto') {
    return {
      tipo: 'incompleto',
      taskIds,
      camposAusentes: [...alvo.camposAusentes],
      rotulo: `CADASTRO INCOMPLETO em core.projetos (campos ausentes: ${alvo.camposAusentes.join(', ')})`,
    }
  }
  const database = databasePorConvencao(plataformaProjetoId)
  return {
    tipo: 'gerenciado',
    taskIds,
    database,
    host: hostLocal,
    porta: portaLocal,
    rotulo: `GERENCIADO ${hostLocal}:${portaLocal}/${database} (sem cadastro em core.projetos — a convenção é o alvo efetivo)`,
  }
}

/**
 * Seção autoritativa do prompt do monitor com os alvos resolvidos por tarefa.
 * Renderizada pelo PostDeployPromptResolver via marcador
 * `**ALVOSBANCOPROJETO**` e ACRESCIDA ao texto final quando o template não
 * contém o marcador (mesmo padrão do `postDeployProtocolGuard`: o alvo
 * resolvido precisa chegar ao monitor independentemente de template DB
 * atrasado). Nunca contém credenciais.
 */
export function montarSecaoAlvosPosDeploy(alvos: AlvoEfetivoPosDeploy[]): string {
  if (alvos.length === 0) return ''
  const linhas = [
    '## Alvos de banco efetivos (resolvidos pelo cadastro core.projetos — fonte única de verdade)',
    '',
    'O banco que o sistema em produção REALMENTE consulta (CRUD/runtime) por tarefa deste batch:',
    '',
    ...alvos.map(alvo => {
      const tarefas = alvo.taskIds.join(', ')
      if (alvo.tipo === 'externo') {
        return `- ${tarefas}: ${alvo.rotulo}. **Proibido** usar o banco por convenção \`projeto_<id>\` como prova de consistência: ele NÃO é o banco do runtime.`
      }
      if (alvo.tipo === 'gerenciado') {
        return `- ${tarefas}: ${alvo.rotulo}.`
      }
      if (alvo.tipo === 'incompleto') {
        return `- ${tarefas}: ${alvo.rotulo}. O destino efetivo não pôde ser resolvido — CONSISTENTE NÃO é admissível para esta tarefa.`
      }
      return `- ${tarefas}: ${alvo.rotulo}. Confira os efeitos via diagnósticos do deploy; não presuma \`projeto_<id>\`.`
    }),
    '',
    '### Regras de verificação (obrigatórias)',
    '1. Confirme tabelas/efeitos deste deploy NO alvo resolvido indicado acima — é nele que o runtime consulta.',
    '2. CONSISTENTE só é permitido com os efeitos confirmados no alvo resolvido; cada evidência DEVE citar o alvo conferido (host e/ou database).',
    '3. Evidências citam somente host, porta e database. NUNCA inclua credenciais (senha, usuário, string de conexão, chaves) na resposta.',
  ]
  return linhas.join('\n')
}

/**
 * Texto do veredito sob a ótica do gate: resposta bruta + campos de finding
 * (é onde o monitor cita os alvos conferidos).
 */
export function textoDoVeredito(verdict: Pick<PostDeployVerdict, 'raw' | 'findings'>): string {
  const findings = verdict.findings
    .map(f => `${f.description}\n${f.evidence}`)
    .join('\n')
  return `${verdict.raw}\n${findings}`
}

/**
 * Gate determinístico do veredito CONSISTENTE (morte do falso-consistente):
 * - tarefa com cadastro INCOMPLETO: CONSISTENTE nunca é admissível (o destino
 *   efetivo não foi resolvido — conferir é impossível por definição);
 * - tarefa com banco EXTERNO: a resposta precisa citar o database resolvido
 * (prova de que a sondagem ocorreu no destino do runtime). Efeitos citados
 *   apenas no lugar errado (ex.: convenção projeto_<id>) não sustentam
 *   CONSISTENTE.
 * - Alvos gerenciados/não resolvidos não impõem citação (comportamento
 *   legado preservado: no gerenciado, a convenção É o destino correto).
 */
export function gateConsistenteContraAlvos(
  resposta: string,
  alvos: AlvoEfetivoPosDeploy[],
): { ok: true } | { ok: false; reasonCode: 'postdeploy_alvo_banco_incompleto' | 'postdeploy_consistente_sem_prova_no_alvo'; motivos: string[] } {
  const motivos: string[] = []
  const respostaLower = resposta.toLowerCase()

  for (const alvo of alvos) {
    if (alvo.tipo === 'incompleto') {
      motivos.push(
        `cadastro de banco incompleto (${alvo.camposAusentes.join(', ')}) — destino efetivo não resolvido; ` +
        'não há como atestar efeitos no banco do runtime',
      )
      continue
    }
    if (alvo.tipo === 'externo') {
      const citado = alvo.database.trim() !== '' && respostaLower.includes(alvo.database.toLowerCase())
      if (!citado) {
        motivos.push(
          `evidência não cita o banco EXTERNO resolvido ${alvo.host}:${alvo.port}/${alvo.database} ` +
          '(sondagem pode ter ocorrido em outro destino — mesmo modo de falha do falso-consistente 2026-12-22)',
        )
      }
    }
  }

  if (motivos.length === 0) return { ok: true }
  const reasonCode = alvos.some(a => a.tipo === 'incompleto')
    ? 'postdeploy_alvo_banco_incompleto'
    : 'postdeploy_consistente_sem_prova_no_alvo'
  return { ok: false, reasonCode, motivos }
}

/**
 * Backstop de credenciais na evidência do monitor. O prompt proíbe
 * credenciais; isto garante que elas nunca SEJAM persistidas (verdict_json,
 * tarefas corretivas, eventos, chat) mesmo se o modelo desobedecer. Cobre:
 * userinfo em URLs de conexão (`://user:senha@`), atribuições
 * `password|passwd|pwd|senha|secret|token|credencial = : "…"` e a forma CLI
 * do MySQL (`-p<senha>` / `--password <senha>`). Conservador: não toca em
 * texto sem esses padrões.
 */
export function removerCredenciaisDeTexto(texto: string): string {
  if (!texto) return texto
  let out = texto
  // mysql://user:***@host/db → mysql://***@host/db (userinfo inteiro)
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
  // --password=<val> / --password <val>
  out = out.replace(/(--(?:password|pass|pwd))(?:\s*=\s*|\s+)(\S+)/gi, '$1=***')
  // -p<val> (short flag do mysql; -p sozinho, -port e palavras puramente
  // alfabéticas não casam — senha real de CLI quase sempre tem dígito/símbolo,
  // o compromisso evita corromper evidência legítima tipo `-pprojeto`)
  out = out.replace(/(^|\s)-p(?=[^*\s])([A-Za-z0-9+/=_-]{2,})/g, (m, pre: string, val: string) =>
    /[0-9+/=_-]/.test(val) ? `${pre}-p***` : m,
  )
  return out
}

/** Copia sanitizada do veredito — todo texto do modelo que sai para
 * persistência/eventos/chat passa por aqui ANTES de qualquer aplicação. */
export function sanitizarVereditoPostDeploy(verdict: PostDeployVerdict): PostDeployVerdict {
  return {
    ...verdict,
    raw: removerCredenciaisDeTexto(verdict.raw),
    findings: verdict.findings.map(f => ({
      ...f,
      description: removerCredenciaisDeTexto(f.description),
      evidence: removerCredenciaisDeTexto(f.evidence),
    })),
  }
}

/** Rótulo de alvo para eventos/logs (sem credenciais por construção). */
export function rotuloAlvoParaEvento(alvo: AlvoEfetivoPosDeploy): Record<string, unknown> {
  return {
    tipo: alvo.tipo,
    tarefas: alvo.taskIds,
    rotulo: alvo.rotulo,
  }
}
