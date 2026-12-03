// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  MOTIVO_BLOCO_ROTULOS as ROTULOS_API,
  MOTIVO_BASE_HEAD_INDISPONIVEL,
  ROTULO_BASE_HEAD_INDISPONIVEL,
  avaliarAutorizacaoBloco,
  montarMensagemRecusaAutorizacao,
  parseFlagMotor,
  type FatosAutorizacaoBloco,
  type MotivoRecusaAutorizacao,
} from '../deploy-bloco-motivos';
// Espelhamento direto do contrato canônico do motor (padrão "espelho fiel":
// a API não importa motor-v3 em runtime — só o teste de paridade compara os dois).
import {
  MOTIVO_BLOCO_ROTULOS as ROTULOS_MOTOR,
  evaluateBlockDrain,
  type MotivoBloco,
} from '../../motor-v3/src/deploy/DeployDrainPolicy';
import { createGovernanceFlagResolver } from '../../motor-v3/src/governance/RolloutPolicy';

/**
 * GF10 (subtarefa 4) — paridade motor×API sobre os MESMOS fixtures:
 * 1. a tabela de motivos da API é idêntica à do motor (chaves e rótulos);
 * 2. com HEAD da base conhecido, a decisão da autorização (API) e a decisão de
 *    drenagem (motor, deployAutorizado=true) coincidem em motivos e resultado;
 * 3. a única divergência documentada: baseHead=NULL → motor retém com
 *    `base_dessincronizada`, API recusa com `base_head_indisponivel`;
 * 4. parse da flag MOTOR_FEATURES_ENABLED idêntico ao resolver do motor.
 */

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)

interface Fixture {
  nome: string
  fatos: FatosAutorizacaoBloco
  motivosMotor: MotivoBloco[]
  motivosApi: MotivoRecusaAutorizacao[]
}

const FIXTURES: Fixture[] = [
  {
    nome: 'bloco verde — autoriza/drena',
    fatos: {
      funcionalidade: { status: 'em_andamento', syncState: 'ok', lastSyncedBaseSha: SHA_A },
      tarefas: [{ terminalStatus: 'completed' }, { terminalStatus: 'verified' }, { terminalStatus: 'cancelled' }],
      baseHead: SHA_A,
    },
    motivosMotor: [],
    motivosApi: [],
  },
  {
    nome: 'bloco incompleto (tarefa running)',
    fatos: {
      funcionalidade: { status: 'em_andamento', syncState: 'ok', lastSyncedBaseSha: SHA_A },
      tarefas: [{ terminalStatus: 'completed' }, { terminalStatus: 'running' }],
      baseHead: SHA_A,
    },
    motivosMotor: ['bloco_incompleto'],
    motivosApi: ['bloco_incompleto'],
  },
  {
    nome: 'tarefa sem fato de runtime (NULL = não terminal)',
    fatos: {
      funcionalidade: { status: 'em_andamento', syncState: 'ok', lastSyncedBaseSha: SHA_A },
      tarefas: [{ terminalStatus: null }],
      baseHead: SHA_A,
    },
    motivosMotor: ['bloco_incompleto'],
    motivosApi: ['bloco_incompleto'],
  },
  {
    nome: 'bloco só com cancelled — elegíveis vazio, drena/autoriza',
    fatos: {
      funcionalidade: { status: 'em_andamento', syncState: 'ok', lastSyncedBaseSha: SHA_A },
      tarefas: [{ terminalStatus: 'cancelled' }],
      baseHead: SHA_A,
    },
    motivosMotor: [],
    motivosApi: [],
  },
  {
    nome: 'sync em conflito',
    fatos: {
      funcionalidade: { status: 'em_andamento', syncState: 'conflict', lastSyncedBaseSha: SHA_A },
      tarefas: [{ terminalStatus: 'completed' }],
      baseHead: SHA_A,
    },
    motivosMotor: ['sync_conflict'],
    motivosApi: ['sync_conflict'],
  },
  {
    nome: 'sha divergente do HEAD da base',
    fatos: {
      funcionalidade: { status: 'em_andamento', syncState: 'ok', lastSyncedBaseSha: SHA_B },
      tarefas: [{ terminalStatus: 'completed' }],
      baseHead: SHA_A,
    },
    motivosMotor: ['base_dessincronizada'],
    motivosApi: ['base_dessincronizada'],
  },
  {
    nome: 'nunca sincronizou (sha NULL) com base conhecida',
    fatos: {
      funcionalidade: { status: 'em_andamento', syncState: 'ok', lastSyncedBaseSha: null },
      tarefas: [{ terminalStatus: 'completed' }],
      baseHead: SHA_A,
    },
    motivosMotor: ['base_dessincronizada'],
    motivosApi: ['base_dessincronizada'],
  },
  {
    nome: 'múltiplas falhas simultâneas na ordem canônica',
    fatos: {
      funcionalidade: { status: 'em_andamento', syncState: 'conflict', lastSyncedBaseSha: null },
      tarefas: [{ terminalStatus: 'pending' }],
      baseHead: SHA_A,
    },
    motivosMotor: ['bloco_incompleto', 'sync_conflict', 'base_dessincronizada'],
    motivosApi: ['bloco_incompleto', 'sync_conflict', 'base_dessincronizada'],
  },
  {
    nome: 'funcionalidade concluída — não segura o bloco para sempre',
    fatos: {
      funcionalidade: { status: 'concluida', syncState: 'conflict', lastSyncedBaseSha: null },
      tarefas: [{ terminalStatus: 'running' }],
      baseHead: SHA_A,
    },
    motivosMotor: [],
    motivosApi: [],
  },
  {
    nome: 'base com HEAD desconhecido — divergência documentada (fail-closed da API)',
    fatos: {
      funcionalidade: { status: 'em_andamento', syncState: 'ok', lastSyncedBaseSha: SHA_A },
      tarefas: [{ terminalStatus: 'completed' }],
      baseHead: null,
    },
    motivosMotor: ['base_dessincronizada'],
    motivosApi: [MOTIVO_BASE_HEAD_INDISPONIVEL],
  },
] as Fixture[]

