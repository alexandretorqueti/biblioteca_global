#!/bin/bash
# Confere se o repo da Biblioteca tem .env com chave IA_LOCAL_TOKEN (só presença, nunca valor) — roda no host via ssh bash -s.
docker exec biblioteca-green-api-1 sh -c 'test -f /data/workspace/projects/codigofonte/biblioteca-global/.env && echo ENV_PRESENTE || echo ENV_AUSENTE; grep -c "^IA_LOCAL_TOKEN=" /data/workspace/projects/codigofonte/biblioteca-global/.env 2>/dev/null || true'
