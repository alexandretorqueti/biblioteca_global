/**
 * Calibração da revisão de PLANO (funcionalidade 9 — revisao-de-plano-analista,
 * tarefa task-p2-1402 plano-review-4-auditoria-metricas, subtarefa 2499).
 *
 * Responde: *"a etapa de revisão de plano se paga?"* — agregados por período de
 * `task_plan_reviews` (migration 0153 + campos de auditoria da migration 0155):
 * totais por veredito (`identico`/`alterado`/`skip`/`rejeitado`) com percentuais,
 * duração média das sessões/execuções de revisão, distribuição dos tipos de
 * mudança extraídos de `diff_json.changeTypes` e quebra por modelo/provider.
 * Insumo para a decisão continuar / ajustar / mover o ganho para o prompt do analista.
 *
 * Segue o padrão PURO + paridade de `api/calibracao-revisao.ts`: zero imports
 * NestJS/DB/rede; SQL canônica exportada como template string; agregação em função
 * pura testável com fixture fixa. O chamador executa via `dbDoMotor()` (banco já
 * escopado por projeto — sem filtro de projeto na SQL) e trata tabela ausente
 * (pré-migration) devolvendo estrutura zerada sem 500.
 */

// ---------------------------------------------------------------------------
// Tipos públicos do contrato do endpoint/motor-detail
// ---------------------------------------------------------------------------

export type CalibracaoRevisaoPlanoVeredito = 'identico' | 'alterado' | 'skip' | 'rejeitado';

/** Espelho local de `PLAN_REVIEW_CHANGE_TYPES` (`motor-v3/src/review/planReviewDiff.ts`). */
export const CALIBRACAO_PLANO_TIPOS_MUDANCA = ['fusao', 'divisao', 'adicao', 'remocao', 'ajuste_escopo_criterio'] as const;
export type CalibracaoRevisaoPlanoTipoMudanca = (typeof CALIBRACAO_PLANO_TIPOS_MUDANCA)[number];

export interface CalibracaoRevisaoPlanoPeriodo {
  /** Janela resolvida: null quando a consulta cobre todo o histórico (sem filtros). */
  desde: string | null;
  ate: string | null;
}

export interface CalibracaoRevisaoPlanoTotais {
  totalRevisoes: number;
  identico: number;
  alterado: number;
  skip: number;
  rejeitado: number;
  pctIdentico: number;
  pctAlterado: number;
  pctSkip: number;
  pctRejeitado: number;
  /** Média dos `duracao_ms` não nulos arredondada à unidade mais próxima, ou null se nenhum. */
  duracaoMediaMs: number | null;
}

export type CalibracaoRevisaoPlanoDistribuicaoMudancas = Record<CalibracaoRevisaoPlanoTipoMudanca, number>;

export interface CalibracaoRevisaoPlanoModeloItem {
  modelo: string;
  provider: string | null;
  totalRevisoes: number;
  identico: number;
  alterado: number;
  skip: number;
  rejeitado: number;
  pctIdentico: number;
  pctAlterado: number;
  pctSkip: number;
  pctRejeitado: number;
  duracaoMediaMs: number | null;
}

export interface CalibracaoRevisaoPlanoResposta {
  periodo: CalibracaoRevisaoPlanoPeriodo;
  totais: CalibracaoRevisaoPlanoTotais;
  distribuicaoMudancas: CalibracaoRevisaoPlanoDistribuicaoMudancas;
  porModelo: CalibracaoRevisaoPlanoModeloItem[];
  geradoEm: string;
}

/** Linha crua de `task_plan_reviews` consumida pela agregação (aliases camelCase da SQL canônica; o driver MySQL pode devolver números/bigint/string conforme a coluna). */
export interface TaskPlanReviewRow {
  id: number | string | bigint;
  taskId: number | string | bigint | null;
  veredito: CalibracaoRevisaoPlanoVeredito | null;
  modelo: string | null;
  provider: string | null;
  sessaoId: string | null;
  /** Coluna json — o driver devolve string OU objeto já parseado. */
  diffJson: unknown;
  subtarefasAntes: number | string | bigint | null;
  subtarefasDepois: number | string | bigint | null;
  skipAssinatura: string | null;
  justificativas: string | null;
  /** bigint unsigned — number OU string no mysql2. */
  duracaoMs: number | string | bigint | null;
  criadoEm: Date | string | null;
}

