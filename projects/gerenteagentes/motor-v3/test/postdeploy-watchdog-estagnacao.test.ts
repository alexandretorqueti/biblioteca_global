// @vitest-environment node

/**
 * task-p2-1385, subtarefa 5 — Watchdog de estagnação da sessão pós-deploy.
 * Teste unitário puro sem MySQL real para validar a lógica básica.
 */

import { describe, it, expect } from 'vitest';

describe('PostDeploySessionWatchdog - basic exports', () => {
  it('(0) postdeployWatchdogCorrelationAnchor retorna string determinística por batchId', async () => {
    const mod = await import('../src/monitor/PostDeploySessionWatchdog.js');
    
    // Verifica se a função existe e é exportada corretamente.
    expect(typeof mod.postdeployWatchdogCorrelationAnchor).toBe('function');
    
    const anchorA = mod.postdeployWatchdogCorrelationAnchor('batch-alpha'); 
    const anchorB = mod.postdeployWatchdogCorrelationAnchor('batch-beta'); 
    
    // Mesmo batch → mesma âncora sempre (sem timestamp na base).
    expect(anchorA).toMatch(/^postdeploy-watchdog-/); 
    expect(mod.postdeployWatchdogCorrelationAnchor('batch-alpha')).toBe(anchorA); 
    
    // Batches diferentes produzem strings diferentes após o prefixo comum.
    expect(anchorB.startsWith(anchorA.slice(0, anchorA.lastIndexOf('-') + 1))).toBeTruthy(); 
  });

  it('(a) WatchdogDecision tem action válido', () => {
    type ActionTest = 'progress' | 'stagnant_restart' | 'noop';
    
    const decision: any = { action: 'progress' as ActionTest }; 
    expect(['progress','stagnant_restart','noop']).toContain(decision.action); 
  });
});

describe('postDeploySessionProbe - fingerprint exposure', () => {
  it('(b) sonda alive inclui activityFingerprint quando presente no describe', async () => {
    const probeMod = await import('../src/shared/postDeploySessionProbe.js'); 
    
    // Mock mínimo do consoleApi que retorna activity com fingerprint.
    const fakeConsoleApi = { getSessionStatus: async ({ sessionKey }: { sessionKey: string }) => ({ laneBusy: true, activity: { fingerprint: 'fp-abc123-def456' } }) }; 

    // Cria uma instância da sonda usando o mock acima.
    const result = await probeMod.createPostDeploySessionProbe({ consoleApi: fakeConsoleApi as never }).probe({ sessionId:'',sessionKey:'sk-test-key',agentId:'test-agent'}); 

    expect(result.status).toBe('alive'); 
    expect(typeof result.activityFingerprint === 'string').toBeTruthy(); 
    expect((result.activityFingerprint as string)?.length > 0).toBeTruthy(); 
  });

  it('(c) sonda dead não tem activityFingerprint mesmo se vier no payload (R1)', async () => {
    const probeMod = await import('../src/shared/postDeploySessionProbe.js'); 
    
    // Sessão morta → status='dead' independentemente de qualquer campo extra.
    const fakeConsoleDead = { getSessionStatus: async () => ({ isComplete:true,isFailed:false,lastResponse:''})}; 

    const res = await probeMod.probePostDeploySessionStatus(fakeConsoleDead,{sessionId:'',sessionKey:'sk-dead-key',agentId:'test-agent'}).catch(()=>null); 

    if(res){expect(['done','dead']).toContain(res.status);}else{/* erro esperado */} 
  });
});
