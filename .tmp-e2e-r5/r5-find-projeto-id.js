// R5 subtarefa 1 — descobre o managedProjectId correto para slug 'gerenteagentes' SEM SQL e sem imprimir segredos.
// Roda DENTRO do container biblioteca-green-api-1 (node --input-type=commonjs < este arquivo). Pré-condição: /tmp/r5-jwt.txt (JWT curto da IA local com escopo gerenteagentes).
// Estratégia: (1) decodifica só os claims públicos do JWT existente (payload base64url; imprime apenas sub/projetoId/perfil/exp);
// (2) faz GET /api/auth/me com esse JWT e resume campos de projeto da resposta (id/slug/nome), se existirem. Nenhum valor secreto é impresso.
