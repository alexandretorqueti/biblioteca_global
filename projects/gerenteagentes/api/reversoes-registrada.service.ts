/**
 * Registro formal de reversões de tarefas/subtarefas já entregues.
 * Subtarefa 2 da tarefa "Reversao formalizada de tarefas deployadas".
 *
 * Garantias deste serviço:
 * - Persiste em `reversoes_registradas` (migration 0144 / seq 1) via drizzle; não importa motor-v3 em runtime — a API roda CommonJS Node16 e o motor é ESM. As regras de validação vêm do espelho local `./reversoes-registradas`, com paridade garantida por testes contra `motor-v3/src/review/ReversionsRepository`.
 * - Idempotência por conteúdo: payload idêntico repetido NÃO duplica linha — retorna o registro existente (`duplicado: true`). Payload diferente cria novo registro. A migration declara explicitamente que dedup é responsabilidade do gravador ("sem UNIQUE constraint").
 * - Zero efeitos colaterais além do próprio registro: sem deploy, rollback, mutação git, enqueue ou chamada ao Motor. Somente INSERT + log estruturado.
 */

import { BadRequestException, Injectable, InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import { Inject } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';

import type { ProjetoDb } from '../../../apps/api/src/modules/crud/project-db.factory';
import { PROJECT_DB_FACTORY, ProjectDbFactory } from '../../../apps/api/src/modules/crud/project-db.factory';

import { tarefas as schemaTarefas, reversoesRegistradas } from '../schema';

import { validarEntradaReversao, type ReversaoNormalizada } from './reversoes-registradas';

/** Linha persistida em `reversoes_registradas` (colunas da migration 0144). */
export interface RegistroReversaoPersistido {
  id: number;
  tarefaId: number;
  subtarefaId: number | null;
  motivo: string;
  commitSha: string | null;
  /** Quem registrou — coluna `registrador`, preenchida com o ator autenticado quando houver. */
  registrador: string;
  /** Quando foi registrado — coluna `created_at` gerada pelo banco (DEFAULT CURRENT_TIMESTAMP), em ISO-8601. */
  createdAt: string;
}

/** Resultado do registro (contrato público do endpoint — ver CONTRATOS_API.md §3.2). */
export interface RegistrarReversaoResultado extends RegistroReversaoPersistido {
  /** true quando já existia linha idêntica e nada foi gravado de novo. */
  duplicado: boolean;
}

/**
 * Linha devolvida pelo drizzle mysql2 — chaves em camelCase (propriedades da
 * tabela), não os nomes de coluna do MySQL. `createdAt` chega como Date ou string.
 */
interface LinhaRegistroDrizzle {
  id?: number | string | null;
  tarefaId?: number | string | null;
  subtarefaId?: number | string | null;
  motivo?: string | null;
  commitSha?: string | null;
  registrador?: string | null;
  createdAt?: unknown;
}

@Injectable()
export class ReversionsRegistradaService {
  private readonly logger = new Logger(ReversionsRegistradaService.name);

  constructor(@Inject(PROJECT_DB_FACTORY) private readonly factory: ProjectDbFactory) {}

  /** Banco do projeto Motor v3 (id fixo 640), mesmo caminho das demais ações da API. */
  private async dbDoMotor(): Promise<ProjetoDb> {
    return await this.factory.obter({ id: 640 });
  }

  /**
   * Registra a reversão formal de uma tarefa/subtarefa. Valida entrada, exige que a tarefa exista, aplica deduplicação por conteúdo e persiste o registro completo com quem/quando/motivo/sha. Não dispara deploy/enqueue/mutação git — apenas grava o fato e loga estruturado.
   */
  async registrar(body: Record<string, unknown>, ator?: string): Promise<RegistrarReversaoResultado> {
    const payload = this.validarBody(body);

    const db = await this.dbDoMotor();

    // A tarefa deve existir antes de gravar qualquer coisa (critério de aceite).
    const [tarefa] = await db.select({ id: schemaTarefas.id }).from(schemaTarefas).where(eq(schemaTarefas.id, payload.tarefaId)).limit(1);
    if (!tarefa) throw new NotFoundException(`Tarefa ${payload.tarefaId} não encontrada`);

    // Dedup por conteúdo ANTES do insert; comparação exatamente com os valores que seriam gravados.
    const existente = await this.buscarPorConteudo(db, payload);
    if (existente) {
      this.logger.log(
        JSON.stringify({
          evento: 'reversao_registrada_duplicada',
          reversao_id: existente.id,
          tarefa_id: payload.tarefaId,
          subtarefa_id: payload.subtarefaId ?? undefined,
          commit_sha: payload.commitSha ?? undefined,
          registrador: ator ?? null,
        }),
      );
      return { ...existente, duplicado: true };
    }

    const registradorNormalizado = typeof ator === 'string' && ator.trim().length > 0 ? ator.slice(0, 255) : null;

    const inserido = await db.insert(reversoesRegistradas).values({
      tarefaId: payload.tarefaId,
      subtarefaId: payload.subtarefaId,
      motivo: payload.motivo,
      commitSha: payload.commitSha,
      registrador: registradorNormalizado,
    });

    const idCriado = Number((inserido as unknown as Array<{ insertId?: number | string }>)[0]?.insertId ?? NaN);

    // Readback pelo id criado — devolve a linha EXATAMENTE como persistida (incluindo created_at do banco), no mesmo padrão do repositório da seq 1. Se o driver não devolver id utilizável ou a leitura falhar, reporta falha honesta em vez de responder com registro inventado.
    if (!Number.isFinite(idCriado)) {
      throw new InternalServerErrorException('reversão registrada mas o INSERT não retornou um id legível');
    }
    const linhasPersistidas = await db.select().from(reversoesRegistradas).where(eq(reversoesRegistradas.id, idCriado)).limit(1);
    const persistida = linhasPersistidas[0] as LinhaRegistroDrizzle | undefined;
    if (!persistida) {
      throw new InternalServerErrorException(`reversão registrada mas não foi possível recuperar o registro (id=${idCriado})`);
    }

    // Log estruturado do evento de reversão registrada. O MOTIVO não entra no log — pode conter dado sensível/digitado livremente.
    this.logger.log(
      JSON.stringify({
        evento: 'reversao_registrada',
        reversao_id: idCriado,
        tarefa_id: payload.tarefaId,
        subtarefa_id: payload.subtarefaId ?? undefined,
        commit_sha: payload.commitSha ?? undefined,
        registrador: registradorNormalizado ?? undefined,
      }),
    );

    return { ...this.paraLinha(persistida, payload), duplicado: false };
  }

  /** Traduz erros da validação compartilhada para HTTP 400 sem gravar nada. */
  private validarBody(body: Record<string, unknown>): ReversaoNormalizada {
    try {
      // O contrato público usa snake_case (`tarefa_id`, `subtarefa_id`, `commit_sha`); camelCase é aceito como alternativa para conveniência interna. Valores são preservados VERBATIM (sem trim/case-fold) para que a deduplicação compare exatamente o que foi gravado.
      const origem = (body ?? {}) as Record<string, unknown>;
      return validarEntradaReversao({
        tarefaId: origem.tarefa_id ?? origem.tarefaId,
        subtarefaId: origem.subtarefa_id ?? origem.subtarefaId,
        motivo: origem.motivo,
        commitSha: origem.commit_sha ?? origem.commitSha,
      });
    } catch (erro) {
      if (erro instanceof TypeError || erro instanceof RangeError) throw new BadRequestException(erro.message);
      throw erro;
    }
  }

  /** Busca linha existente com conteúdo EXATAMENTE igual ao payload normalizado. Retorna a linha persistida ou null quando não há duplicata. */
  private async buscarPorConteudo(db: ProjetoDb, p: ReversaoNormalizada): Promise<RegistroReversaoPersistido | null> {
    const condicoes = [eq(reversoesRegistradas.tarefaId, p.tarefaId), eq(reversoesRegistradas.motivo, p.motivo)];

    // NULL em subtarefa_id/commit_sha exige IS NULL explícito (= NULL nunca casa em SQL).
    if (p.subtarefaId === null) condicoes.push(isNull(reversoesRegistradas.subtarefaId));
    else condicoes.push(eq(reversoesRegistradas.subtarefaId, p.subtarefaId));

    if (p.commitSha === null) condicoes.push(isNull(reversoesRegistradas.commitSha));
    else condicoes.push(eq(reversoesRegistradas.commitSha, p.commitSha));

    const linhas = await db.select().from(reversoesRegistradas).where(and(...condicoes)).limit(1);

    const linha = linhas[0];
    return linha ? this.paraLinha(linha as LinhaRegistroDrizzle, p) : null;
  }

  /** Converte a linha devolvida pelo drizzle (camelCase) para o contrato persistido. */
  private paraLinha(linha: LinhaRegistroDrizzle, fallback: ReversaoNormalizada): RegistroReversaoPersistido {
    const subtarefa = linha.subtarefaId;
    const sha = linha.commitSha;
    const criadoEm = linha.createdAt instanceof Date ? linha.createdAt.toISOString() : String(linha.createdAt ?? '');
    return {
      id: Number(linha.id ?? NaN),
      tarefaId: Number(linha.tarefaId ?? fallback.tarefaId),
      subtarefaId: subtarefa === null || subtarefa === undefined ? null : Number(subtarefa),
      motivo: typeof linha.motivo === 'string' ? linha.motivo : fallback.motivo,
      commitSha: typeof sha === 'string' && sha.length > 0 ? sha : null,
      registrador: typeof linha.registrador === 'string' ? linha.registrador : '',
      createdAt: criadoEm,
    };
  }
}
