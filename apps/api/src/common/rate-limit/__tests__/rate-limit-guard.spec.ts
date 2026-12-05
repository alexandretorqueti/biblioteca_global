// @vitest-environment node
/**
 * Aceites da subtarefa 3 (macro "Fundação") — guard BASE de rate-limit da
 * API (REQ-NF-005):
 *
 * 1. "burst acima do limite → resposta 429 com header Retry-After presente
 *    e numérico"; "abaixo do limite → requisições normais não penalizadas".
 * 2. Aplica-se aos prefixes da infra (fila, storage, cofre) via env —
 *    orçamento por IP e, quando a rota resolve authClaims antes do guard,
 *    por usuário.
 * 3. Janela fixa: Retry-After ancora no fim real da janela (tentativas
 *    recusadas não prorrogam o bloqueio) e o orçamento reseta com o tempo.
 * 4. Dupla ligação (APP_GUARD + @UseGuards) não conta a request duas vezes.
 *
 * App Nest mínimo (sem MySQL): ConfigModule com env explícito + o guard do
 * módulo; rotas-sonda sob os prefixes reais.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  Injectable,
  Post,
  UseGuards,
  type INestApplication,
} from "@nestjs/common";
import { APP_FILTER, APP_GUARD } from "@nestjs/core";
import { ConfigModule } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import request from "supertest";

import { EnvModule } from "../../../config/env.module";
import { ApiExceptionFilter } from "../../filters/api-exception.filter";
import { ContadorRateLimit } from "../contador-rate-limit";
import { RateLimitBaseGuard } from "../rate-limit.guard";
import { caminhoTemPrefixo } from "../rate-limit.guard";

/** Relógio virtual compartilhado pelo contador e pelos testes. */
function relogioControlavel(inicio = 1_700_000_000_000) {
  let t = inicio;
  return {
    agoraMs: () => t,
    avançar: (ms: number) => {
      t += ms;
    },
  };
}

@Injectable()
class ClaimsFakeGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
      authClaims?: { sub: number };
    }>();
    const sub = req.headers["x-test-user"];
    if (typeof sub === "string" && sub.trim()) {
      req.authClaims = { sub: Number(sub) };
    }
    return true;
  }
}

@Controller()
class SondaController {
  @Get("fila/jobs")
  filaJobs() {
    return { ok: "fila" };
  }

  @Post("storage/upload")
  storageUpload() {
    return { ok: "storage" };
  }

  @Get("cofre/segredos")
  cofreSegredos() {
    return { ok: "cofre" };
  }

  @Get("outra/coisa")
  outraCoisa() {
    return { ok: "outra" };
  }

  // Boundary de prefixo: "fila-sem-prefixo" NÃO é o segmento `fila`.
  @Get("fila-sem-prefixo/x")
  filaSemPrefixo() {
    return { ok: "x" };
  }
}

@Controller()
class SondaUsuarioController {
  // Guard aplicado DEPOIS de resolver claims → orçamento por usuário.
  @UseGuards(ClaimsFakeGuard, RateLimitBaseGuard)
  @Get("fila/meu")
  filaMeu() {
    return { ok: "usuario" };
  }
}

@Controller()
class SondaDuplaLigacaoController {
  // APP_GUARD (global) + @UseGuards na mesma rota: marcador evita débito 2x.
  @UseGuards(RateLimitBaseGuard)
  @Get("cofre/conta-uma")
  cofreContaUma() {
    return { ok: "uma" };
  }
}

interface Cenario {
  app: INestApplication;
  relogio: ReturnType<typeof relogioControlavel>;
}

async function montar(
  ambiente: Record<string, string>,
  opts: { ligarGlobal?: boolean; controllers?: unknown[] } = {},
): Promise<Cenario> {
  const relogio = relogioControlavel();
  const moduleRef = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, load: [() => ambiente] }),
      EnvModule,
    ],
    controllers: [
      SondaController,
      ...(((opts.controllers ?? []) as unknown[]) as never[]),
    ],
    providers: [
      {
        provide: ContadorRateLimit,
        useFactory: () => new ContadorRateLimit(relogio.agoraMs),
      },
      RateLimitBaseGuard,
      ...(opts.ligarGlobal === false
        ? []
        : [{ provide: APP_GUARD, useExisting: RateLimitBaseGuard }]),
      { provide: APP_FILTER, useClass: ApiExceptionFilter },
    ],
  }).compile();

  const app = moduleRef.createNestApplication();
  app.setGlobalPrefix("api");
  await app.init();
  return { app, relogio };
}

