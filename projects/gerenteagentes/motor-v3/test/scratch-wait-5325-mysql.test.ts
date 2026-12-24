// @vitest-environment node
/**
 * Regressão MySQL REAL da espera por slot scratch (bloqueio 5325, 2026-12-16).
 *
 * O bloqueio: dois gates de tarefa paralelos (post_dev 2877 + pre_deploy 2878,
 * 48 cores → até 25 arquivos mysql por run) somaram demanda > 36 no pool
 * `motor_v3_scratch<1 char>`; o helper herdado do 5320 NÃO esperava — 5 suítes
 * morreram em beforeAll e o gate pre_deploy derrubou o deploy da task-p2-1298.
 *
 * Contrato provado aqui (DDL real, sem mock):
 * 1. Estado determinístico (todos os 36 nomes criados POR ESTE TESTE com
 *    tabelas frescas): tentativa com `waitMs: 0` falha alto; com orçamento
 *    default a função ESPERA a liberação agendada e adquire — sem erro cru;
 * 2. Se suítes irmãs impedem o estado determinístico (pool já tem donos), o
 *    teste cai em asserção tolerante: aquisição resolve, ou a falha carrega
 *    o diagnóstico "aguardou … (orçamento Nms)" — NUNCA falha imediata sem
 *    espera (que era a assinatura do bloqueio);
 * 3. Self-clean: nenhuma database do padrão sobrevive.
 *
 * Ambiente: falha alto (sem skip) quando o MySQL não está disponível.
 */
import { createConnection } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  SCRATCH_PREFIX,
  createScratchDatabase,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  scratchAgesSeconds,
  scratchCandidates,
} from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()
const STALE_NEVER_S = Number.MAX_SAFE_INTEGER
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