/** Resumo da revisão mais recente de uma tarefa para o campo aditivo `task.planReview` do motor-detail. */
export type TaskPlanReviewResumoDetalhe = { [key: string]: unknown };

// ---------------------------------------------------------------------------
// SQL canônica (lê apenas colunas que existem desde a migration 0153 — funciona em banco pré-0155)
// ---------------------------------------------------------------------------

/** Agregados por período sobre `task_plan_reviews`; placeholders ? preenchidos pelo chamador quando há filtro temporal. */
export const CALIBRACAO_REVISAO_PLANO_SQL_BASE = `SELECT id, tarefa_id AS taskId, veredito, modelo, provider, sessao_id AS sessaoId, diff_json AS diffJson, subtarefas_antes AS subtarefasAntes, subtarefas_depois AS subtarefasDepois, skip_assinatura AS skipAssinatura, justificativas, duracao_ms AS duracaoMs, criado_em AS criadoEm FROM task_plan_reviews WHERE veredito IS NOT NULL`;

export const CALIBRACAO_REVISAO_PLANO_FILTRO_DESDE = ' AND criado_em >= ?';
export const CALIBRACAO_REVISAO_PLANO_FILTRO_ATE = ' AND criado_em <= ?';

/**
 * Última revisão de uma tarefa para o motor-detail (`ORDER BY id DESC LIMIT 1`).
 * `tarefaId` é interpolado diretamente na SQL: o chamador deve garantir inteiro
 * seguro positivo (a guarda abaixo torna isso obrigatório — sem injeção possível).
 */
export function sqlUltimoPlanReviewDaTarefa(tarefaId: number): string {
  if (!Number.isSafeInteger(tarefaId) || tarefaId <= 0) {
    throw new Error('sqlUltimoPlanReviewDaTarefa exige um taskId inteiro positivo.');
  }
  return `${CALIBRACAO_REVISAO_PLANO_SQL_BASE} AND tarefa_id = ${tarefaId} ORDER BY id DESC LIMIT 1`;
}

/**
 * SQL final dos contadores com filtro temporal opcional. As datas interpoladas
 * são SEMPRE produto de `resolverPeriodoCalibracaoPlano`, que só emite
 * `YYYY-MM-DD` validado (regex + parse) — impossível injeção via query string.
 */
export function montarSqlCalibracaoRevisaoPlano(periodo: CalibracaoRevisaoPlanoPeriodo): string {
  let texto = CALIBRACAO_REVISAO_PLANO_SQL_BASE;
  if (periodo.desde != null) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(periodo.desde)) throw new Error('período.desde inválido para SQL');
    texto += ` AND criado_em >= '${periodo.desde}'`;
  }
  if (periodo.ate != null) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(periodo.ate)) throw new Error('período.ate inválido para SQL');
    texto += ` AND criado_em <= '${periodo.ate}'`;
  }
  return texto;
}

// ---------------------------------------------------------------------------
// Helpers numéricos (mesma disciplina de arredondamento do módulo irmão)
// ---------------------------------------------------------------------------

function paraNumero(valor: unknown): number | null {
  if (valor == null || valor === '') return null;
  const n = Number(valor);
  return Number.isFinite(n) ? n : null;
}

function paraContagem(valor: unknown): number {
  const n = paraNumero(valor);
  return n != null && n > 0 ? Math.floor(n) : 0;
}

/** Percentual com 1 casa decimal consistente em todos os pontos da resposta. */
function pct(parte: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  return Math.round((parte / total) * 1000) / 10;
}

/** Média com 1 casa decimal dos valores não nulos, ou null quando a lista está vazia. */
function mediaUmaCasaDecimal(valores: number[]): number | null {
  if (valores.length === 0) return null;
  let soma = 0;
  for (const v of valores) soma += v;
  return Math.round((soma / valores.length) * 10) / 10;
}

// ---------------------------------------------------------------------------
// Resolução de período (`dias` OU `desde`/`ate`; sem parâmetros → todo o histórico)
// ---------------------------------------------------------------------------

const DATA_ISO_REGEX = /^\d{4}-\d{2}-\d{2}$/;

interface PeriodoInputBruto { dias?: unknown; desde?: unknown; ate?: unknown }

export interface PeriodoResolvido extends CalibracaoRevisaoPlanoPeriodo {}

