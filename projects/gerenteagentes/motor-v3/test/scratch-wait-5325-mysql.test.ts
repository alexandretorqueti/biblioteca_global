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
 * 1. Estado determinístico (todos os 36 nomes EM POSSE DESTE TESTE): tentativa
 *    com `waitMs: 0` falha alto; com orçamento default a função ESPERA a
 *    liberação agendada e adquire — sem erro cru;
 * 2. Se suítes irmãs impedem o estado determinístico (pool já tem donos), o
 *    teste cai em asserção tolerante: aquisição resolve, ou a falha carrega
 *    o diagnóstico "aguardou … (orçamento Nms)" — NUNCA falha imediata sem
 *    espera (que era a assinatura do bloqueio);
 * 3. Self-clean: nenhuma database do padrão sobrevive.
 *
 * Posse por named lock (baseline cockpit-v2-migracao-1, 2026-12-24): a ocupação
 * do pool passou a ser feita com `GET_LOCK` por nome (mesma trava de dono que o
 * helper usa desde o bloqueio 5320/5325) em vez de "CREATE DATABASE + tabela
 * marcadora por nome". Motivo medido: sob I/O degradado pós-reboot do host cada
 * CREATE TABLE custa ~1–4s (36 nomes ⇒ ~150s por rodada) e cada DROP DATABASE
 * outros ~1–3s; o arquivo levava 6–10min, estourava o teto de teste e ainda
 * segurava o pool inteiro, derrubando as suítes irmãs por tabela. Com a lock:
 * a posse é barata, o nome ocupado é invisível para `createScratchDatabase`
 * (tryCreate falha por existir + reclaim pula nome com lock em uso), liberar um
 * nome para a espera é só `RELEASE_LOCK` (a database fica sem tabelas ⇒ idade
 * NULL ⇒ o próprio helper a reclaima com DROP+CREATE) e o DROP caro só acontece
 * na limpeza final, em paralelo.
 *
 * Ambiente: falha alto (sem skip) quando o MySQL não está disponível.
 */
import { createConnection, createPool, type Connection, type Pool } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  SCRATCH_PREFIX,
  claimScratchLock,
  createScratchDatabase,
  dropScratchDatabase,
  resolveMotorMySqlEnv,
  scratchCandidates,
  scratchLockName,
} from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()
const STALE_NEVER_S = Number.MAX_SAFE_INTEGER

