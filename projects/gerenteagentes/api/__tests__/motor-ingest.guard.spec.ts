// @vitest-environment node
import { describe, expect, it } from "vitest";
import { ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import type { ExecutionContext } from "@nestjs/common";
import { MotorTaskIngestGuard } from "../motor-ingest.guard";
import { EnvService } from "../../../../apps/api/src/config/env.service";

/** Segredo FICTÍCIO de fixture — nenhum teste fixa valor real de segredo. */
const SEGRED = "token-…a-0123";

/** Mock mínimo de ExecutionContext com o cabeçalho dado (ou nenhum). */
function ctxComHeader(authorization?: string): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({
        headers: authorization === undefined ? {} : { authorization },
      }),
    }),
  } as unknown as ExecutionContext;
}

/** Env fake: só o getter que o guard consome, com o valor do fixture. */
function envFake(token: string | null): EnvService {
  return { motorTaskIngestToken: token } as unknown as EnvService;
}

describe("MotorTaskIngestGuard — token de serviço (task-p2-1267)", () => {
  it("aceita Authorization: Bearer <token> igual ao configurado", () => {
    const guard = new MotorTaskIngestGuard(envFake(SEGRED));
    expect(guard.canActivate(ctxComHeader(`Bearer ${SEGRED}`))).toBe(true);
  });

  it("rejeita token divergente com 401 e mensagem genérica", () => {
    const guard = new MotorTaskIngestGuard(envFake(SEGRED));
    let erro: unknown;
    try {
      guard.canActivate(ctxComHeader("Bearer token-incorreto"));
    } catch (e) {
      erro = e;
    }
    expect(erro).toBeInstanceOf(UnauthorizedException);
    const msg = String((erro as Error).message);
    expect(msg).not.toContain(SEGRED);
    expect(JSON.stringify((erro as UnauthorizedException).getResponse())).not.toContain(SEGRED);
  });

  it("rejeita cabeçalho ausente com 401 quando há env configurado", () => {
    const guard = new MotorTaskIngestGuard(envFake(SEGRED));
    expect(() => guard.canActivate(ctxComHeader())).toThrow(UnauthorizedException);
  });

  it("rejeita esquema não-Bearer com 401 (sem ecoar o valor)", () => {
    const guard = new MotorTaskIngestGuard(envFake(SEGRED));
    let erro: unknown;
    try {
      guard.canActivate(ctxComHeader(`Basic ${SEGRED}`));
    } catch (e) {
      erro = e;
    }
    expect(erro).toBeInstanceOf(UnauthorizedException);
    expect(String((erro as Error).message)).not.toContain(SEGRED);
  });

  it("env ausente → 503 mesmo com header válido (nunca aceita sem chave)", () => {
    const guard = new MotorTaskIngestGuard(envFake(null));
    let erro: unknown;
    try {
      guard.canActivate(ctxComHeader(`Bearer ${SEGRED}`));
    } catch (e) {
      erro = e;
    }
    expect(erro).toBeInstanceOf(ServiceUnavailableException);
    expect(String((erro as Error).message)).not.toContain(SEGRED);
  });

  it("env vazio → 503; sem header também → 503 (env é verificado primeiro)", () => {
    const guard = new MotorTaskIngestGuard(envFake(""));
    expect(() => guard.canActivate(ctxComHeader(`Bearer ${SEGRED}`))).toThrow(
      ServiceUnavailableException,
    );
    expect(() => guard.canActivate(ctxComHeader())).toThrow(ServiceUnavailableException);
  });

  it("Bearer com valor vazio → 401 quando há env configurado", () => {
    const guard = new MotorTaskIngestGuard(envFake(SEGRED));
    expect(() => guard.canActivate(ctxComHeader("Bearer "))).toThrow(UnauthorizedException);
  });
});

describe("EnvService.motorTaskIngestToken — opcional por design (sem required)", () => {
  it("retorna null quando a variável não está definida (não lança)", () => {
    const env = new EnvService({ get: () => undefined } as never);
    expect(env.motorTaskIngestToken).toBeNull();
  });

  it("retorna o valor quando definido", () => {
    const env = new EnvService({ get: () => SEGRED } as never);
    expect(env.motorTaskIngestToken).toBe(SEGRED);
  });

  it("preserva a semântica dos getters existentes (required continua lançando)", () => {
    const env = new EnvService({ get: () => undefined } as never);
    expect(() => env.jwtSecret).toThrow(/JWT_SECRET/);
  });
});
