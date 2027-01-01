// @vitest-environment node
/**
 * Dedupe por ocorrência no MySQL REAL (tarefa "verificação confirmada deve gerar
 * correção", subtarefa 3 — caso vivo 1347: GET /api/gerenteagentes/prompts).
 *
 * O critério de fechamento da ocorrência em `encontrarPorEndpoint` é SQL puro — a
 * factory falsa da spec unitária (`gestao-global-tasks.repository.spec.ts`)
 * curto-circui a query e não exercita o predicado. Este arquivo cobre os cenários
 * contra um banco EFÊMERO (`teste_gg_dedupe_*`, criado e derrubado pela própria
 * spec; nada toca `core` nem databases de projeto). As migrations do schema do
 * Gerente de Agentes NÃO são aplicáveis via drizzle migrator neste harness: há
 * arquivos com sintaxe MariaDB (`ADD COLUMN IF NOT EXISTS` etc.) que o MySQL 8 rejeita,
 * então o DDL das cinco tabelas usadas pela query/repositório é declarado aqui na
 * forma canônica atual — colunas exatamente como o schema Drizzle do repositório as
 * emite no INSERT (projects/gerenteagentes/schema.ts; espelho vivo confirmado via
 * SHOW CREATE TABLE do projeto_640). Mesma convenção auto-skip de `fila-mysql.spec.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import mysql from "mysql2/promise"
import type { RowDataPacket } from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { tituloTarefaErro } from "@biblioteca-global/shared"
import type { ProjectDbFactory } from "../project-db.factory"
import { GestaoGlobalTasksRepository } from "../gestao-global-tasks.repository"

function valorEnv(chave: string): string | undefined {
  if (process.env[chave]) return process.env[chave]
  const caminho = resolve(process.cwd(), ".env")
  if (!existsSync(caminho)) return undefined
  for (const linha of readFileSync(caminho, "utf8").split(/\r?\n/)) {
    const m = linha.match(/^([A-Za-z0-9_]+)=(.*)$/)
    if (m && m[1] === chave && m[2] !== undefined) return m[2].trim()
  }
  return undefined
}

let mysqlHost = valorEnv("MYSQL_HOST") ?? ""
if (
  process.platform === "linux" &&
  !existsSync("/.dockerenv") &&
  mysqlHost === "host.docker.internal"
) {
  mysqlHost = "127.0.0.1"
}
const mysqlPort = Number(valorEnv("MYSQL_PORT") || 3308)
const mysqlRootSenha = valorEnv("MYSQL_ROOT_PASSWORD") ?? ""

/** DDL canônico das tabelas exercitadas pela query de deduplicação. */
const DDL_TABELAS: readonly string[] = [
  `CREATE TABLE \`projetos_captados\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`nome\` varchar(200) NOT NULL,
    \`slug\` varchar(100) NOT NULL,
    \`ativo\` boolean NOT NULL DEFAULT true,
    \`plataforma_projeto_id\` bigint unsigned DEFAULT NULL,
    CONSTRAINT \`projetos_captados_id\` PRIMARY KEY (\`id\`),
    CONSTRAINT \`projetos_captados_slug_unique\` UNIQUE (\`slug\`)
  )`,
  // Colunas na ordem exata que o drizzle emite no INSERT do repositório.
  `CREATE TABLE \`tarefas\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`external_id\` varchar(64) DEFAULT NULL UNIQUE,
    \`projeto_id\` bigint unsigned NOT NULL,
    \`origem_projeto_id\` bigint unsigned DEFAULT NULL,
    \`titulo\` varchar(200) NOT NULL,
    \`descricao\` text,
    \`tipo\` enum('desenvolvimento','automacao','verificacao') NOT NULL DEFAULT 'desenvolvimento',
    \`ultima_mensagem_erro\` text,
    \`max_rework\` int NOT NULL DEFAULT 3,
    \`hard_timeout_ms\` bigint DEFAULT NULL,
    \`depends_on_task_id\` bigint unsigned DEFAULT NULL,
    \`correcao_origem_tarefa_id\` bigint unsigned DEFAULT NULL,
    \`auto_start\` boolean NOT NULL DEFAULT false,
    \`urgente\` boolean NOT NULL DEFAULT false,
    \`plan_coverage\` json DEFAULT NULL,
    \`paused_at\` timestamp NULL DEFAULT NULL,
    \`boot_retry_count\` int NOT NULL DEFAULT 0,
    \`funcionalidade_id\` bigint unsigned DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`updated_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT \`tarefas_id\` PRIMARY KEY (\`id\`),
    CONSTRAINT \`tarefas_projeto_fk\` FOREIGN KEY (\`projeto_id\`) REFERENCES \`projetos_captados\`(\`id\`) ON DELETE CASCADE
  )`,
  `CREATE TABLE \`subtarefas\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`seq\` int NOT NULL,
    \`titulo\` varchar(200) NOT NULL,
    \`status\` varchar(50) NOT NULL DEFAULT 'pending',
    CONSTRAINT \`subtarefas_id\` PRIMARY KEY (\`id\`),
    CONSTRAINT \`subtarefas_tarefa_fk\` FOREIGN KEY (\`tarefa_id\`) REFERENCES \`tarefas\`(\`id\`) ON DELETE CASCADE
  )`,
  `CREATE TABLE \`deploy_requests\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`repo_path\` varchar(1000) NOT NULL,
    \`status\` enum('pending','running','succeeded','failed') NOT NULL DEFAULT 'pending',
    CONSTRAINT \`deploy_requests_id\` PRIMARY KEY (\`id\`),
    CONSTRAINT \`deploy_requests_tarefa_unique\` UNIQUE (\`tarefa_id\`),
    CONSTRAINT \`deploy_requests_tarefa_fk\` FOREIGN KEY (\`tarefa_id\`) REFERENCES \`tarefas\`(\`id\`) ON DELETE CASCADE
  )`,
  `CREATE TABLE \`task_runtime_facts\` (
    \`tarefa_id\` bigint unsigned NOT NULL,
    \`integration_confirmed_at\` timestamp NULL DEFAULT NULL,
    \`terminal_status\` varchar(30) DEFAULT NULL,
    CONSTRAINT \`task_runtime_facts_tarefa_pk\` PRIMARY KEY (\`tarefa_id\`),
    CONSTRAINT \`task_runtime_facts_tarefa_fk\` FOREIGN KEY (\`tarefa_id\`) REFERENCES \`tarefas\`(\`id\`) ON DELETE CASCADE
  )`,
  // Espelho de projects/gerenteagentes/schema.ts (subtarefa 4 — reincidência).
  `CREATE TABLE \`tarefa_eventos\` (
    \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
    \`tarefa_id\` bigint unsigned DEFAULT NULL,
    \`tarefa_external_id\` varchar(64) DEFAULT NULL,
    \`evento\` varchar(40) NOT NULL,
    \`ator\` varchar(255) NOT NULL,
    \`origem\` varchar(40) NOT NULL,
    \`payload\` json DEFAULT NULL,
    \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT \`tarefa_eventos_id\` PRIMARY KEY (\`id\`),
    KEY \`tarefa_eventos_tarefa_idx\` (\`tarefa_id\`)
  )`,
]

