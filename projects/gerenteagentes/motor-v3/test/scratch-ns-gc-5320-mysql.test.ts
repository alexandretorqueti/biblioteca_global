// @vitest-environment node
/**
 * Regressão MySQL REAL do GC de namespace scratch (bloqueio 5320, 2026-12-16).
 *
 * Provas:
 * 1. `createScratchDatabase` cria e `dropScratchDatabase` remove no padrão
 *    `motor_v3_scratch<char>` com o novo algoritmo (varredura dos 36 nomes);
 * 2. `scratchAgesSeconds` enxerga a database criada e reporta idade coerente
 *    (≥ 0, < 60s para um run recém-criado) medida no relógio do servidor;
 * 3. database sem tabelas tem idade NULL (candidata a reclaim imediato);
 * 4. `planScratchReclaim` sobre o estado real: a scratch VIVA do próprio teste
 *    (idade pequena) nunca entra no plano com o stale default, mas entra com
 *    staleSeconds=0 — exatamente a semântica que protege runs concorrentes.
 *
 * Ambiente: falha alto (sem skip) quando o MySQL não está disponível.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  SCRATCH_STALE_DEFAULT_S,
  createScratchDatabase,
  dropScratchDatabase,
  planScratchReclaim,
  resolveMotorMySqlEnv,
  scratchAgesSeconds,
  scratchCandidates,
} from './mysql-regression-support.js'

const env = resolveMotorMySqlEnv()

describe('scratch GC 5320 — reclaim por idade contra MySQL real', () => {
  let created: { database: string; admin: import('mysql2/promise').Connection } | null = null

  beforeAll(async () => {
    created = await createScratchDatabase(env)
    await created.admin.query(`CREATE TABLE \`${created.database}\`.\`_probe\` (id INT PRIMARY KEY)`)
  }, 180_000)

  afterAll(async () => {
    if (created) await dropScratchDatabase(created.admin, created.database).catch(() => undefined)
  })

  it('cria a scratch e a reporta em scratchAgesSeconds com idade pequena', async () => {
    const ages = await scratchAgesSeconds(created!.admin)
    expect(ages.has(created!.database)).toBe(true)
    const age = ages.get(created!.database)
    expect(age).not.toBeNull()
    expect(age!).toBeGreaterThanOrEqual(0)
    expect(age!).toBeLessThan(60)
  })

  it('a scratch viva NÃO é reclaimável com o stale default; com 0s é', async () => {
    const ages = await scratchAgesSeconds(created!.admin)
    expect(planScratchReclaim(ages, SCRATCH_STALE_DEFAULT_S)).not.toContain(created!.database)
    expect(planScratchReclaim(ages, 0)).toContain(created!.database)
  })

  it('database sem tabelas aparece com idade NULL (reclaim imediato permitido)', async () => {
    // Determinístico (2026-12-24, bloqueio 5370): a versão anterior exigia um
    // nome LIVRE entre os 36 candidatos — sob o gate paralelo (16 workers) o
    // pool fica todo ocupado por runs vivos e a asserção `expect(extra)
    // .toBeDefined()` falhava sem nenhuma regressão real (baseline 3742✓/1✗).
    // Agora usa a própria scratch do teste: sem tabelas, information_schema
    // reporta MAX(CREATE_TIME) NULL → idade NULL. `scratchCandidates()` só
    // precisa existir (contrato do pool de 36 nomes).
    expect(scratchCandidates()).toHaveLength(36)
    await created!.admin.query(`DROP TABLE \`${created!.database}\`.\`_probe\``)
    try {
      const ages = await scratchAgesSeconds(created!.admin)
      expect(ages.get(created!.database)).toBeNull()
      expect(planScratchReclaim(ages, SCRATCH_STALE_DEFAULT_S)).toContain(created!.database)
    } finally {
      await created!.admin.query(`CREATE TABLE IF NOT EXISTS \`${created!.database}\`.\`_probe\` (id INT PRIMARY KEY)`)
    }
  })
})
