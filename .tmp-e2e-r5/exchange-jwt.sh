#!/bin/bash
# Fluxo TOOLS.md: IA_LOCAL_TOKEN -> JWT curto; GET plan-review-config com o JWT. Imprime só status e corpo.
set -u
TOK=$(cat /data/workspace/secrets/biblioteca-global-api/token.txt | tr -d '\n\r ')
docker exec -i biblioteca-green-api-1 node --input-type=commonjs <<EOF > /tmp/jwt-resp.json 2>/tmp/jwt-err.log || true
fetch("http://localhost:3001/api/auth/ia-token",{method:"POST",headers:{"Content-Type":"application/json","Authorization":["Bearer",String.fromCharCode(32)+process.env.IA_LOCAL_TOKEN].join("")},body:JSON.stringify({projetoSlug:"gerenteagentes"})}).then(async r=>{console.error("HTTP_IA_TOKEN",r.status);const t=await r.text();try{console.log(JSON.parse(t).accessToken||"")}catch(e){}})
EOF
