export interface OutputContractDefault {
  key: string
  title: string
  description: string
  schema: Record<string, unknown>
  example: unknown
  instructions: string
}

const subtask = {
  type: "object",
  additionalProperties: false,
  required: ["seq", "titulo", "scope", "acceptance_criteria", "deliverables", "requirements_covered", "depends_on"],
  properties: {
    seq: { type: "integer", minimum: 1 },
    titulo: { type: "string", minLength: 1 },
    scope: { type: "string", minLength: 1 },
    acceptance_criteria: { type: "array", minItems: 1, items: { type: "string" } },
    deliverables: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
    requirements_covered: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
    depends_on: { type: "array", items: { type: "integer", minimum: 1 } },
  },
}

/**
 * Subtarefa do contrato de REVISÃO de plano (chave `analista.revisao_plano`).
 * Espelha `subtask` acima com duas diferenças: `completion_kind` passa a ser
 * obrigatório (enum fechado de `CompletionKind` em motor-v3/src/analysis/AnalystReply.ts)
 * e `justificativa` é opcional — presente somente quando o revisor alterou a item.
 * NÃO reutilizar nem alterar `subtask`: o contrato `analista.plano_ou_perguntas`
 * deve permanecer byte-idêntico (fora de escopo da funcionalidade 9).
 */
const planReviewSubtask = {
  type: "object",
  additionalProperties: false,
  required: ["seq", "titulo", "scope", "acceptance_criteria", "deliverables", "requirements_covered", "depends_on", "completion_kind"],
  properties: {
    seq: { type: "integer", minimum: 1 },
    titulo: { type: "string", minLength: 1 },
    scope: { type: "string", minLength: 1 },
    acceptance_criteria: { type: "array", minItems: 1, items: { type: "string" } },
    deliverables: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
    requirements_covered: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
    depends_on: { type: "array", items: { type: "integer", minimum: 1 } },
    completion_kind: { enum: ["code_change", "analysis", "no_code_change", "external_operation"] },
    justificativa: { type: "string", description: "Obrigatório apenas em subtarefas alteradas/criadas/divididas pelo revisor; curto e objetivo" },
  },
}

/** Slug kebab-case de funcionalidade — mesmo padrão da entidade `funcionalidades` (task-p2-1363). */
const FUNCIONALIDADE_SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/

const funcionalidadeItem = {
  type: "object",
  additionalProperties: false,
  required: ["slug", "nome"],
  properties: {
    slug: { type: "string", pattern: FUNCIONALIDADE_SLUG_PATTERN.source },
    nome: { type: "string", minLength: 1, maxLength: 200 },
    descricao: { type: "string" },
  },
}

const macroTask = {
  type: "object",
  additionalProperties: false,
  required: ["seq", "titulo", "objetivo", "escopo", "aceite", "requisitos", "executor", "depende_de", "auto_start", "risco"],
  properties: {
    seq: { type: "integer", minimum: 1 },
    titulo: { type: "string", minLength: 1 },
    objetivo: { type: "string", minLength: 1 },
    escopo: { type: "string", minLength: 1 },
    aceite: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
    requisitos: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
    executor: { enum: ["biblioteca-global", "agente-projeto"] },
    depende_de: { type: "array", items: { type: "integer", minimum: 1 } },
    auto_start: { type: "boolean" },
    risco: { enum: ["baixo", "medio", "alto"] },
    funcionalidade: { type: "string", pattern: FUNCIONALIDADE_SLUG_PATTERN.source, description: "Slug kebab-case da funcionalidade declarada em \"funcionalidades\" (obrigatório quando o plano declara agrupamento)" },
  },
}