/** Valida e resolve o intervalo do relatório. Lança erro com mensagem PT-BR para entrada inválida. */
export function resolverPeriodoCalibracaoPlano(
  input: PeriodoInputBruto = {},
  agora: Date = new Date(),
): PeriodoResolvido {
  const temDias = input.dias != null && String(input.dias).trim() !== '';
  const temDesde = input.desde != null && String(input.desde).trim() !== '';
  const temAte = input.ate != null && String(input.ate).trim() !== '';

  if (!temDias && !temDesde && !temAte) {
    return { desde: null, ate: null }; // Sem filtros → consulta todo o histórico.
  }

  let desdeIso: string | null = null;
  let ateIso: string | null = null;

  if (temDias) {
    if (temDesde || temAte) {
      throw new Error('Use apenas "dias" OU "desde"/"ate", nunca os dois ao mesmo tempo.');
    }
    const n = Number(String(input.dias).trim());
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error('Parâmetro "dias" deve ser um inteiro positivo.');
    }
    const inicio = new Date(agora.getTime() - n * 24 * 60 * 60 * 1000);
    desdeIso = formatarDataLocal(inicio); // YYYY-MM-DD no fuso local do servidor.
  } else {
    if (temDesde) desdeIso = validarData(String(input.desde).trim(), 'desde');
    if (temAte) ateIso = validarData(String(input.ate).trim(), 'ate');
    if (desdeIso != null && ateIso != null && desdeIso > ateIso) {
      throw new Error('Período inválido: "desde" não pode ser posterior a "ate".');
    }
  }

  return { desde: desdeIso, ate: ateIso };
}

function validarData(valor: string, campo: string): string {
  let iso = valor.trim();
  // Aceita também ISO completo (YYYY-MM-DDTHH:mm:ss[.sss][Z|±HH:mm]) — normaliza para o dia UTC.
  if (!DATA_ISO_REGEX.test(iso)) {
    const dBruto = new Date(iso);
    if (Number.isNaN(dBruto.getTime())) {
      throw new Error(`Parâmetro "${campo}" deve estar em formato YYYY-MM-DD ou ISO.`);
    }
    iso = formatarDataLocal(dBruto); // Fuso local do servidor; coerente com o cálculo de `dias`.
  }
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || !DATA_ISO_REGEX.test(iso)) {
    throw new Error(`Parâmetro "${campo}" é uma data inválida.`);
  }
  return iso; // Retorno canônico YYYY-MM-DD (MySQL compara datetime vs date implicitamente).
}

