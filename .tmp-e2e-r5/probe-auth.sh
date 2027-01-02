#!/bin/bash
# Probe de auth no container green API — imprime apenas HTTP status e chaves do corpo (sem segredos).
docker exec biblioteca-green-api-1 node -e 'fetch("http://localhost:3001/api/auth/me").then(r=>{console.log("HTTP_ME_SEM_AUTH",r.status)}); fetch("http://localhost:3001/api/gerenteagentes/motor/como-criar-tarefa",{headers:{Authorization:"Bearer "+process.env.MOTOR_TASK_INGEST_TOKEN}}).then(async r=>{const t=await r.text(); console.log("HTTP_COMO_CRIAR_SEM_JWT",r.status,"bytes",t.length)})'