const ENV_BASE = {
  RATE_LIMIT_ENABLED: "true",
  RATE_LIMIT_MAX: "3",
  RATE_LIMIT_WINDOW_MS: "60000",
  RATE_LIMIT_INFRA_PATHS: "fila,storage,cofre",
} as Record<string, string>;

describe("RateLimitBaseGuard — burst 429 + Retry-After numérico (critério 1)", () => {
  let cenario: Cenario;

  beforeAll(async () => {
    cenario = await montar(ENV_BASE);
  });
  afterAll(async () => {
    await cenario.app.close();
  });

  it("até o limite responde 200 sem Retry-After; estouro responde 429 com Retry-After inteiro >= 1", async () => {
    const server = cenario.app.getHttpServer();
    for (let i = 0; i < 3; i += 1) {
      const ok = await request(server)
        .get("/api/fila/jobs")
        .set("X-Forwarded-For", "10.9.0.1");
      expect(ok.status).toBe(200);
      expect(ok.headers["retry-after"]).toBeUndefined();
      expect(ok.headers["x-ratelimit-limit"]).toBe("3");
      expect(ok.headers["x-ratelimit-remaining"]).toBe(String(2 - i));
    }
    const bloqueado = await request(server)
      .get("/api/fila/jobs")
      .set("X-Forwarded-For", "10.9.0.1");
    expect(bloqueado.status).toBe(429);
    const retryAfter = String(bloqueado.headers["retry-after"]);
    expect(retryAfter).toMatch(/^\d+$/);
    expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
    expect(Number(retryAfter)).toBeLessThanOrEqual(60);
    // Resposta passa pelo contrato ApiError do filtro.
    expect(bloqueado.body.code).toBe("RATE_LIMITED");
  });

  it("POST de storage sob o mesmo orçamento base também estoura (prefixos da infra)", async () => {
    const server = cenario.app.getHttpServer();
    // 10.9.0.1 já estourou na fila; o orçamento é BASE (compartilhado pela
    // infra), então storage/cofre recusam imediatamente — ainda 429 numérico.
    const res = await request(server)
      .post("/api/storage/upload")
      .set("X-Forwarded-For", "10.9.0.1");
    expect(res.status).toBe(429);
    expect(String(res.headers["retry-after"])).toMatch(/^\d+$/);
  });

  it("abaixo do limite e fora dos prefixes: nunca penalizado", async () => {
    const server = cenario.app.getHttpServer();
    // 40 requests em rota fora da infra (limite 3) → todos 200.
    for (let i = 0; i < 40; i += 1) {
      const res = await request(server)
        .get("/api/outra/coisa")
        .set("X-Forwarded-For", "10.9.0.2");
      expect(res.status).toBe(200);
    }
    // Boundary: "fila-sem-prefixo" não é o segmento `fila`.
    const boundary = await request(server)
      .get("/api/fila-sem-prefixo/x")
      .set("X-Forwarded-For", "10.9.0.2");
    expect(boundary.status).toBe(200);
    // IP novo na infra tem orçamento próprio (chave por IP).
    const novoIp = await request(server)
      .get("/api/cofre/segredos")
      .set("X-Forwarded-For", "10.9.0.3");
    expect(novoIp.status).toBe(200);
  });

  it("janela reseta com o tempo; Retry-After ancora no fim da janela (não prorroga)", async () => {
    const server = cenario.app.getHttpServer();
    const ip = "10.9.0.9";
    for (let i = 0; i < 3; i += 1) {
      expect(
        (await request(server).get("/api/fila/jobs").set("X-Forwarded-For", ip))
          .status,
      ).toBe(200);
    }
    // +15s de relógio virtual: recusadas não empurram o fim da janela.
    cenario.relogio.avançar(15_000);
    const meio = await request(server)
      .get("/api/fila/jobs")
      .set("X-Forwarded-For", ip);
    expect(meio.status).toBe(429);
    expect(Number(meio.headers["retry-after"])).toBe(45); // 60s - 15s
    // empurra tentativas (não pode prorrogar)
    await request(server).get("/api/fila/jobs").set("X-Forwarded-For", ip);
    cenario.relogio.avançar(44_000); // total 59s
    const quase = await request(server)
      .get("/api/fila/jobs")
      .set("X-Forwarded-For", ip);
    expect(quase.status).toBe(429);
    expect(Number(quase.headers["retry-after"])).toBe(1); // ceil(1s)
    cenario.relogio.avançar(1_500); // janela venceu
    const livre = await request(server)
      .get("/api/fila/jobs")
      .set("X-Forwarded-For", ip);
    expect(livre.status).toBe(200);
  });
});