/** Formata Date como YYYY-MM-DD no fuso local do servidor (mesmo padrão de limitesDoDiaCivilUTC). */
function formatarDataLocal(data: Date): string {
  const y = data.getFullYear();
  const m = String(data.getMonth() + 1).padStart(2, '0');
  const day = String(data.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// ---------------------------------------------------------------------------
// Extração tolerante de diff_json e contagem por tipo de mudança
// ---------------------------------------------------------------------------

/** Espelho local do shape `{ changeTypes }` gravado pelo motor em `task_plan_reviews.diff_json`. */
type PlanReviewDiffChangeTypesLike = Partial<Record<CalibracaoRevisaoPlanoTipoMudanca, unknown>> & Record<string, unknown>;

function countsZerados(): CalibracaoRevisaoPlanoDistribuicaoMudancas {
  return { fusao: 0, divisao: 0, adicao: 0, remocao: 0, ajuste_escopo_criterio: 0 };
}

/** Soma os tipos conhecidos sem propagar NaN (valores não numéricos viram 0). */
export function somarContagensPorTipo(alvo: CalibracaoRevisaoPlanoDistribuicaoMudancas, fonte: PlanReviewDiffChangeTypesLike | null): void {
  if (!fonte) return;
  for (const tipo of CALIBRACAO_PLANO_TIPOS_MUDANCA) {
    const n = paraNumero(fonte[tipo]);
    alvo[tipo] += n != null && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
  }
}

/** Extrai `changeTypes` de um `diff_json` possivelmente JSON-string ou objeto. Tolerante a linhas antigas NULL/inválidas. */
export function extrairChangeTypes(diffJsonRaw: unknown): CalibracaoRevisaoPlanoDistribuicaoMudancas {
  let obj: Record<string, unknown> | null = null;

  if (typeof diffJsonRaw === 'string') {
    try {
      const parsed: unknown = JSON.parse(diffJsonRaw);
      if (parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)) obj = parsed as Record<string, unknown>;
    } catch { /* inválido → zeros */ }
  } else if (diffJsonRaw != null && typeof diffJsonRaw === 'object' && !Array.isArray(diffJsonRaw)) {
    obj = diffJsonRaw as Record<string, unknown>;
  }

  const resultado = countsZerados();
  if (!obj) return resultado;

  const ct = obj['changeTypes'];
  if (ct == null || typeof ct !== 'object' || Array.isArray(ct)) return resultado;

  somarContagensPorTipo(resultado, ct as PlanReviewDiffChangeTypesLike);
  return resultado;
}

// ---------------------------------------------------------------------------
// Agregação principal (função pura testável com fixture fixa)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// SQL canônica de leitura sobre `task_plan_reviews` e montagem do relatório
// ---------------------------------------------------------------------------

/** Colunas mínimas para o badge/chat do motor-detail (`normalizarPlanReviewResumo`). */
export const COLUNAS_PLAN_REVIEW_RESUMO = [
  'id', 'tarefa_id AS taskId', 'veredito', 'modelo', 'provider', 'sessao_id AS sessaoId',
  'diff_json AS diffJson', 'subtarefas_antes AS subtarefasAntes', 'subtarefas_depois AS subtarefasDepois',
  'skip_assinatura AS skipAssinatura', 'justificativas', 'duracao_ms AS duracaoMs', 'criado_em AS criadoEm',
].join(', ');

/** Vereditos aceitos na agregação (espelha o enum da migration 0153). */
const VEREDITOS_CONHECIDOS = new Set<string>(['identico', 'alterado', 'skip', 'rejeitado']);

interface AcumuladorVereditos {
  total: number;
  identico: number;
  alterado: number;
  skip: number;
  rejeitado: number;
}

function novoAcumulador(): AcumuladorVereditos {
  return { total: 0, identico: 0, alterado: 0, skip: 0, rejeitado: 0 };
}

function registrarVeredito(acc: AcumuladorVereditos, veredito: string): void {
  acc.total += 1;
  if (veredito === 'identico') acc.identico += 1;
  else if (veredito === 'alterado') acc.alterado += 1;
  else if (veredito === 'skip') acc.skip += 1;
  else if (veredito === 'rejeitado') acc.rejeitado += 1;
}

/** Percentuais + duração média de um acumulador — mesma disciplina nos totais e por modelo. */
function montarEstatisticas(acc: AcumuladorVereditos, duracoesMs: number[]) {
  const total = acc.total;
  return {
    totalRevisoes: total,
    identico: acc.identico,
    alterado: acc.alterado,
    skip: acc.skip,
    rejeitado: acc.rejeitado,
    pctIdentico: pct(acc.identico, total),
    pctAlterado: pct(acc.alterado, total),
    pctSkip: pct(acc.skip, total),
    pctRejeitado: pct(acc.rejeitado, total),
    duracaoMediaMs: mediaUmaCasaDecimal(duracoesMs),
  };
}

export function agregarCalibracaoRevisaoPlano(
  rows: readonly TaskPlanReviewRow[],
): Omit<CalibracaoRevisaoPlanoResposta, 'geradoEm'> {
  const totaisAcc = novoAcumulador();
  const duracoesGlobais: number[] = [];
  const distMudancasTotal = countsZerados();

  // Agrupamento por (modelo ?? 'nao_informado', provider) — chave composta estável.
  interface AcumuladoModelo extends AcumuladorVereditos { providerKey: string | null; duracoesMs: number[] }
  const modelosMap = new Map<string, AcumuladoModelo>();

  for (const row of rows) {
    const vereditoRaw = String(row.veredito ?? '').trim().toLowerCase();
    if (!VEREDITOS_CONHECIDOS.has(vereditoRaw)) continue; // Linha fora do enum não conta em nada.

    registrarVeredito(totaisAcc, vereditoRaw);

    const duracaoMs = paraNumero(row.duracaoMs);
    if (duracaoMs != null && Number.isFinite(duracaoMs) && duracaoMs >= 0) duracoesGlobais.push(duracaoMs);

    somarContagensPorTipo(distMudancasTotal, extrairChangeTypes(row.diffJson));

    const modeloStr = row.modelo == null ? '' : String(row.modelo).trim();
    const providerStr = row.provider == null ? '' : String(row.provider).trim();
    const chave = `${modeloStr || 'nao_informado'}\u0000${providerStr}`;
    let acc = modelosMap.get(chave);
    if (!acc) {
      acc = { ...novoAcumulador(), providerKey: providerStr === '' ? null : providerStr, duracoesMs: [] };
      modelosMap.set(chave, acc);
    }
    registrarVeredito(acc, vereditoRaw);
    if (duracaoMs != null && Number.isFinite(duracaoMs) && duracaoMs >= 0) acc.duracoesMs.push(duracaoMs);
  }

  // Ordenação canônica: totalRevisoes DESC, modelo ASC.
  const porModelo: CalibracaoRevisaoPlanoModeloItem[] = [...modelosMap.entries()]
    .map(([chave, acc]) => ({
      modelo: chave.split('\u0000')[0] || 'nao_informado',
      provider: acc.providerKey,
      ...montarEstatisticas(acc, acc.duracoesMs),
    }))
    .sort((a, b) => b.totalRevisoes - a.totalRevisoes || a.modelo.localeCompare(b.modelo));

  return {
    periodo: { desde: null, ate: null }, // Placeholder — o chamador injeta o período resolvido no retorno final.
    totais: montarEstatisticas(totaisAcc, duracoesGlobais),
    distribuicaoMudancas: distMudancasTotal,
    porModelo,
  };
}

// ---------------------------------------------------------------------------
// Helper de normalização do resumo mais recente para o motor-detail (`task.planReview`)
// ---------------------------------------------------------------------------

/** Normaliza uma linha de `task_plan_reviews` em um objeto compacto e estável para expor no detalhe da tarefa (badge/chat). Retorna null quando não há revisão ou veredito inválido. */
export function normalizarPlanReviewResumo(row?: TaskPlanReviewRow | null): TaskPlanReviewResumoDetalhe | null {
  if (!row || row.veredito == null) return null;

  const vereditoRaw = String(row.veredito ?? '').trim().toLowerCase();
  if (!VEREDITOS_CONHECIDOS.has(vereditoRaw)) return null;

  const duracaoMs = paraNumero(row.duracaoMs);
  const criadoEmDate = row.criadoEm != null && !Number.isNaN(new Date(String(row.criadoEm)).getTime());

  const idNum = paraNumero(row.id);
  return {
    // Number (não bigint): o resumo viaja em resposta JSON do motor-detail — bigint quebraria stringify.
    id: idNum != null && Number.isFinite(idNum) ? Math.floor(idNum) : undefined,
    taskId: paraNumero(row.taskId) != null && Number.isFinite(Number(row.taskId)) ? Math.floor(Number(row.taskId)) : undefined,
    veredito: vereditoRaw as CalibracaoRevisaoPlanoVeredito,
    modelo: row.modelo != null ? String(row.modelo).trim() || null : null,
    provider: row.provider != null ? String(row.provider).trim() || null : null,
    sessaoId: row.sessaoId != null ? String(row.sessaoId).trim() || null : null,
    skipAssinatura: row.skipAssinatura != null ? String(row.skipAssinatura).trim() || null : null,
    justificativas: row.justificativas != null ? String(row.justificativas).slice(0, 1000) : null, // Trunca para evitar payload gigante no snapshot.
    duracaoMs: duracaoMs != null && Number.isFinite(duracaoMs) && duracaoMs >= 0 ? Math.round(duracaoMs) : null,
    subtarefasAntes: paraContagem(row.subtarefasAntes),
    subtarefasDepois: paraContagem(row.subtarefasDepois),
    changeTypesSummary: (() => {
      const ct = extrairChangeTypes(row.diffJson);
      return Object.values(ct).some(v => v > 0) ? ct : undefined; // Só se houver mudanças reais.
    })(),
    criadoEm: criadoEmDate ? new Date(String(row.criadoEm)).toISOString() : undefined,
  };
}

/** Monta o relatório completo de calibração com período resolvido e timestamp. */
export function montarRelatorioCalibracaoRevisaoPlano(
  rows: readonly TaskPlanReviewRow[],
  periodo: PeriodoResolvido = { desde: null, ate: null },
): CalibracaoRevisaoPlanoResposta {
  const agregados = agregarCalibracaoRevisaoPlano(rows);
  return {
    ...agregados,
    periodo,
    geradoEm: new Date().toISOString(),
  };
}
