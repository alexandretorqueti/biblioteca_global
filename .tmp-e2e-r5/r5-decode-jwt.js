// R5 subtarefa 1 — decodifica só os claims públicos do JWT curto em /tmp/r5-jwt.txt (container green API). Nunca imprime o token nem segredo. Roda DENTRO do container: docker exec -i biblioteca-green-api-1 node --input-type=commonjs < este arquivo.
;(async () => {
  const fs = require('fs');
  let jwt;
  try { jwt = fs.readFileSync('/tmp/r5-jwt.txt', 'utf8').trim(); } catch (e) { console.log('JWT_FILE_MISSING:', e.message); return; }
  const parts = jwt.split('.');
  if (parts.length !== 3) { console.log('JWT_FORMATO_INVALIDO'); return; }
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    console.log('CLAIMS_SUB:', payload.sub);
    console.log('CLAIMS_PROJETO_ID:', payload.projetoId);
    console.log('CLAIMS_PERFIL:', payload.perfil);
    console.log('CLAIMS_EXP:', new Date((payload.exp || 0) * 1000).toISOString());
  } catch (e) { console.log('ERRO_DECODE:', e.message); }
})().catch(e => console.error('ERRO:', e.message));