describe.skipIf(!mysqlHost || !mysqlRootSenha)(
  "GestaoGlobalTasksRepository — dedupe por ocorrência no MySQL real",
  () => {
    const SCRATCH = `teste_gg_dedupe_${process.pid}_${Date.now().toString(36)}`;

    let pool: mysql.Pool | null = null;

    beforeAll(async () => {
      try {
        const sonda = await mysql.createConnection({
          host: mysqlHost,
          port: mysqlPort,
          user: "root",
          password: mysqlRootSenha,
          connectTimeout: 5_000,
        });
        await sonda.end();
      } catch {
        return; // sem banco vivo os testes falhariam com clareza na conexão.
      }
      const servidor = await mysql.createConnection({
        host: mysqlHost,
        port: mysqlPort,
        user: "root",
        password: mysqlRootSenha,
      });
      try {
        await servidor.query(`CREATE DATABASE \`${SCRATCH}\``);
      } finally {
        await servidor.end();
      }
      pool = mysql.createPool({
        host: mysqlHost,
        port: mysqlPort,
        user: "root",
        password: mysqlRootSenha,
        database: SCRATCH,
        connectionLimit: 4,
      });
      for (const ddl of DDL_TABELAS) {
        await pool.execute(ddl);
      }

    }, 240_000);

    afterAll(async () => {
      if (!pool) return;
      await pool.end().catch(() => undefined);
      const servidor = await mysql.createConnection({
        host: mysqlHost,
        port: mysqlPort,
        user: "root",
        password: mysqlRootSenha,
      }).catch(() => null);
      if (!servidor) return;
      try {
        await servidor.query(`DROP DATABASE IF EXISTS \`${SCRATCH}\``);
      } finally {
        await servidor.end().catch(() => undefined);
      }
    });

    function fabrica(): GestaoGlobalTasksRepository {
      const db = drizzle(pool!); // mode default — o repositório só usa select/insert.
      const factory = { obter: async () => db };
      return new GestaoGlobalTasksRepository(
        factory as unknown as ProjectDbFactory,
      );
    }

    /**
     * Plataforma-id sequencial (único por execução do arquivo). O sorteio
     * anterior (`9100 + random(800)`) colidia entre os ~8 projetos da spec
     * (~3,7% por execução); como `resolverProjetoCaptado` usa LIMIT 1 sem
     * ORDER, a colisão fazia o resolver devolver o projeto irmão e a tarefa
     * nova nascer sob outro `projeto_id` — flake "expected 1 to be 2".
     */
    let proximoPlataformaId = 9100;

    /** Projeto captado de teste — `plataforma_projeto_id` é a chave do resolver. */
    async function inserirProjeto(slug: string): Promise<{ id: number; plataformaId: number }> {
      const plataformaId = proximoPlataformaId++;
      const [resultado] = await pool!.execute(
        "INSERT INTO projetos_captados (nome, slug, ativo, plataforma_projeto_id) VALUES (?, ?, TRUE, ?)",
        [`ZZ Dedupe ${slug}`, slug, plataformaId],
      );
      return { id: Number((resultado as { insertId: number }).insertId), plataformaId };
    }

    interface OpcoesTarefa {
      projetoId: number;
      endpoint: string;
      terminalStatus?: string | null;
      subtarefas?: Array<"pending" | "running" | "verified" | "superseded">;
      deploySucceeded?: boolean;
      integracaoConfirmada?: boolean;
    }

    /** Cria tarefa de desenvolvimento com os fatos operacionais informados.
     *  Tipo alinhado ao que a produção grava desde task-p1-1370 ('desenvolvimento'). */
    async function inserirTarefa(opcoes: OpcoesTarefa): Promise<number> {
      const titulo = tituloTarefaErro(`GET /api/${opcoes.endpoint}`);
      const [resultado] = await pool!.execute(
        "INSERT INTO tarefas (projeto_id, titulo, descricao, tipo) VALUES (?, ?, ?, 'desenvolvimento')",
        [opcoes.projetoId, titulo, `zz spec dedupe ${opcoes.endpoint}`],
      );
      const taskId = Number((resultado as { insertId: number }).insertId);

      for (const status of opcoes.subtarefas ?? []) {
        await pool!.execute(
          "INSERT INTO subtarefas (tarefa_id, seq, titulo, status) VALUES (?, 1, ?, ?)",
          [taskId, `subtarefa zz ${status}`, status],
        );
      }

      if (opcoes.deploySucceeded) {
        await pool!.execute(
          "INSERT INTO deploy_requests (tarefa_id, repo_path, status) VALUES (?, '/tmp/zz', 'succeeded')",
          [taskId],
        );
      }

      // Linha de fatos só quando há fato terminal ou integração confirmada; sem linha = em aberto.
      if (opcoes.terminalStatus !== undefined || opcoes.integracaoConfirmada) {
        await pool!.execute(
          `INSERT INTO task_runtime_facts (tarefa_id, terminal_status, integration_confirmed_at)
           VALUES (?, ?, ?)`,
          [taskId, opcoes.terminalStatus ?? null, opcoes.integracaoConfirmada ? new Date() : null],
        );
      }

      return taskId;
    }

    async function contarTarefasDoEndpoint(projetoId: number, endpoint: string): Promise<number> {
      const [linhas] = await pool!.query<Array<RowDataPacket & { total: number }>>(
        "SELECT COUNT(*) AS total FROM tarefas WHERE projeto_id = ? AND titulo = ?",
        [projetoId, tituloTarefaErro(`GET /api/${endpoint}`)],
      );
      return Number(linhas[0]?.total ?? 0);
    }

    it("verificação encerrada por veredito (completed + 0 subtarefas) NÃO bloqueia: abre NOVA detecção", async () => {
      const repo = fabrica();
      const projeto = await inserirProjeto("zz-dedupe-veredito");
      await inserirTarefa({ projetoId: projeto.id, endpoint: "prompts/1347", terminalStatus: "completed" });

      expect(await contarTarefasDoEndpoint(projeto.id, "prompts/1347")).toBe(1);

      const criada = await repo.criarTarefaErro({
        projetoId: projeto.plataformaId,
        endpoint: "GET /api/prompts/1347",
        status: 400,
        message: "reincidência após veredito confirmado sem correção",
      });

      // NOVA tarefa — não deduplicada para a encerrada por veredito puro.
      expect(criada).toBeDefined();
      expect(await contarTarefasDoEndpoint(projeto.id, "prompts/1347")).toBe(2);
    }, 60_000);

    it("verificação ainda em aberto continua deduplicando para a existente", async () => {
      const repo = fabrica();
      const projeto = await inserirProjeto("zz-dedupe-aberta");
      const idExistente = await inserirTarefa({ projetoId: projeto.id, endpoint: "aberta/x" });

      const tarefa = await repo.criarTarefaErro({
        projetoId: projeto.plataformaId,
        endpoint: "GET /api/aberta/x",
        status: 500,
        message: "erro repetido com verificação em aberto",
      });

      expect(tarefa?.id).toBe(idExistente);
      expect(await contarTarefasDoEndpoint(projeto.id, "aberta/x")).toBe(1);
    }, 60_000);

    it("correção em aberto derivada de verificação mantém a ocorrência ativa (sem segunda paralela)", async () => {
      const repo = fabrica();
      const projeto = await inserirProjeto("zz-dedupe-correcao");
      // Verificação completed COM subtarefas pendentes = virou correção em andamento.
      await inserirTarefa({
        projetoId: projeto.id,
        endpoint: "correcao/y",
        terminalStatus: "completed",
        subtarefas: ["pending"],
      });

      const tarefa = await repo.criarTarefaErro({
        projetoId: projeto.plataformaId,
        endpoint: "GET /api/correcao/y",
        status: 500,
        message: "reincidência enquanto há correção em aberto",
      });

      // Deduplica para a existente — NÃO abre tarefa paralela nem nova detecção.
      expect(tarefa).toBeDefined();
      expect(await contarTarefasDoEndpoint(projeto.id, "correcao/y")).toBe(1);
    }, 60_000);

    it.each(["cancelled", "failed", "motor_fix"])(
      "critério antigo inalterado: terminal_status=%s encerra a ocorrência (novo erro abre NOVA detecção)",
      async (terminal) => {
        const repo = fabrica();
        const projeto = await inserirProjeto(`zz-dedupe-${terminal}`);
        await inserirTarefa({ projetoId: projeto.id, endpoint: `legado/${terminal}`, terminalStatus: terminal });

        const criada = await repo.criarTarefaErro({
          projetoId: projeto.plataformaId,
          endpoint: `GET /api/legado/${terminal}`,
          status: 500,
          message: "novo erro após fechamento legado",
        });

        expect(criada).toBeDefined();
        expect(await contarTarefasDoEndpoint(projeto.id, `legado/${terminal}`)).toBe(2);
      },
      60_000,
    );

    it("critério antigo inalterado: deploy succeeded + linha de facts encerra a ocorrência (query vigente só avalia facts)", async () => {
      // A query do repositório tem limitação pré-existente (fora deste escopo): o bloco inteiro está sob WHERE f.tarefa_id=..., então sem linha em task_runtime_facts nada fecha — mesmo com deploy_requests.status='succeeded'. Este teste reflete o comportamento REAL da query, não um idealizado.
      const repo = fabrica();
      const projeto = await inserirProjeto("zz-dedupe-deploy");
      // Adiciona também uma linha de facts para que o EXISTS(deploy) seja avaliado.
      await inserirTarefa({ projetoId: projeto.id, endpoint: "deploy/z", deploySucceeded: true, terminalStatus: null });

      const criada = await repo.criarTarefaErro({
        projetoId: projeto.plataformaId,
        endpoint: "GET /api/deploy/z",
        status: 500,
        message: "regressão pós-deploy",
      });

      expect(criada).toBeDefined();
      expect(await contarTarefasDoEndpoint(projeto.id, "deploy/z")).toBe(2);
    }, 60_000);

    it("critério antigo inalterado: integração confirmada + subtarefas todas verificadas encerra a ocorrência", async () => {
      const repo = fabrica();
      const projeto = await inserirProjeto("zz-dedupe-integracao");
      await inserirTarefa({
        projetoId: projeto.id,
        endpoint: "integracao/w",
        integracaoConfirmada: true,
        subtarefas: ["verified"],
      });

      const criada = await repo.criarTarefaErro({
        projetoId: projeto.plataformaId,
        endpoint: "GET /api/integracao/w",
        status: 500,
        message: "novo erro após integração confirmada",
      });

      expect(criada).toBeDefined();
      expect(await contarTarefasDoEndpoint(projeto.id, "integracao/w")).toBe(2);
    }, 60_000);

    it("encontrarPorEndpoint retorna undefined quando a única ocorrência fechou por veredito puro", async () => {
      const repo = fabrica();
      const projeto = await inserirProjeto("zz-dedupe-find");
      await inserirTarefa({ projetoId: projeto.id, endpoint: "find/v", terminalStatus: "completed" });

      // encontrarPorEndpoint recebe o título canônico do endpoint; sem ocorrência ativa → undefined.
      const encontrado = await repo.encontrarPorEndpoint(
        tituloTarefaErro("GET /api/find/v"),
        projeto.id,
      );

      expect(encontrado).toBeUndefined();
    }, 60_000);

    // ==========================================================================
    // Subtarefa 4 — reincidência enquanto a correção está em aberto
    // (verificacao-confirmada-gera-correcao-1).
    // ==========================================================================

    interface OpcoesCorrecao {
      /** projeto da correção (default = projeto da ocorrência; cross-project quando difere). */
      projetoCorrecaoId?: number;
      terminalStatus?: string | null;
      deployStatus?: "pending" | "running" | "succeeded" | "failed";
      integracaoConfirmada?: boolean;
      subtarefas?: Array<"pending" | "verified" | "superseded">;
      /** evento verification_recurrence pré-existente com esta contagem. */
      reincidenciaPreexistente?: number;
    }

    /**
     * Simula o desfecho do roteamento: verificação `ocorrenciaId` (encerrada por
     * veredito) ganha tarefa de correção PAUSADA com título PRÓPRIO (padrão
     * `buildRoutedTaskTitle` — nunca o título da detecção) e vínculo
     * `verification_routing` em tarefa_eventos com external_id determinístico
     * (padrão `applyVerificationRouting`/`routedTaskExternalId`).
     */
    async function rotearCorrecao(
      ocorrenciaId: number,
      projetoOrigemId: number,
      opcoes: OpcoesCorrecao = {},
    ): Promise<number> {
      const projetoCorrecao = opcoes.projetoCorrecaoId ?? projetoOrigemId;
      const [ins] = await pool!.execute(
        "INSERT INTO tarefas (external_id, projeto_id, titulo, descricao, tipo, paused_at, auto_start) VALUES (?, ?, ?, ?, 'desenvolvimento', NOW(), 0)",
        [
          `task-p${projetoCorrecao}-via-origem-${ocorrenciaId}`,
          projetoCorrecao,
          `Corrigir defeito do endpoint #${ocorrenciaId}`,
          "Tarefa de correção criada automaticamente pelo Motor (zz spec)",
        ],
      );
      const correcaoId = Number((ins as { insertId: number }).insertId);

      await pool!.execute(
        `INSERT INTO tarefa_eventos (tarefa_id, tarefa_external_id, evento, ator, origem, payload)
         VALUES (?, NULL, 'verification_routing', 'motor-v3', 'motor', ?)`,
        [
          ocorrenciaId,
          JSON.stringify({
            routedTaskId: correcaoId,
            routedTaskExternalId: `task-p${projetoCorrecao}-via-origem-${ocorrenciaId}`,
            targetProjectId: projetoCorrecao,
            targetProjectSlug: "zz",
            verdict: "defeito real confirmado",
          }),
        ],
      );

      for (const status of opcoes.subtarefas ?? []) {
        await pool!.execute(
          "INSERT INTO subtarefas (tarefa_id, seq, titulo, status) VALUES (?, 1, ?, ?)",
          [correcaoId, `subtarefa zz ${status}`, status],
        );
      }
      if (opcoes.deployStatus) {
        await pool!.execute(
          "INSERT INTO deploy_requests (tarefa_id, repo_path, status) VALUES (?, '/tmp/zz', ?)",
          [correcaoId, opcoes.deployStatus],
        );
      }
      if (
        opcoes.terminalStatus !== undefined ||
        opcoes.integracaoConfirmada !== undefined
      ) {
        await pool!.execute(
          "INSERT INTO task_runtime_facts (tarefa_id, terminal_status, integration_confirmed_at) VALUES (?, ?, ?)",
          [
            correcaoId,
            opcoes.terminalStatus ?? null,
            opcoes.integracaoConfirmada ? new Date() : null,
          ],
        );
      }
      if (opcoes.reincidenciaPreexistente !== undefined) {
        await pool!.execute(
          `INSERT INTO tarefa_eventos (tarefa_id, tarefa_external_id, evento, ator, origem, payload)
           VALUES (?, ?, 'verification_recurrence', 'api-error-monitor', 'motor', ?)`,
          [
            correcaoId,
            `task-p${projetoCorrecao}-via-origem-${ocorrenciaId}`,
            JSON.stringify({
              correcaoExternalId: `task-p${projetoCorrecao}-via-origem-${ocorrenciaId}`,
              origemTarefaId: ocorrenciaId,
              contagem: opcoes.reincidenciaPreexistente,
            }),
          ],
        );
      }
      return correcaoId;
    }

    interface PayloadEvento extends RowDataPacket {
      id: number;
      tarefa_id: number;
      payload: { contagem?: number; origemTarefaId?: number } | string | null;
    }

    /** Eventos `verification_recurrence` gravados numa tarefa. */
    async function eventosReincidencia(tarefaId: number): Promise<PayloadEvento[]> {
      const [linhas] = await pool!.query<PayloadEvento[]>(
        "SELECT id, tarefa_id, payload FROM tarefa_eventos WHERE tarefa_id = ? AND evento = 'verification_recurrence' ORDER BY id",
        [tarefaId],
      );
      return linhas.map((l) => ({
        ...l,
        payload: typeof l.payload === "string" ? JSON.parse(l.payload) : l.payload,
      }));
    }

    it("reincidência com correção em aberto (pausada): absorve sem criar tarefa e grava evento na correção", async () => {
      const repo = fabrica();
      const projeto = await inserirProjeto("zz-reinc-aberta");
      const ocorrencia = await inserirTarefa({
        projetoId: projeto.id,
        endpoint: "reincidencia/aberta",
        terminalStatus: "completed",
      });
      const correcao = await rotearCorrecao(ocorrencia, projeto.id);

      const resultado = await repo.criarTarefaErro({
        projetoId: projeto.plataformaId,
        endpoint: "GET /api/reincidencia/aberta",
        status: 400,
        message: "erro voltou enquanto a correção está pausada",
      });

      // Nenhuma tarefa nova; a ocorrência aponta para a CORREÇÃO (título próprio,
      // nunca casaria por matching de título — o achado seguiu o vínculo).
      expect(await contarTarefasDoEndpoint(projeto.id, "reincidencia/aberta")).toBe(1);
      expect(resultado?.id).toBe(correcao);

      const eventos = await eventosReincidencia(correcao);
      expect(eventos).toHaveLength(1);
      expect(eventos[0]?.payload).toMatchObject({
        origemTarefaId: ocorrencia,
        contagem: 1,
        endpoint: "GET /api/reincidencia/aberta",
      });
    }, 60_000);

    it("reincidências repetidas não duplicam tarefas nem eventos e incrementam a contagem", async () => {
      const repo = fabrica();
      const projeto = await inserirProjeto("zz-reinc-multipla");
      const ocorrencia = await inserirTarefa({
        projetoId: projeto.id,
        endpoint: "reincidencia/multipla",
        terminalStatus: "completed",
      });
      const correcao = await rotearCorrecao(ocorrencia, projeto.id);

      for (const mensagem of ["primeiro", "segundo", "terceiro"]) {
        await repo.criarTarefaErro({
          projetoId: projeto.plataformaId,
          endpoint: "GET /api/reincidencia/multipla",
          status: 400,
          message: mensagem,
        });
      }

      expect(await contarTarefasDoEndpoint(projeto.id, "reincidencia/multipla")).toBe(1);
      const eventos = await eventosReincidencia(correcao);
      expect(eventos).toHaveLength(1);
      expect(eventos[0]?.payload?.contagem).toBe(3);
      expect(eventos[0]?.payload).toMatchObject({ ultimoErro: { mensagem: "terceiro" } });
    }, 60_000);

    it("evento canônico pré-existente recebe o incremento na mesma linha (âncora determinística)", async () => {
      const repo = fabrica();
      const projeto = await inserirProjeto("zz-reinc-ancora");
      const ocorrencia = await inserirTarefa({
        projetoId: projeto.id,
        endpoint: "reincidencia/ancora",
        terminalStatus: "completed",
      });
      const correcao = await rotearCorrecao(ocorrencia, projeto.id, {
        reincidenciaPreexistente: 7,
      });

      await repo.criarTarefaErro({
        projetoId: projeto.plataformaId,
        endpoint: "GET /api/reincidencia/ancora",
        status: 500,
        message: "quarta visita",
      });

      const eventos = await eventosReincidencia(correcao);
      expect(eventos).toHaveLength(1); // mesma linha, não uma nova
      expect(eventos[0]?.payload?.contagem).toBe(8);
    }, 60_000);

    it.each(["cancelled", "failed", "motor_fix", "completed"])(
      "correção com desfecho terminal %s nunca recebe reincidência: novo erro abre NOVA detecção",
      async (terminal) => {
        const repo = fabrica();
        const projeto = await inserirProjeto(`zz-reinc-${terminal}`);
        const ocorrencia = await inserirTarefa({
          projetoId: projeto.id,
          endpoint: `reincidencia/terminal-${terminal}`,
          terminalStatus: "completed",
        });
        const correcao = await rotearCorrecao(ocorrencia, projeto.id, {
          terminalStatus: terminal,
        });

        const criada = await repo.criarTarefaErro({
          projetoId: projeto.plataformaId,
          endpoint: `GET /api/reincidencia/terminal-${terminal}`,
          status: 500,
          message: `erro após correção ${terminal}`,
        });

        expect(criada?.id).not.toBe(correcao);
        expect(await contarTarefasDoEndpoint(projeto.id, `reincidencia/terminal-${terminal}`)).toBe(2);
        expect(await eventosReincidencia(correcao)).toHaveLength(0);
      },
      60_000,
    );

    it("correção com deploy succeeded termina a ocorrência: novo erro = regressão, abre nova detecção", async () => {
      const repo = fabrica();
      const projeto = await inserirProjeto("zz-reinc-deployed");
      const ocorrencia = await inserirTarefa({
        projetoId: projeto.id,
        endpoint: "reincidencia/deployed",
        terminalStatus: "completed",
      });
      const correcao = await rotearCorrecao(ocorrencia, projeto.id, {
        deployStatus: "succeeded",
      });

      const criada = await repo.criarTarefaErro({
        projetoId: projeto.plataformaId,
        endpoint: "GET /api/reincidencia/deployed",
        status: 500,
        message: "regressão pós-deploy",
      });

      expect(criada?.id).not.toBe(correcao);
      expect(await contarTarefasDoEndpoint(projeto.id, "reincidencia/deployed")).toBe(2);
      expect(await eventosReincidencia(correcao)).toHaveLength(0);
    }, 60_000);

    it("correção aguardando deploy (deploy pending) NÃO terminou: reincidência é absorvida", async () => {
      const repo = fabrica();
      const projeto = await inserirProjeto("zz-reinc-aguardando");
      const ocorrencia = await inserirTarefa({
        projetoId: projeto.id,
        endpoint: "reincidencia/aguardando",
        terminalStatus: "completed",
      });
      const correcao = await rotearCorrecao(ocorrencia, projeto.id, {
        deployStatus: "pending",
        subtarefas: ["verified"],
      });

      const resultado = await repo.criarTarefaErro({
        projetoId: projeto.plataformaId,
        endpoint: "GET /api/reincidencia/aguardando",
        status: 500,
        message: "erro continua até o deploy sair",
      });

      expect(resultado?.id).toBe(correcao);
      expect(await contarTarefasDoEndpoint(projeto.id, "reincidencia/aguardando")).toBe(1);
      const eventos = await eventosReincidencia(correcao);
      expect(eventos).toHaveLength(1);
      expect(eventos[0]?.payload?.contagem).toBe(1);
    }, 60_000);

    it("correção integrada com todas as subtarefas verificadas (sem deploy) está encerrada: nova detecção", async () => {
      const repo = fabrica();
      const projeto = await inserirProjeto("zz-reinc-integrada");
      const ocorrencia = await inserirTarefa({
        projetoId: projeto.id,
        endpoint: "reincidencia/integrada",
        terminalStatus: "completed",
      });
      const correcao = await rotearCorrecao(ocorrencia, projeto.id, {
        integracaoConfirmada: true,
        subtarefas: ["verified"],
      });

      const criada = await repo.criarTarefaErro({
        projetoId: projeto.plataformaId,
        endpoint: "GET /api/reincidencia/integrada",
        status: 500,
        message: "novo erro após integração confirmada",
      });

      expect(criada?.id).not.toBe(correcao);
      expect(await contarTarefasDoEndpoint(projeto.id, "reincidencia/integrada")).toBe(2);
      expect(await eventosReincidencia(correcao)).toHaveLength(0);
    }, 60_000);

    it("correção cross-project em aberto também absorve: evento vai na correção do outro projeto", async () => {
      const repo = fabrica();
      const origem = await inserirProjeto("zz-reinc-origem");
      const destino = await inserirProjeto("zz-reinc-destino");
      const ocorrencia = await inserirTarefa({
        projetoId: origem.id,
        endpoint: "reincidencia/cross",
        terminalStatus: "completed",
      });
      const correcao = await rotearCorrecao(ocorrencia, origem.id, {
        projetoCorrecaoId: destino.id,
      });

      const resultado = await repo.criarTarefaErro({
        projetoId: origem.plataformaId,
        endpoint: "GET /api/reincidencia/cross",
        status: 500,
        message: "defeito é do outro projeto e a correção dele está em aberto",
      });

      expect(resultado?.id).toBe(correcao);
      expect(resultado?.projetoId).toBe(destino.id);
      expect(await contarTarefasDoEndpoint(origem.id, "reincidencia/cross")).toBe(1);
      expect(await contarTarefasDoEndpoint(destino.id, "reincidencia/cross")).toBe(0);
      const eventos = await eventosReincidencia(correcao);
      expect(eventos).toHaveLength(1);
      expect(eventos[0]?.payload).toMatchObject({
        ocorrenciaProjetoId: origem.id,
        origemTarefaId: ocorrencia,
      });
    }, 60_000);

    it("correção em aberto SEM vínculo de roteamento não absorve: nova detecção normal", async () => {
      const repo = fabrica();
      const projeto = await inserirProjeto("zz-reinc-semvinculo");
      await inserirTarefa({
        projetoId: projeto.id,
        endpoint: "reincidencia/semvinculo",
        terminalStatus: "completed",
      });
      // Correção não roteada (sem tarefa_eventos verification_routing): nada a
      // ver com esta ocorrência — a detecção nova deve abrir normalmente.
      await pool!.execute(
        "INSERT INTO tarefas (external_id, projeto_id, titulo, tipo, paused_at) VALUES ('task-zz-solta', ?, 'Correção avulsa', 'desenvolvimento', NOW())",
        [projeto.id],
      );

      const criada = await repo.criarTarefaErro({
        projetoId: projeto.plataformaId,
        endpoint: "GET /api/reincidencia/semvinculo",
        status: 500,
        message: "sem vínculo, sem absorção",
      });

      expect(criada).toBeDefined();
      expect(await contarTarefasDoEndpoint(projeto.id, "reincidencia/semvinculo")).toBe(2);
    }, 60_000);
  },
);
