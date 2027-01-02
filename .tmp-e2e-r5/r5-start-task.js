// R5 subtarefa 1 — inicia a tarefa-teste criada (etapa da corrida autorizada pela ordem humana recebida nesta tarefa pós-deploy), EXCLUSIVAMENTE via endpoint oficial da API green.
// Roda DENTRO do container biblioteca-green-api-1: docker exec -i biblioteca-green-api-1 node --input-type=commonjs < este arquivo. Pré-condição: /tmp/r5-jwt.txt (JWT curto IA local, perfil admin escopado ao projeto) e /tmp/r5-tok.txt (token de ingest p/ consulta posterior). Nunca imprime segredos/JWT.
;(async () => {
  const fs = require('fs');
  const base = 'http://localhost:3001/api';
  let jwt;
  try { jwt = fs.readFileSync('/tmp/r5-jwt.txt', 'utf8').trim(); } catch (e) { console.log('JWT_FILE_MISSING:', e.message); return; }
  const bearer = ['Bearer', String.fromCharCode(32), jwt].join('');
  // Início oficial (mesmo caminho da UI): POST /gerenteagentes/tarefas/:id/start — limpa paused_at + despacha resume no motor.
  const s = await fetch(base + '/gerenteagentes/tarefas/1561/start', { method: 'POST', headers: { Authorization: bearer } });
  console.log('START_HTTP:', s.status);
  console.log('START_CORPO:', (await s.text()).slice(0, 300));
})().catch(e => console.error('ERRO:', e.message));
