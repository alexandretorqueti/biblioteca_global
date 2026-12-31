
// Executa a migration 0150 no MySQL real via readMigrationFiles do drizzle-orm (mesmo parser do motor) + dupla execução para provar idempotência. Creds do .env da biblioteca global (usuário biblioteca). Uso: node run-seed.cjs [run|state]
const fs=require('fs'); const path=require('path');
const NM='/data/workspace/projects/codigofonte/biblioteca-global/projects/gerenteagentes/motor-v3/node_modules';
const mysql=require(NM+'/mysql2/promise');
for(const p of ['/run/media/alexandre/12T/codigofonte/biblioteca-global/.env','/home/alexandre/codigofonte/biblioteca-global/.env']){ if(!fs.existsSync(p)) continue; for(const line of fs.readFileSync(p,'utf8').split('\n')){ const m=line.match(/^(?:export\s+)?([A-Z0-9_]+)=(.*)$/); if(m) process.env[m[1]]=m[2].trim().replace(/^['"]|['"]$/g,''); } break; }
const FOLDER=path.resolve('/data/workspace/projects/agentes/gerenteagentes/worktrees/plano-review-1-prompt-contrato/2472/a1/projects/gerenteagentes/migrations');

(async()=>{
  const {readMigrationFiles}=require(NM+'/drizzle-orm/migrator.js');
  const all=readMigrationFiles({migrationsFolder:FOLDER});
  const entry=all.find(m=>m.folderMillis===1798656480000);
  if(!entry){console.error('FALHA: entrada 0150 não encontrada no journal lido pelo drizzle');process.exit(1);}
  console.log(`journal: ${all.length} entradas | alvo when=${entry.folderMillis} stmts=${entry.sql.length}`);
  const conn=await mysql.createConnection({host:process.env.MYSQL_HOST,port:+(process.env.MYSQL_PORT||3308),user:process.env.MYSQL_USER,password:process.env.MYSQL_PASSWORD,database:'projeto_640'});
  for(const run of ['run1','run2']){
    let i=0;
    for(const s of entry.sql){ i++; try{const [r]=await conn.query(s);console.log(`${run} stmt ${i}: ok affected=${Array.isArray(r)?r.affectedRows:(r.insertId||'-')}`);}catch(e){console.error(`${run} stmt ${i} FAILED:`,e.message.slice(0,200));process.exit(1);} }
  }
  const q=async(sql)=>{const [rows]=await conn.query(sql);return rows;};
  const pa=await q("SELECT id,chave,status,versao_ativa_id,ativo FROM prompts_agentes WHERE chave='analista.revisao_plano'");
  const pv=await q("SELECT v.id,v.prompt_id,v.versao,v.contrato_versao_id FROM prompts_versoes v JOIN prompts_agentes p ON p.id=v.prompt_id WHERE p.chave='analista.revisao_plano' ORDER BY v.id");
  console.log('prompts_agentes:',JSON.stringify(pa));
  console.log(`n_prompts=${pa.length} n_versoes=${pv.length}`);
  console.log('prompts_versoes ids/versoes:',JSON.stringify(pv.map(v=>({id:v.id,prompt_id:v.prompt_id,versao:v.versao}))));
  await conn.end();
})().catch(e=>{console.error('ERR',e.code||'',String(e.message).slice(0,300));process.exit(1)});
