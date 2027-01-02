// R5 subtarefa 1 — cria a tarefa-teste de baixo risco via contrato OFICIAL de ingest do motor (token de serviço MOTOR_TASK_INGEST_TOKEN, lido do env do próprio container; nunca impresso).
// Roda DENTRO do container biblioteca-green-api-1 (node --input-type=commonjs < este arquivo). Bearer montado em partes (anti-masquer TOOLS.md). Imprime só external_id/id/status.
;(async () => {
  const base = 'http://localhost:3001/api';
  const tok = process.env.MOTOR_TASK_INGEST_TOKEN || '';
  if (!tok) { console.log('INGEST_TOKEN_AUSENTE'); return; }
  // Descoberta pelo próprio endpoint antes de criar (hábito do guia INGEST_TAREFAS_MOTOR §2).
  const c = await fetch(base + '/gerenteagentes/motor/como-criar-tarefa', { headers: { Authorization: ['Bearer', String.fromCharCode(32), tok].join('') } });
  console.log('CONTRATO_HTTP:', c.status);
  const ts = Math.floor(Date.now() / 1000);
  const externalId = `e2e-planreview-1454-on-${ts}`; // <=64 chars
  console.log('EXTERNAL_ID_PROPOSTO:', externalId, 'len=' + externalId.length);
  const body = {
    managedProjectId: 2, // GerenteAgentes EM PROJETOS_CAPTABADOS do DB do motor (confirmado pelo contrato online + convenção task-p<N>: todas as tarefas históricas são task-p2-*). 640 é o id do CORE/banco projeto_640, não desta tabela.
    titulo: 'E2E revisão de plano — validar README existente (tarefa-teste)',
    descricao: 'Tarefa-teste de baixo risco para a corrida E2E com plan_review_enabled LIGADO (postdeploy task postdeploy-fb3adfae-1454-medium). Escopo propositalmente mínimo e inofensivo: ler o README.md do repositório do projeto gerenteagentes e confirmar que os passos de instalação descritos ali batem com os arquivos existentes. Nenhuma alteração de código esperada. Critérios de aceite: relatório curto confirmando o estado do README. Não executar deploy.',
    tipo: 'verificacao',
    external_id: externalId,
    autoStart: false, // nasce pausada por contrato; o início como etapa da corrida é autorizado pela ordem humana recebida nesta tarefa pós-deploy
  };
  const r = await fetch(base + '/gerenteagentes/motor/tarefas', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: ['Bearer', String.fromCharCode(32), tok].join('') }, body: JSON.stringify(body) });
  console.log('CRIAR_HTTP:', r.status);
  const txt = await r.text();
  let j = {};
  try { j = JSON.parse(txt); } catch { /* corpo não-JSON */ }
  if (!r.ok) {
    // Diagnóstico do 400: imprime SOMENTE code+message do contrato de erro (sem details longos).
    console.log('ERRO_CODE:', j.code ?? '(sem code)');
    console.log('ERRO_MESSAGE:', String(j.message ?? txt).slice(0, 300));
    return;
  }
  // Resumo — sem despejar objeto inteiro (protocolo de economia): só campos de evidência.
  console.log('RESUMO_CRIACAO:', JSON.stringify({ created: j.created, id: j.id ?? null, externalId: j.externalId ?? null, status: j.status ?? null }));
})().catch(e => console.error('ERRO:', e.message));