describe('scratch wait 5325 — contenção de pool com MySQL real', () => {
  let admin: Connection
  let cleanup: Pool
  /** Nomes cuja NAMED LOCK este teste segura agora (= ninguém mais os usa). */
  const ours = new Set<string>()
  /** Nomes cuja database foi CRIADA por este teste (únicos que podem ser dropados). */
  const created = new Set<string>()
  /** Nomes cuja lock soltamos sem dropar (a database pode ter sido reclaimada por irmã). */
  const released = new Set<string>()

  beforeAll(async () => {
    admin = await createConnection({ host: env.host, port: env.port, user: env.user, password: env.password, connectTimeout: 10_000 })
    cleanup = createPool({
      host: env.host, port: env.port, user: env.user, password: env.password, connectionLimit: 6, connectTimeout: 10_000,
    })
  }, 30_000)

  afterAll(async () => {
    // (a) nomes ainda em nossa posse: DROP (paralelo) e só então solta a lock.
    await dropManyAndUnlock([...ours])
    // (b) nomes que soltamos sem dropar: só toca se a lock estiver livre (irmã viva nunca é tocada).
    const reclaimable: string[] = []
    for (const name of [...released]) {
      if (await claimScratchLock(admin, name)) reclaimable.push(name)
    }
    await dropManyAndUnlock(reclaimable)
    released.clear()
    await cleanup.end().catch(() => undefined)
    await admin.end().catch(() => undefined)
  })

  async function unlock(name: string): Promise<void> {
    await admin.query('SELECT RELEASE_LOCK(?)', [scratchLockName(name)]).catch(() => undefined)
  }

  /**
   * DROP em paralelo (I/O caro) e depois solta as locks — sem janela para irmã
   * pegar o nome antes do DROP. Só dropa o que ESTE teste criou: nome que já
   * existia (sobra de run morto adotada por `IF NOT EXISTS`, ou database que uma
   * irmã usa) é apenas liberado — dropá-lo derrubava a irmã com
   * "Unknown database 'motor_v3_scratchX'" no meio do teste dela.
   */
  async function dropManyAndUnlock(names: string[]): Promise<void> {
    if (names.length === 0) return
    const droppable = names.filter((name) => created.has(name))
    await Promise.all(
      droppable.map((name) => cleanup.query(`DROP DATABASE IF EXISTS \`${name}\``).catch(() => undefined)),
    )
    for (const name of names) {
      await unlock(name)
      ours.delete(name)
      created.delete(name)
      released.delete(name)
    }
  }

  /**
   * Passo 1 (barato, sem DDL): tenta a posse dos 36 nomes via named lock. Nome
   * com lock em uso pertence a um run VIVO (irmã) → desiste NA HORA e solta o
   * que pegou: nada é criado nem dropado, então tentar de novo não gera churn.
   */
  async function claimWholePool(): Promise<boolean> {
    const claimed: string[] = []
    for (const name of scratchCandidates()) {
      if (!(await claimScratchLock(admin, name))) {
        for (const got of claimed) await unlock(got)
        return false
      }
      claimed.push(name)
    }
    for (const name of claimed) ours.add(name)
    return true
  }

  /**
   * Passo 2 (só com a posse dos 36 garantida): materializa os nomes que faltam.
   * `IF NOT EXISTS` adota sobra de run morto (lock livre) sem dropar nada.
   */
  async function materializePool(): Promise<string[]> {
    const mine: string[] = []
    for (const name of scratchCandidates()) {
      try {
        await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4`)
        created.add(name)
      } catch (err) {
        if ((err as { code?: string }).code !== 'ER_DB_CREATE_EXISTS') throw err
      }
      mine.push(name)
    }
    return mine
  }

  /**
   * Libera nomes para a espera: solta a lock SEM dropar. A database continua
   * existindo sem tabelas ⇒ idade NULL ⇒ `createScratchDatabase` a reclaima
   * (DROP+CREATE) no próprio ciclo de aquisição. Drops paralelos aqui custariam
   * segundos por nome e comeriam a janela de asserção do teste.
   */
  async function releaseLocks(names: string[]): Promise<void> {
    for (const name of names) {
      await unlock(name)
      ours.delete(name)
      created.delete(name)
      released.add(name)
    }
  }

  /**
   * Tenta o estado determinístico: os 36 nomes estão em NOSSA posse (nenhuma
   * irmã segurando). Nomes de irmãs nunca são tocados; se alguma segura um
   * lock, o teste cai no fallback tolerante na hora (sem rodadas de espera).
   */
  async function reachFullOwnOccupation(): Promise<boolean> {
    if (!(await claimWholePool())) return false
    const mine = await materializePool()
    return mine.length === 36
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
      const timer = setTimeout(() => { void releaseLocks(toRelease) }, 1000)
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
        await dropManyAndUnlock([...ours])
      }
      return
    }

    // Fallback tolerante (suítes irmãs ocupando o pool durante o setup):
    // o contrato mínimo é "espera acontecida ou diagnóstico aguardou" — jamais
    // exceção imediata de CREATE sem espera.
    const t0 = Date.now()
    try {
      const got = await createScratchDatabase(env, { staleSeconds: STALE_NEVER_S, waitMs: 2000 })
      await dropScratchDatabase(got.admin, got.database)
    } catch (err) {
      expect(Date.now() - t0).toBeGreaterThanOrEqual(1500)
      expect(String(err)).toContain('aguardou')
    }
  // 90s → 240s (baseline cockpit-v2-migracao-1, 2026-12-24): o teto cobre a
  // materialização dos 36 nomes sob I/O degradado (CREATE DATABASE ~0,3–1,5s
  // cada) e o DROP paralelo da limpeza; a ocupação em si é por named lock.
  }, 240_000)

  it('orçamento curto esgotado sob ocupação total: mensagem traz "aguardou … (orçamento Nms)"', async () => {
    const deterministic = await reachFullOwnOccupation()
    if (!deterministic) {
      // Sem estado completo garantido, a asserção exata de esgotamento não é
      // determinística; o caminho de mensagem já é coberto unitariamente em
      // scratch-wait-5325.test.ts. Aqui, prova-se o mínimo: nunca falha <500ms.
      const t0 = Date.now()
      try {
        const got = await createScratchDatabase(env, { staleSeconds: STALE_NEVER_S, waitMs: 1200 })
        await dropScratchDatabase(got.admin, got.database)
      } catch (err) {
        expect(Date.now() - t0).toBeGreaterThanOrEqual(1000)
        expect(String(err)).toContain('aguardou')
      }
      return
    }
    const t0 = Date.now()
    await expect(createScratchDatabase(env, { staleSeconds: STALE_NEVER_S, waitMs: 600 }))
      .rejects.toThrow(/aguardou \d+ms \(orçamento 600ms\)/)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(500)
    await dropManyAndUnlock([...ours])
  }, 240_000)
})
