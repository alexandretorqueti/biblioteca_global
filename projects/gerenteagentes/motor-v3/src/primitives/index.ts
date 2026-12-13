/**
 * Registry de todas as primitivas do motor-v3
 * 
 * As primitivas são operações atômicas que o motor pode executar.
 * Elas são combinadas em ações (definidas no catálogo) para formar
 * reações a eventos.
 */

import type { PrimitiveDefinition } from './types.js'

// Importa primitivas por domínio
import { setFlag, log } from './control.js'
import { createSession, archiveSession, incrementGeneration, sendMessage, sendFeedback, waitForCompletion, parseReply } from './session.js'
import { cooldownModel, escalateModel } from './model.js'
import { createWorktree, removeWorktree, installDependencies, verifyGit, runBuild, commitChanges, mergeBranch, revertMerge, publishBranch, promoteToBase, checkPaths, renumberMigration } from './git.js'
import { persistPlan, createSubtasks, checkCommits, blockTask, blockSubtask, persistBlocker, unblockSubtask, createTask } from './db.js'
import { pauseAgentQueue, resumeAgentQueue, enqueueDeploy } from './queue.js'
import { featureRevokeAuthorization, featureCreateFixTask, featureBlock, chatNotify } from './feature.js'
import {
  blockTaskEntity,
  blockSubtaskEntity,
  deployBlockTask,
  deployBlockBatch,
  deployIsolateMembers,
  deployMemberConflictAnalysis,
  deployGateFailureIsolation,
} from './governance-block.js'
import { sessionSend, sessionCreate, auditLog, feedEvent } from './review.js'

/**
 * Lista completa de todas as primitivas registradas
 */
export const ALL_PRIMITIVES: PrimitiveDefinition[] = [
  // Controle (2)
  setFlag,
  log,
  
  // Sessão (7)
  createSession,
  archiveSession,
  incrementGeneration,
  sendMessage,
  sendFeedback,
  waitForCompletion,
  parseReply,
  
  // Modelo (2)
  cooldownModel,
  escalateModel,
  
  // Git (11)
  createWorktree,
  removeWorktree,
  installDependencies,
  verifyGit,
  runBuild,
  commitChanges,
  mergeBranch,
  revertMerge,
  publishBranch,
  promoteToBase,
  checkPaths,
  renumberMigration,
  
  // Banco (8)
  persistPlan,
  createSubtasks,
  checkCommits,
  blockTask,
  blockSubtask,
  persistBlocker,
  unblockSubtask,
  createTask,
  
  // Fila (3)
  pauseAgentQueue,
  resumeAgentQueue,
  enqueueDeploy,
  
  // Feature / catálogo §8.3 — GF13 (4)
  featureRevokeAuthorization,
  featureCreateFixTask,
  featureBlock,
  chatNotify,

  // Bloqueio governado — auditoria Catálogo de Eventos (D1/D3/D4/D5, migration 0129) (7)
  blockTaskEntity,
  blockSubtaskEntity,
  deployBlockTask,
  deployBlockBatch,
  deployIsolateMembers,
  deployMemberConflictAnalysis,
  deployGateFailureIsolation,

  // Revisão / catálogo §6 — T9 envelope (4)
  sessionSend,
  sessionCreate,
  auditLog,
  feedEvent,
]

/**
 * Busca primitiva por código
 */
export function getPrimitiveByCode(code: string): PrimitiveDefinition | undefined {
  return ALL_PRIMITIVES.find(p => p.code === code)
}

/**
 * Registra todas as primitivas no ActionExecutor
 */
export function registerAllPrimitives(executor: any): void {
  for (const primitive of ALL_PRIMITIVES) {
    executor.registerPrimitive(primitive.code, primitive.handler)
  }
}

// Exporta tipos
export * from './types.js'

// Exporta primitivas individuais para uso direto se necessário
export * from './control.js'
export * from './session.js'
export * from './model.js'
export * from './git.js'
export * from './db.js'
export * from './queue.js'
export * from './feature.js'
export * from './governance-block.js'
export * from './review.js'
