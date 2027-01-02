#!/bin/bash
# GET plan-review-config via container green API — só o corpo JSON é impresso (não contém segredo).
docker exec biblioteca-green-api-1 node -e 'fetch("http://localhost:3001/api/gerenteagentes/plan-review-config/gerenteagentes",{headers:{Authorization:"Bearer "+process.env.MOTOR_TASK_INGEST_TOKEN}}).then(async r=>{console.log("HTTP",r.status);console.log(await r.text())}).catch(e=>console.error("ERRO",e.message))'
