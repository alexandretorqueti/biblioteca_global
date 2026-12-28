/** Resultado da verificação pós-subtarefa por subtarefa — task-p2-1379, subtarefa 1.
*
* Alimenta o botão "resultado da verificação" no detalhe da tarefa com todas as rodadas/opiniões registradas em `motor_subtask_reviews` para UMA subtarefa via junção lógica `(subtarefas.tarefa_id = :id) AND (subtarefas.seq = :seq)` (`subtarefa_id` é referência LÓGICA sem FK física — decisão 2 do cabeçalho da migration 0119). Módulo próprio seguindo o padrão de `api/calibracao-revisao.ts`: SQL canônica + tipos + normalização pura testável. Parâmetros via placeholders do drizzle; zero linhas casando ⇒ array vazio (nunca erro), desejado tanto para "subtarefa nunca verificada" quanto para "task/subtarefa não existe". Ordenação estável round → opinion_index. Tenant-scoping implícito na conexão do projeto (`dbDoMotor()`). Escopo EXCLUSIVO da revisão pós-subtarefa (`MOTOR_SUBTASK_REVIEW_ENABLED`): nenhum dado de verificação pós-deploy entra aqui.
*/

import { sql } from 'drizzle-orm';