describe('scratch wait 5325 — contenção de pool com MySQL real', () => {
  let admin: Awaited<ReturnType<typeof createConnection>>
  const ours = new Set<string>()

  beforeAll(async () => {
    admin = await createConnection({ host: env.host, port: env.port, user: env.user, password: env.password, connectTimeout: 10_000 })
  }, 30_000)

  afterAll(async () => {
    for (const name of [...ours]) {
      await admin.query(`DROP DATABASE IF EXISTS \`${name}\``).catch(() => undefined)
    }
    await admin.end().catch(() => undefined)
  })

  /** Cria os nomes livres com marcador fresco (à prova de corrida com irmãs). */
  async function occupyFreeNames(): Promise<{ mine: string[]; preexisting: number }> {
    const ages = await scratchAgesSeconds(admin)
    const mine: string[] = []
    let preexisting = 0
    for (const name of scratchCandidates()) {
      if (ages.has(name)) { preexisting += 1; continue }
      try {
        await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4`)
      } catch (err) {
        if ((err as { code?: string }).code === 'ER_DB_CREATE_EXISTS') { preexisting += 1; continue }
        throw err
      }
      try {
        await admin.query(`CREATE TABLE \`${name}\`.\`_wait5325\` (id INT PRIMARY KEY, at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`)
      } catch {
        // alguém dropou entre o CREATE e o DDL: perde a posse, conta como bloqueado
        ours.delete(name)
        preexisting += 1
        continue
      }
      mine.push(name)
      ours.add(name)
    }
    return { mine, preexisting }
  }

  async function releaseOurs(names: string[]): Promise<void> {
    for (const name of names) {
      await admin.query(`DROP DATABASE IF EXISTS \`${name}\``).catch(() => undefined)
      ours.delete(name)
    }
  }

  /**
   * Tenta o estado determinístico: os 36 nomes existem e TODOS são nossos
   * (nenhuma irmã segurando). Libera o que pegou entre tentativas — nomes de
   * irmãs nunca são dropados por este teste.
   *
   * Orçamento de parede (baseline cockpit-v2-migracao-1, 2026-12-24): sob
   * contenção com gates irmãos no MESMO MySQL (pool nunca esvazia) e CREATE
   * DATABASE a ~1–1,5s, as 12 rodadas chegas a custar >500s e o teste morria
   * por timeout antes de cair no fallback tolerante — que é justamente o
   * caminho desenhado para irmãs ocupando o pool. A tentativa de determinismo
   * vira best-effort com teto de 150s; estourou o teto, cai no fallback.
   */
  async function reachFullOwnOccupation(rounds = 12, budgetMs = 150_000): Promise<boolean> {
    const startedAt = Date.now()
    for (let round = 0; round < rounds; round += 1) {
      const { mine, preexisting } = await occupyFreeNames()
      if (preexisting === 0 && mine.length === 36) return true
      await releaseOurs(mine)
      if (Date.now() - startedAt >= budgetMs) return false
      await sleep(1000)
    }
    return false
  }

  it('pool inteiro ocupado por donos vivos: espera real, nunca falha na hora', async () => {
    const deterministic = await reachFullOwnOccupation()

    if (deterministic) {
      // Assinatura do bloqueio não pode voltar: sem espera, falha ALTO e honesta.
      await expect(createScratchDatabase(env, { staleSeconds: STALE_NEVER_S, waitMs: 0 }))
        .rejects.toThrow(/Não foi possível criar uma database scratch/)

      // Com orçamento default: libera metade dos nomes em ~1s → a função deve
      // ESPERAR e adquirir (era exatamente onde o gate morria).
      const toRelease = [...ours].slice(0, 18)
      const timer = setTimeout(() => { void releaseOurs(toRelease) }, 1000)
      const t0 = Date.now()
      try {
        const got = await createScratchDatabase(env, { staleSeconds: STALE_NEVER_S })
        const elapsed = Date.now() - t0
        expect(got.database.startsWith(SCRATCH_PREFIX)).toBe(true)
        expect(elapsed).toBeGreaterThanOrEqual(500)
        expect(elapsed).toBeLessThan(19_000)
        await dropScratchDatabase(got.admin, got.database)
      } finally {
        clearTimeout(timer)
        await releaseOurs([...ours])
      }
      return
    }

    // Fallback tolerante (suítes irmãs ocupando o pool durante o setup):
    // o contrato mínimo é "espera acontecida ou diagnóstico aguardou" — jamais
    // exceção imediata de CREATE sem espera.
    const { mine } = await occupyFreeNames()
    const t0 = Date.now()
    try {
      const got = await createScratchDatabase(env, { staleSeconds: STALE_NEVER_S, waitMs: 2000 })
      await dropScratchDatabase(got.admin, got.database)
    } catch (err) {
      expect(Date.now() - t0).toBeGreaterThanOrEqual(1500)
      expect(String(err)).toContain('aguardou')
    } finally {
      await releaseOurs(mine)
    }
  // 90s → 240s (baseline cockpit-v2-migracao-1, 2026-12-24): este arquivo ocupa o
  // pool INTEIRO (até 36 CREATE DATABASE ~1,0–1,5s cada no MySQL sob contenção de
  // I/O pós-reboot do host) — o setup determinístico custava ~150–500s, estourando
  // o teto antigo (2× "Test timed out" no gate). Além do teto maior, a tentativa
  // determinística ganhou orçamento de parede (cai no fallback tolerante, que já
  // existia por contrato). Mesma classe da folga em vitest.config.ts; sem skip.
  }, 240_000)

  it('orçamento curto esgotado sob ocupação total: mensagem traz "aguardou … (orçamento Nms)"', async () => {
    const deterministic = await reachFullOwnOccupation()
    if (!deterministic) {
      // Sem estado completo garantido, a asserção exata de esgotamento não é
      // determinística; o caminho de mensagem já é coberto unitariamente em
      // scratch-wait-5325.test.ts. Aqui, prova-se o mínimo: nunca falha <500ms.
      const { mine } = await occupyFreeNames()
      const t0 = Date.now()
      try {
        const got = await createScratchDatabase(env, { staleSeconds: STALE_NEVER_S, waitMs: 1200 })
        await dropScratchDatabase(got.admin, got.database)
      } catch (err) {
        expect(Date.now() - t0).toBeGreaterThanOrEqual(1000)
        expect(String(err)).toContain('aguardou')
      } finally {
        await releaseOurs(mine)
      }
      return
    }
    const t0 = Date.now()
    await expect(createScratchDatabase(env, { staleSeconds: STALE_NEVER_S, waitMs: 600 }))
      .rejects.toThrow(/aguardou \d+ms \(orçamento 600ms\)/)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(500)
    await releaseOurs([...ours])
  }, 240_000)
})
