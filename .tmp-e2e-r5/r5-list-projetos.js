// R5 subtarefa 1 — descobre o managedProjectId de slug 'gerenteagentes' em projetos_captados SEM SQL e sem imprimir segredos.
// Roda DENTRO do container biblioteca-green-api-1: docker exec -i biblioteca-green-api-1 node --input-type=commonjs < este arquivo. Pré-condição: /tmp/r5-jwt.txt (JWT curto da IA local, perfil admin no projeto).
// Estratégia: GET /api/projetos com esse JWT; imprime só id/slug/nome dos itens que casam com gerenteagentes (ou contagem total se não casar). Nunca imprime token/JWT/detalhes sensiveis.
;(async () => {
  const fs = require('fs');
  const base = 'http://localhost:3001/api';
  let jwt;
  try { jwt = fs.readFileSync('/tmp/r5-jwt.txt', 'utf8').trim(); } catch (e) { console.log('JWT_FILE_MISSING:', e.message); return; }
  const bearer = ['Bearer', String.fromCharCode(32), jwt].join('');
  const r = await fetch(base + '/projetos?pageSize=200', { headers: { Authorization: bearer } });
  console.log('LISTAR_PROJETOS_HTTP:', r.status);
  if (!r.ok) { console.log((await r.text()).slice(0, 200)); return; }
  const j = await r.json().catch(() => null);
  const items = Array.isArray(j) ? j : (j && Array.isArray(j.items) ? j.items : (j && Array.isArray(j.data) ? j.data : []));
  console.log('TOTAL_ITENS:', items.length);
  const alvos = items.filter(p => p && typeof p === 'object' && (p.slug === 'gerenteagentes' || /gerente/i.test(String(p.nome || ''))));
  for (const p of alvos.slice(0, 10)) console.log('ALVO:', JSON.stringify({ id: p.id, slug: p.slug ?? null, nome: p.nome ?? null, ativo: p.ativo ?? null }));
  if (alvos.length === 0) {
    // fallback resumido: só ids/slugs das primeiras linhas para diagnóstico visual sem despejo grande
    console.log('AMOSTRA_SLUGS:', items.slice(0, 30).map(p => `${p.id}:${p.slug}`).join(','));
  }
})().catch(e => console.error('ERRO:', e.message));
