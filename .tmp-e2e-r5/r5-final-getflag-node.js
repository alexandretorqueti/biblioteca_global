// R5 subtarefa 4 — GET final da flag plan-review-config via JWT já presente em /tmp/r5-jwt.txt DENTRO do container green API.
// Roda com: ssh host 'docker cp ... ; docker exec biblioteca-green-api-1 node --input-type=commonjs /tmp/r5-final-getflag-node.js'
;(async () => {
  const fs = require('fs');
  let jwt = '';
  try { jwt = fs.readFileSync('/tmp/r5-jwt.txt', 'utf8').trim(); } catch (e) { console.log('JWT_FILE_MISSING:', e.message); return; }
  if (!jwt) { console.log('JWT_VAZIO'); return; }
  const g = await fetch('http://localhost:3001/api/gerenteagentes/plan-review-config/gerenteagentes', { headers: { Authorization: ['Bearer', String.fromCharCode(32), jwt].join('') } });
  console.log('HTTP_GET_FLAG_FINAL:', g.status);
  console.log('CORPO_GET_FLAG_FINAL:', (await g.text()).slice(0, 300));
})().catch(e => console.error('ERRO:', e.message));
