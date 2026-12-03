/**
 * Motivos de retenção do bloco (GF10, lado API) — espelho fiel de
 * `motor-v3/src/deploy/DeployDrainPolicy.ts` (tabela `MOTIVO_BLOCO_ROTULOS` e
 * a política pura `evaluateBlockDrain`) no padrão já consolidado de
 * `api/generation-telegram-notifier.ts`: motor-v3 é um pacote ESM autocontido
 * (rootDir próprio) e a API NestJS não importa o código-fonte dele; a
 * duplicação é deliberada e a paridade é travada por teste
 * (`api/__tests__/deploy-bloco-paridade.spec.ts` compara a tabela e a decisão
 * sobre os mesmos fixtures).
 *
 * Contrato (§5/§9 GF10, doc FUNCIONALIDADE-ENTIDADE-E-DEPLOY-POR-BLOCO.md):
 * um bloco só pode ter deploy autorizado quando TODAS as tarefas vinculadas
 * estão em terminal elegível ('completed' | 'verified'; 'cancelled' é
 * excluído do conjunto), `sync_state = 'ok'` e `last_synced_base_sha` coincide
 * com o HEAD atual da base. A recusa do toggle da API lista os motivos
 * canônicos abaixo; a retenção do motor (`aguardando_bloco`) é a guarda final.
 *
 * Única divergência deliberada e documentada (fail-closed na escrita): quando
 * o HEAD da base NÃO pôde ser lido (git/repósitorio indisponíveis), o motor —
 * que reavalia a cada dreno — trata como `base_dessincronizada`, e a API
 * recusa o toggle com o motivo próprio `base_head_indisponivel`, para que o
 * humano veja que é indisponibilidade temporária de leitura e não divergência
 * real (pode reautorizar em minutos).
 */

/** Chave da flag de rollout das features no `motor_configuracoes` (espelho de `MOTOR_FEATURES_ENABLED_FLAG` em motor-v3/src/features/feature-provision.ts). */
export const MOTOR_FEATURES_ENABLED_FLAG = 'MOTOR_FEATURES_ENABLED'

/** Motivos canônicos de retenção do bloco — espelho exato de `MotivoBloco` no motor. */
export type MotivoBloco =
  | 'autorizacao_pendente'
  | 'bloco_incompleto'
  | 'sync_conflict'
  | 'base_dessincronizada'

/**
 * Espelho fiel de `MOTIVO_BLOCO_ROTULOS` (motor-v3/src/deploy/DeployDrainPolicy.ts).
 * Qualquer mudança no original DEVE ser replicada aqui — o teste de paridade
 * falha se as tabelas divergirem.
 */
export const MOTIVO_BLOCO_ROTULOS: Record<MotivoBloco, string> = {
  autorizacao_pendente: 'Autorização de deploy do bloco ainda não concedida',
  bloco_incompleto: 'Há tarefas do bloco ainda não concluídas/verificadas',
  sync_conflict: 'Funcionalidade em conflito de sincronização com a base',
  base_dessincronizada: 'Última varredura divergente do HEAD atual da base',
}

/** Motivo extra da API (fail-closed na autorização); nunca aparece na tabela do motor. */
export const MOTIVO_BASE_HEAD_INDISPONIVEL = 'base_head_indisponivel'
export const ROTULO_BASE_HEAD_INDISPONIVEL =
  'Não foi possível ler o HEAD atual da base (git indisponível) — autorização recusada em fail-closed; tente novamente em instantes'

export type MotivoRecusaAutorizacao = MotivoBloco | typeof MOTIVO_BASE_HEAD_INDISPONIVEL

/** Rótulo legível de qualquer motivo de recusa (4 canônicos do motor + o extra da API). */
export function rotuloMotivoRecusa(motivo: MotivoRecusaAutorizacao): string {
  return motivo === MOTIVO_BASE_HEAD_INDISPONIVEL
    ? ROTULO_BASE_HEAD_INDISPONIVEL
    : MOTIVO_BLOCO_ROTULOS[motivo]
}

/** Mensagem objetiva do 400 do toggle: cada motivo no formato `código — rótulo`, na ordem canônica. */
export function montarMensagemRecusaAutorizacao(motivos: readonly MotivoRecusaAutorizacao[]): string {
  return `Autorização de deploy recusada: ${motivos.map((m) => `${m} — ${rotuloMotivoRecusa(m)}`).join('; ')}`
}