describe('Paridade motor×API — tabela de motivos do bloco (GF10)', () => {
  it('a tabela da API é espelho fiel da tabela do motor (mesmas chaves e rótulos)', () => {
    expect(Object.keys(ROTULOS_API).sort()).toEqual(Object.keys(ROTULOS_MOTOR).sort())
    for (const chave of Object.keys(ROTULOS_MOTOR) as MotivoBloco[]) {
      expect(ROTULOS_API[chave], `rótulo de ${chave}`).toBe(ROTULOS_MOTOR[chave])
    }
    // base_head_indisponivel é EXCLUSIVO da API — nunca entra na tabela canônica.
    expect(Object.keys(ROTULOS_API)).not.toContain(MOTIVO_BASE_HEAD_INDISPONIVEL)
  })

  it.each(FIXTURES)('decisão idêntica sobre o fixture: $nome', ({ fatos, motivosMotor, motivosApi }) => {
    // Motor: drenagem com a autorização recém-concedida (deployAutorizado=true).
    const decisaoMotor = evaluateBlockDrain({
      funcionalidade: { ...fatos.funcionalidade, deployAutorizado: true },
      tarefas: fatos.tarefas,
      baseHead: fatos.baseHead,
    })
    const decisaoApi = avaliarAutorizacaoBloco(fatos)

    expect(decisaoMotor.motivos).toEqual(motivosMotor)
    expect(decisaoApi.motivos).toEqual(motivosApi)
    // O resultado (permitir vs reter/drenar) coincide sempre.
    expect(decisaoApi.permitido).toBe(decisaoMotor.decision === 'drain')
  })

  it('motivo vazio devolve mensagem objetiva com código e rótulo canônicos', () => {
    const mensagem = montarMensagemRecusaAutorizacao(['bloco_incompleto', 'sync_conflict'])
    expect(mensagem).toContain('bloco_incompleto — Há tarefas do bloco ainda não concluídas/verificadas')
    expect(mensagem).toContain('sync_conflict — Funcionalidade em conflito de sincronização com a base')
    expect(montarMensagemRecusaAutorizacao([MOTIVO_BASE_HEAD_INDISPONIVEL]))
      .toContain(`base_head_indisponivel — ${ROTULO_BASE_HEAD_INDISPONIVEL}`)
  })

  it('parse da flag MOTOR_FEATURES_ENABLED coincide com o resolver do motor em todos os tokens', async () => {
    const valores = ['true', 'TRUE', ' true ', '1', 'on', 'yes', 'sim', 'false', '0', '', '  ', 'nao', 'lixo', null, undefined]
    for (const valor of valores) {
      const pool = {
        query: async () => [[{ valor }], []],
      } as never
      const resolverMotor = createGovernanceFlagResolver(pool)
      expect(parseFlagMotor(valor), `valor ${JSON.stringify(valor)}`).toBe(await resolverMotor('MOTOR_FEATURES_ENABLED'))
    }
    // Chave ausente na tabela = desligado nos dois lados.
    const poolVazio = { query: async () => [[], []] } as never
    expect(parseFlagMotor(undefined)).toBe(await createGovernanceFlagResolver(poolVazio)('MOTOR_FEATURES_ENABLED'))
  })
})
