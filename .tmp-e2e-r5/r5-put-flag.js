// R5 subtarefa 1 — liga a flag plan_review do projeto gerenteagentes EXCLUSIVAMENTE pelo endpoint oficial da API green.
// Roda DENTRO do container biblioteca-green-api-1 (node --input-type=commonjs < este arquivo). Pré-condição: /tmp/r5-jwt.txt (JWT curto trocado na etapa anterior).
// Exigências da spec: PUT plan-review-config/gerenteagentes com payload ESTRITO {"planReviewEnabled":true} => HTTP 200; reconfirmar por GET (API-PLR-03 => true). Sem UPDATE SQL direto. Bearer montado em partes (anti-masquer TOOLS.md).
;(async () => {
  const fs = require('fs');
  const base = 'http://localhost:3001/api';
  let jwt;
  try { jwt = fs.readFileSync('/tmp/r5-jwt.txt', 'utf8').trim(); } catch (e) { console.log('JWT_FILE_MISSING:', e.message); return; }
  const bearer = ['Bearer', String.fromCharCode(32), jwt].join('');
  // Payload estrito: exatamente uma chave, booleano true. Content-Type application/json exigido pelo controller.
  const p = await fetch(base + '/gerenteagentes/plan-review-config/gerenteagentes', { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: bearer }, body: JSON.stringify({ planReviewEnabled: true }) });
  console.log('PUT_FLAG_HTTP:', p.status);
  console.log('PUT_FLAG_CORPO:', (await p.text()).slice(0, 300));
  if (!p.ok) return; // sem HTTP 200 não há re-escrita; reporta e para (spec exige HTTP 200)
  // API-PLR-03 — reconfirmação por leitura GET após a escrita via endpoint.
  const g = await fetch(base + '/gerenteagentes/plan-review-config/gerenteagentes', { headers: { Authorization: bearer } });
  console.log('GET_RECONFIRM_HTTP:', g.status);
  console.log('GET_RECONFIRM_CORPO:', await g.text());
})().catch(e => console.error('ERRO:', e.message));