/** Fatos da funcionalidade necessários para a decisão (espelho de `BlocoFuncionalidadeFatos`, sem a flag de autorização). */
export interface FatosFuncionalidadeAutorizacao {
  /** 'em_andamento' | 'concluida' (§4/D12). */
  status: string
  /** 'ok' | 'conflict' (§4/D12). */
  syncState: string
  /** SHA da base na última varredura bem-sucedida; NULL = nunca sincronizou. */
  lastSyncedBaseSha: string | null
}

/** Fato de uma tarefa do bloco (campo `terminal_status` de task_runtime_facts). */
export interface FatosTarefaAutorizacao {
  /** 'completed' | 'cancelled' | ... ; NULL quando a tarefa não é terminal. */
  terminalStatus: string | null
}

/** Entrada da decisão pura de autorização do bloco. */
export interface FatosAutorizacaoBloco {
  funcionalidade: FatosFuncionalidadeAutorizacao
  /** Todas as tarefas vinculadas à funcionalidade (inclui não terminais). */
  tarefas: readonly FatosTarefaAutorizacao[]
  /** HEAD atual da base; NULL = git indisponível (fail-closed próprio da API). */
  baseHead: string | null
}

/** Saída da decisão pura de autorização. */
export interface DecisaoAutorizacaoBloco {
  permitido: boolean
  motivos: MotivoRecusaAutorizacao[]
}

const FUNCIONALIDADE_STATUS_CONCLUIDA = 'concluida'
const TAREFA_TERMINAL_EXCLUIDA = 'cancelled'
const TAREFAS_ELEGIVEIS = new Set(['completed', 'verified'])

/**
 * Espelho da política `evaluateBlockDrain` aplicado à autorização (GF10).
 * Chamado com o estado ANTES do flip: como a ação é autorizar, o motivo
 * `autorizacao_pendente` é estruturalmente impossível neste caminho (a flag
 * está sendo concedida agora) — a tabela o espelha mesmo assim para paridade.
 *
 * Regras (mesmas do motor, §5):
 * - funcionalidade 'concluida' → permitir (não segurar anomalia para sempre);
 * - retém com múltiplos motivos simultâneos, em ordem canônica:
 *   1. alguma tarefa não-'cancelled' fora de {'completed','verified'} → `bloco_incompleto`;
 *   2. `syncState ≠ 'ok'` → `sync_conflict`;
 *   3. `baseHead` NULL → `base_head_indisponivel` (divergência documentada:
 *      o motor maparia para `base_dessincronizada`);
 *   4. `lastSyncedBaseSha` NULL ou ≠ `baseHead` → `base_dessincronizada`.
 *
 * Função 100% pura: sem I/O, sem imports, não muta as entradas.
 */
export function avaliarAutorizacaoBloco(fatos: FatosAutorizacaoBloco): DecisaoAutorizacaoBloco {
  const funcionalidade = fatos.funcionalidade
  if (funcionalidade.status === FUNCIONALIDADE_STATUS_CONCLUIDA) {
    return { permitido: true, motivos: [] }
  }

  const motivos: MotivoRecusaAutorizacao[] = []

  const restantes = fatos.tarefas.filter((tarefa) => tarefa.terminalStatus !== TAREFA_TERMINAL_EXCLUIDA)
  if (restantes.some((tarefa) => !TAREFAS_ELEGIVEIS.has(tarefa.terminalStatus ?? ''))) {
    motivos.push('bloco_incompleto')
  }

  if (funcionalidade.syncState !== 'ok') motivos.push('sync_conflict')

  if (fatos.baseHead === null) {
    motivos.push(MOTIVO_BASE_HEAD_INDISPONIVEL)
  } else if (
    funcionalidade.lastSyncedBaseSha === null ||
    funcionalidade.lastSyncedBaseSha !== fatos.baseHead
  ) {
    motivos.push('base_dessincronizada')
  }

  if (motivos.length > 0) return { permitido: false, motivos }
  return { permitido: true, motivos: [] }
}

/**
 * Espelho de `parseFlag` (motor-v3/src/governance/RolloutPolicy.ts): ausência,
 * valor vazio ou inválido = desligado. Somente os tokens afirmativos ligam.
 */
export function parseFlagMotor(valor: unknown): boolean {
  return ['1', 'true', 'on', 'yes', 'sim'].includes(String(valor ?? '').trim().toLowerCase())
}