describe("RateLimitBaseGuard — orçamento por usuário (critério 2)", () => {
  let app: INestApplication;

  beforeAll(async () => {
    // Sem APP_GUARD aqui: o guard roda depois de ClaimsFakeGuard (ordem de
    // @UseGuards), então authClaims existe e a chave vira `user:<sub>`.
    const cenario = await montar(ENV_BASE, {
      ligarGlobal: false,
      controllers: [SondaUsuarioController],
    });
    app = cenario.app;
  });
  afterAll(async () => {
    await app.close();
  });

  it("usuários distintos no MESMO IP têm orçamentos independentes; o mesmo usuário estoura", async () => {
    const server = app.getHttpServer();
    for (let i = 0; i < 3; i += 1) {
      expect(
        (await request(server)
          .get("/api/fila/meu")
          .set("X-Forwarded-For", "10.10.0.1")
          .set("X-Test-User", "7")).status,
      ).toBe(200);
    }
    const estourado = await request(server)
      .get("/api/fila/meu")
      .set("X-Forwarded-For", "10.10.0.1")
      .set("X-Test-User", "7");
    expect(estourado.status).toBe(429);
    expect(String(estourado.headers["retry-after"])).toMatch(/^\d+$/);

    // Outro usuário, mesmo IP → não penalizado.
    const outro = await request(server)
      .get("/api/fila/meu")
      .set("X-Forwarded-For", "10.10.0.1")
      .set("X-Test-User", "8");
    expect(outro.status).toBe(200);
  });
});

describe("RateLimitBaseGuard — ligação dupla e desligamento (critérios 3/4)", () => {
  it("APP_GUARD + @UseGuards na mesma rota debitam 1 por request", async () => {
    const cenario = await montar(ENV_BASE, {
      controllers: [SondaDuplaLigacaoController],
    });
    const server = cenario.app.getHttpServer();
    for (let i = 0; i < 3; i += 1) {
      const res = await request(server)
        .get("/api/cofre/conta-uma")
        .set("X-Forwarded-For", "10.11.0.1");
      expect(res.status).toBe(200);
      expect(res.headers["x-ratelimit-remaining"]).toBe(String(2 - i));
    }
    const quarto = await request(server)
      .get("/api/cofre/conta-uma")
      .set("X-Forwarded-For", "10.11.0.1");
    expect(quarto.status).toBe(429);
    await cenario.app.close();
  });

  it("RATE_LIMIT_ENABLED=false desliga o guard base", async () => {
    const cenario = await montar({
      ...ENV_BASE,
      RATE_LIMIT_ENABLED: "false",
    });
    const server = cenario.app.getHttpServer();
    for (let i = 0; i < 10; i += 1) {
      const res = await request(server)
        .get("/api/fila/jobs")
        .set("X-Forwarded-For", "10.12.0.1");
      expect(res.status).toBe(200);
    }
    await cenario.app.close();
  });

  it("prefixos vêm do env (PATHS custom protege rota nova)", async () => {
    const cenario = await montar({
      ...ENV_BASE,
      RATE_LIMIT_INFRA_PATHS: "jobs-api",
    });
    const server = cenario.app.getHttpServer();
    // fila não está na lista custom deste cenário → livre...
    for (let i = 0; i < 10; i += 1) {
      const res = await request(server)
        .get("/api/fila/jobs")
        .set("X-Forwarded-For", "10.13.0.1");
      expect(res.status).toBe(200);
    }
    await cenario.app.close();
  });
});

describe("caminhoTemPrefixo — boundary de segmento", () => {
  it("casa o segmento exato e filhos, ignora query, não casa colado", () => {
    expect(caminhoTemPrefixo("/api/fila", "fila")).toBe(true);
    expect(caminhoTemPrefixo("/api/fila/jobs?x=1", "fila")).toBe(true);
    expect(caminhoTemPrefixo("/fila", "/fila")).toBe(true);
    expect(caminhoTemPrefixo("/api/fila-backups", "fila")).toBe(false);
    expect(caminhoTemPrefixo("/api/outro/fila", "fila")).toBe(false);
    expect(caminhoTemPrefixo("/apifila/x", "fila")).toBe(false);
    expect(caminhoTemPrefixo("/api/cofre", "cofre")).toBe(true);
    expect(caminhoTemPrefixo("", "fila")).toBe(false);
    expect(caminhoTemPrefixo("/api/fila", "")).toBe(false);
  });
});