export const OUTPUT_CONTRACT_CATALOG: readonly OutputContractDefault[] = [
  {
    key: "analista.plano_ou_perguntas",
    title: "Plano ou perguntas do analista",
    description: "Resposta da análise inicial e da retomada após esclarecimentos.",
    schema: {
      oneOf: [
        { type: "object", additionalProperties: false, required: ["kind", "verdict", "summary", "evidence"], properties: { kind: { enum: ["verification", "verificacao"] }, verdict: { type: "string", minLength: 1 }, summary: { type: "string", minLength: 1 }, evidence: { type: "array", items: { type: "string" } } } },
        { type: "object", additionalProperties: false, required: ["subtarefas", "requirements", "coverage"], properties: { subtarefas: { type: "array", minItems: 1, maxItems: 10, items: subtask }, requirements: { type: "array", minItems: 1, items: { type: "object", additionalProperties: false, required: ["id", "description"], properties: { id: { type: "string", pattern: "^REQ-[A-Z0-9_-]+$" }, description: { type: "string", minLength: 1 } } } }, coverage: { type: "array", minItems: 1, items: { type: "object", additionalProperties: false, required: ["requirement", "covered_by"], properties: { requirement: { type: "string" }, covered_by: { type: "array", minItems: 1, items: { type: "integer", minimum: 1 } } } } } } },
        { type: "object", additionalProperties: false, required: ["kind", "resumo", "perguntas"], properties: { kind: { const: "perguntas" }, resumo: { type: "string" }, perguntas: { type: "array", minItems: 1, maxItems: 8, items: { type: "string" } } } },
      ],
    },
    example: { kind: "verification", verdict: "Confirmado", summary: "Avaliacao concluida diretamente pelo Analista.", evidence: ["Comando ou artefato consultado"] },
    instructions: 'Responda somente com JSON. Para tarefa do tipo verificacao clara, faça a verificação diretamente, sem criar subtarefas: use {"kind":"verification","verdict":"...","summary":"...","evidence":["..."]}. Se faltar decisão ou houver ambiguidade, use {"kind":"perguntas","resumo":"...","perguntas":["..."]}. Para os demais tipos, um plano exige subtarefas detalhadas e os campos requirements e coverage.',
  },
  {
    key: "analista.revisao_plano",
    title: "Plano revisado pelo revisor de plano",
    description: "Resposta do revisor da etapa de revisão do plano (funcionalidade 9 — revisao-de-plano-analista): o plano COMPLETO do analista devolvido idêntico ou revisado (mais/menos subtarefas). Só após esta resposta o motor materializa as subtarefas.",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["subtarefas", "requirements", "coverage", "estrategia", "resumo_alteracoes"],
      properties: {
        subtarefas: { type: "array", minItems: 1, maxItems: 20, items: planReviewSubtask },
        requirements: { type: "array", minItems: 1, items: { type: "object", additionalProperties: false, required: ["id", "description"], properties: { id: { type: "string", pattern: "^REQ-[A-Z0-9_-]+$" }, description: { type: "string", minLength: 1 } } } },
        coverage: { type: "array", minItems: 1, items: { type: "object", additionalProperties: false, required: ["requirement", "covered_by"], properties: { requirement: { type: "string" }, covered_by: { type: "array", minItems: 1, items: { type: "integer", minimum: 1 } } } } },
        estrategia: {
          type: "object",
          additionalProperties: false,
          required: ["invariantes", "artefatos_compartilhados", "ordem_de_execucao"],
          properties: {
            invariantes: { type: "array", items: { type: "string" } },
            artefatos_compartilhados: { type: "array", items: { type: "string" } },
            ordem_de_execucao: { type: "array", items: { type: "integer", minimum: 1 } },
          },
        },
        resumo_alteracoes: { type: "string", description: "Sempre presente: 'nenhuma' quando o plano foi devolvido sem alterações" },
      },
    },
    example: {
      subtarefas: [
        {
          seq: 1,
          titulo: "Criar migration do contrato de revisão",
          scope: "Adicionar migration idempotente registrando o contrato analista.revisao_plano em prompts_contratos/prompts_contratos_versoes.",
          acceptance_criteria: ["Migration aplicada sem erro", "Reexecução do seed não duplica versão"],
          deliverables: ["migration 0149"],
          requirements_covered: ["REQ-F-001"],
          depends_on: [],
          completion_kind: "code_change",
        },
        {
          seq: 2,
          titulo: "Validar revisão ponta a ponta",
          scope: "Executar a sessão de revisão com plano de exemplo e conferir o JSON devolvido contra o contrato.",
          acceptance_criteria: ["Plano devolvido valida no contrato", "Plano correto é devolvido sem alterações"],
          deliverables: ["teste de contrato"],
          requirements_covered: ["REQ-F-001"],
          depends_on: [1],
          completion_kind: "analysis",
          justificativa: "Dividida do item anterior para isolar a validação do contrato.",
        },
      ],
      requirements: [{ id: "REQ-F-001", description: "Contrato de saída da revisão de plano publicado e validado" }],
      coverage: [{ requirement: "REQ-F-001", covered_by: [1, 2] }],
      estrategia: {
        invariantes: ["Contrato analista.plano_ou_perguntas permanece inalterado"],
        artefatos_compartilhados: ["output-contract-catalog.ts"],
        ordem_de_execucao: [1, 2],
      },
      resumo_alteracoes: "Plano devolvido sem alterações: o revisor confirmou o plano do analista.",
    },
    instructions: 'Responda somente com JSON, sem comentários nem texto ao redor, no contrato do revisor de plano: {"subtarefas":[{"seq":1,"titulo":"...","scope":"...","acceptance_criteria":["..."],"deliverables":["..."],"requirements_covered":["REQ-..."],"depends_on":[],"completion_kind":"code_change|analysis|no_code_change|external_operation","justificativa":"somente em item alterado"}],"requirements":[{"id":"REQ-...","description":"..."}],"coverage":[{"requirement":"REQ-...","covered_by":[1]}],"estrategia":{"invariantes":["..."],"artefatos_compartilhados":["..."],"ordem_de_execucao":[1]},"resumo_alteracoes":"..."}. Devolva o plano COMPLETO revisado no MESMO schema recebido: se o plano estiver correto, devolva-o EXATAMENTE igual (resposta válida e esperada) e use "nenhuma" em resumo_alteracoes. Regras: entre 1 e 20 subtarefas (no máximo 20, no mínimo 1); seq inteiros a partir de 1, estritamente crescentes e sem buracos; depends_on só aponta para seq anteriores (sem ciclo); completion_kind obrigatório em toda subtarefa, um de code_change, analysis, no_code_change, external_operation; justificativa curta apenas nas subtarefas alteradas; resumo_alteracoes sempre presente. NÃO crie subtarefa que não decorra do pedido original.',
  },
  {
    key: "geracao.plano_ou_perguntas",
    title: "Plano macro ou perguntas da geração de projeto",
    description: "Resposta da Geração Macro de tarefas (spec → plano → aprovação): plano de tarefas macro revisável ou perguntas de clarificação, conforme §5 de docs/PROPOSTA-GERACAO-MACRO-TAREFAS.md.",
    schema: {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["kind", "classificacaoSistema", "requerAgenteDedicado", "requisitos", "especificacaoCrud", "funcionalidades", "tarefas", "matrizCobertura", "lacunas", "lacunasBiblioteca", "riscos", "foraDeFase"],
          properties: {
            kind: { const: "plano" },
            classificacaoSistema: { enum: ["100% crud", "misto", "predominantemente custom"] },
            requerAgenteDedicado: { type: "boolean" },
            requisitos: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["id", "texto", "origem", "classificacao"],
                properties: {
                  id: { type: "string", pattern: "^REQ-[A-Z0-9_-]+$" },
                  texto: { type: "string", minLength: 1 },
                  origem: { type: "string", minLength: 1, description: "Seção/trecho da especificação de onde o requisito foi extraído" },
                  classificacao: { enum: ["crud", "custom", "lacuna"] },
                },
              },
            },
            especificacaoCrud: {
              type: "object",
              additionalProperties: false,
              required: ["entidades"],
              properties: {
                entidades: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["nome", "campos"],
                    properties: {
                      nome: { type: "string", minLength: 1 },
                      campos: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
                      mascarasValidacoes: { type: "array", items: { type: "string" } },
                      menu: { type: "string" },
                    },
                  },
                },
                observacoes: { type: "string" },
              },
            },
            funcionalidades: { type: "array", minItems: 0, items: funcionalidadeItem, description: "Agrupamento por capacidade de sistema; toda tarefa referencia exatamente uma slug desta lista (ou lista vazia em plano avulso)", },
            tarefas: { type: "array", minItems: 1, items: macroTask },
            matrizCobertura: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["req", "cobertoPor"],
                properties: {
                  req: { type: "string", minLength: 1 },
                  cobertoPor: { type: "string", minLength: 1, description: "tarefa:<seq> | crud:<entidade> | fora_de_fase" },
                  justificativa: { type: "string" },
                },
              },
            },
            lacunas: { type: "array", items: { type: "string" } },
            lacunasBiblioteca: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["funcionalidade"],
                properties: {
                  funcionalidade: { type: "string", minLength: 1 },
                  req: { type: "string", minLength: 1 },
                  contexto: { type: "string", description: "Por que a biblioteca não cobre nativamente" },
                },
              },
            },
            riscos: { type: "array", items: { type: "string" } },
            foraDeFase: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["req", "motivo"],
                properties: {
                  req: { type: "string", minLength: 1 },
                  motivo: { type: "string", minLength: 1 },
                },
              },
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["kind", "resumo", "perguntas"],
          properties: {
            kind: { const: "perguntas" },
            resumo: { type: "string", minLength: 1 },
            perguntas: { type: "array", minItems: 1, maxItems: 8, items: { type: "string", minLength: 1 } },
          },
        },
      ],
    },
    example: {
      kind: "plano",
      classificacaoSistema: "misto",
      requerAgenteDedicado: true,
      requisitos: [{ id: "REQ-F-001", texto: "Cadastro de colaboradores com CPF e acesso restrito.", origem: "Seção 3 — Requisitos funcionais", classificacao: "crud" }],
      especificacaoCrud: { entidades: [{ nome: "colaborador", campos: ["nome", "cpf", "email"], mascarasValidacoes: ["cpf"], menu: "Cadastros" }], observacoes: "Auth única da plataforma." },
      funcionalidades: [{ slug: "colaboradores-e-acessos", nome: "Colaboradores e acessos", descricao: "Cadastro de colaboradores com acesso restrito." }],
      tarefas: [{ seq: 1, titulo: "Modelo de dados e tenancy", objetivo: "Definir entidades, tenancy e permissões.", escopo: "Entra: schema e config; não entra: telas custom.", aceite: ["Migration aplicada", "RBAC validado"], requisitos: ["REQ-F-001"], executor: "biblioteca-global", depende_de: [], auto_start: true, risco: "medio" , funcionalidade: "colaboradores-e-acessos" }],
      matrizCobertura: [{ req: "REQ-F-001", cobertoPor: "tarefa:1", justificativa: "Modelo de dados cobre o cadastro." }],
      lacunas: [],
      lacunasBiblioteca: [{ funcionalidade: "Visão agrupada por área", req: "REQ-F-009", contexto: "CRUD genérico não agrupa registros por categoria na listagem." }],
      riscos: ["Especificação de integrações ainda incompleta."],
      foraDeFase: [{ req: "REQ-I-002", motivo: "Integração fiscal depende de contrato externo não disponível nesta fase." }],
    },
    instructions: 'Responda somente com um JSON único, sem texto ao redor. Forma "plano" (informação suficiente): {"kind":"plano","classificacaoSistema":"100% crud|misto|predominantemente custom","requerAgenteDedicado":true|false,"requisitos":[{"id":"REQ-F-001","texto":"...","origem":"seção/trecho da spec","classificacao":"crud|custom|lacuna"}],"especificacaoCrud":{"entidades":[{"nome":"...","campos":["..."],"mascarasValidacoes":["..."],"menu":"..."}],"observacoes":"..."},"funcionalidades":[{"slug":"kebab-case","nome":"...","descricao":"opcional"}],"tarefas":[{"seq":1,"titulo":"...","objetivo":"...","escopo":"...","aceite":["..."],"requisitos":["REQ-F-001"],"executor":"biblioteca-global|agente-projeto","depende_de":[],"auto_start":true|false,"risco":"baixo|medio|alto","funcionalidade":"<slug kebab-case declarado em funcionalidades>"}],"matrizCobertura":[{"req":"REQ-F-001","cobertoPor":"tarefa:1|crud:entidade|fora_de_fase","justificativa":"..."}],"lacunas":["..."],"lacunasBiblioteca":[{"funcionalidade":"...","req":"REQ-F-009","contexto":"por que a biblioteca não cobre"}],"riscos":["..."],"foraDeFase":[{"req":"...","motivo":"..."}]}. Forma "perguntas" (somente se faltar informação DECISÓRIA — não presuma): {"kind":"perguntas","resumo":"entendimento atual","perguntas":["..."]} com no máximo 8 perguntas numeradas. Regras: TODO requisito do inventário deve aparecer na matrizCobertura; depende_de expressa ordem topológica linear (apenas seq anteriores); a primeira tarefa da cadeia (menor seq, depende_de vazio) DEVE ter auto_start=true — plano aprovado inicia sem intervenção manual; as demais usam auto_start=false (a ordem de despacho é governada por dependências + retomada automática dos dependentes na conclusão da dependência); se requerAgenteDedicado=false, nenhuma tarefa pode ter executor "agente-projeto"; alvo indicativo de 8 a 15 tarefas macro agrupadas por capacidade de sistema. AGRUAMENTO POR FUNCIONALIDADES: VOCÊ decide o agrupamento — pode colocar TODAS as tarefas do plano em uma ÚNICA funcionalidade ou dividir em VÁRIAS quando o projeto for grande; critério sugerido é a mesma lógica da granularidade (capacidade de sistema/feature): funcionalidade pequena demais vira ruído e grande demais vira monólito de deploy. Toda tarefa deve pertencer a exatamente UMA funcionalidade declarada na lista "funcionalidades" (campo "funcionalidade", slug kebab-case), sem tarefas órfãs e sem funcionalidades declaradas sem nenhuma tarefa; a lista pode ser vazia apenas se NENHUMA tarefa declarar o campo (plano avulso).',
  },
  {
    key: "dev.resultado_execucao",
    title: "Resultado do desenvolvedor",
    description: "Resultado normal, bloqueio, esclarecimento, refutação ou operação de banco fundamentada.",
    schema: { type: "object", required: ["status", "summary"], properties: { status: { enum: ["done", "need_help", "blocked_environment", "premise_incorrect", "database_operation"] }, summary: { type: "string" }, reason: { type: "string" }, question: { type: "string", description: "Obrigatório e objetivo quando status=need_help" }, script_path: { type: "string" }, claim: { type: "string" }, conflict_type: { type: "string" }, evidence: { type: "array", items: { type: "object", required: ["path", "observation"] } }, suggested_revision: { type: "string" } } },
    example: { status: "done", summary: "Alteração implementada e verificada." },
    instructions: 'Responda somente com JSON: {"status":"done|need_help|blocked_environment|premise_incorrect|database_operation","summary":"...","reason":"...","question":"..."}. Quando status=need_help, question é obrigatório e deve ser uma pergunta objetiva que o responsável possa responder; nunca use somente "nenhum arquivo foi alterado". Se a tarefa exigir mudança ou importação de dados, crie uma migration .sql UTF-8 dentro do diretório de migrations do projeto. NUNCA abra conexão MySQL/TCP, procure credenciais ou execute SQL. Responda {"status":"database_operation","summary":"...","script_path":"caminho/relativo da migration"}. A migration será revisada e aplicada no fluxo de deploy. Para premise_incorrect, inclua claim, conflict_type, evidence e suggested_revision.',
  },
  {
    key: "monitor.veredito_gate",
    title: "Veredito de falha do gate",
    description: "Classificação estruturada da causa de uma falha de gate.",
    schema: { type: "object", required: ["verdict", "analysis"], properties: { verdict: { enum: ["agent_can_solve", "code_files_issue", "test_files_issue", "motor_issue"] }, analysis: { type: "string" }, solution: { type: "string" } } },
    example: { verdict: "agent_can_solve", analysis: "Falha localizada na implementação." },
    instructions: 'Responda somente com JSON: {"verdict":"agent_can_solve|code_files_issue|test_files_issue|motor_issue","analysis":"...","solution":"..."}.',
  },
  {
    key: "monitor.veredito_resolucao",
    title: "Veredito de resolução de bloqueio (Monitor-Resolvedor)",
    description: "Contrato de texto da missão monitor.resolucao_bloqueio: resposta em texto simples com headers fixos (um por bloco), parseada pelo MonitorVerdictParser — não é JSON. task-p2-1180 acrescenta os headers do catálogo de soluções: ERRO_RESUMIDO, SOLUCAO_RESUMIDA e SOLUCAO_UTILIZADA_ID. O schema abaixo descreve os campos lógicos; o parser aceita também as formas sem acento (CORRECAO/VALIDACAO).",
    schema: {
      type: "object",
      required: ["STATUS", "ORIGEM", "CAUSA", "CORRECAO", "VALIDACAO", "DEPLOY", "RETOMADA", "MENSAGEM_CHAT", "ERRO_RESUMIDO", "SOLUCAO_RESUMIDA", "SOLUCAO_UTILIZADA_ID"],
      properties: {
        STATUS: { enum: ["RESOLVIDO", "PARCIALMENTE_RESOLVIDO", "NAO_RESOLVIDO"] },
        ORIGEM: { enum: ["DEV", "TESTES_DEV", "MOTOR", "EXTERNO"] },
        CAUSA: { type: "string", minLength: 1, description: "causa técnica confirmada" },
        CORRECAO: { type: "string", minLength: 1, description: "alterações, branches e commits afetados, ou “nenhuma” (header aceita CORREÇÃO)" },
        VALIDACAO: { type: "string", minLength: 1, description: "comandos executados e resultados (header aceita VALIDAÇÃO)" },
        DEPLOY: { type: "string", minLength: 1, description: "deploy executado e resultado, ou “não se aplica”" },
        RETOMADA: { type: "string", minLength: 1, description: "o que a tarefa/o motor deve fazer em seguida" },
        MENSAGEM_CHAT: { type: "string", minLength: 1, description: "mensagem para o chat da tarefa" },
        ERRO_RESUMIDO: { type: "string", maxLength: 500, description: "novo (task-p2-1180): resumo do erro em linguagem simples, ~200 caracteres, contendo a causa; sem segredos e sem logs brutos. Ausente, o parser cai na truncagem de CAUSA (≤500)." },
        SOLUCAO_RESUMIDA: { type: "string", maxLength: 1000, description: "novo (task-p2-1180): resumo da solução em linguagem simples, ~200 caracteres, contendo a correção aplicada; sem segredos e sem logs brutos. Ausente, o parser cai na truncagem de CORREÇÃO (≤1000)." },
        SOLUCAO_UTILIZADA_ID: { anyOf: [{ type: "integer", minimum: 1 }, { const: "NENHUMA" }], description: "novo (task-p2-1180): id numérico da solução reaproveitada do catálogo (motor_error_solutions.id) ou NENHUMA. Valor não numérico/ausente ⇒ usado_existing=false no registro." },
      },
    },
    example: {
      STATUS: "RESOLVIDO",
      ORIGEM: "MOTOR",
      CAUSA: "Job de gate órfão após troca blue-green travava isMotorIdle().",
      CORRECAO: "Reconciliador de jobs obsoletos no boot do motor (commit 1f19ed1).",
      VALIDACAO: "npx vitest run test/test-gate-reconciler.test.ts — verde.",
      DEPLOY: "não se aplica",
      RETOMADA: "Retomar subtarefa de deploy da tarefa 886.",
      MENSAGEM_CHAT: "Bloqueio causado por job órfão; reconciliador reenfileira e a tarefa segue.",
      ERRO_RESUMIDO: "Deploy travava porque um teste de gate antigo ficava claimado por worker morto; nada avançava e a fila entrava em retry infinito.",
      SOLUCAO_RESUMIDA: "No boot, um reconciliador detecta jobs claimados há mais de 20 min e os reenfileira; deploy volta a andar sem intervenção.",
      SOLUCAO_UTILIZADA_ID: "NENHUMA",
    },
    instructions: 'Responda em texto simples (não JSON), com um header por bloco e exatamente nesta ordem: STATUS, ORIGEM, CAUSA, CORREÇÃO, VALIDAÇÃO, DEPLOY, RETOMADA, MENSAGEM_CHAT, ERRO_RESUMIDO, SOLUCAO_RESUMIDA e SOLUCAO_UTILIZADA_ID. ERRO_RESUMIDO e SOLUCAO_RESUMIDA são obrigatórios em todo veredito final (inclusive NAO_RESOLVIDO): linguagem simples, no máximo ~200 caracteres cada, contendo a causa e a correção, sem segredos e sem logs brutos/pilhas — eles alimentam o catálogo de soluções (motor_error_solutions). SOLUCAO_UTILIZADA_ID traz o id numérico da solução registrada reaproveitada (listada no bloco de soluções conhecidas da missão) ou NENHUMA quando nenhuma se aplicou.',
  },
]

export function outputContractDefault(key: string | undefined): OutputContractDefault | undefined {
  return key ? OUTPUT_CONTRACT_CATALOG.find((item) => item.key === key) : undefined
}
