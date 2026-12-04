/**
 * Guard BASE de rate-limit da infra (macro #11 "Fundação", subtarefa 3 —
 * REQ-NF-005).
 *
 * escopo:
 * - Aplica-se SOMENTE aos prefixes de rota da infra (default: `fila`,
 *   `storage`, `cofre` — env `RATE_LIMIT_INFRA_PATHS`), de modo que os
 *   endpoints de fila/storage/cofre já nascem limitados sem depender de
 *   decorator em controller futuro. Rotas fora dos prefixes nunca são
 *   penalizadas por este guard.
 * - Orçamento POR IP (default) ou POR USUÁRIO (`user:<sub>` quando a request
 *   já tem `authClaims` preenchida — ex.: guard aplicado via `@UseGuards`
 *   depois do JwtAuthGuard no controller). Limite/janela via env.
 * - Estouro → 429 com header `Retry-After` em SEGUNDOS inteiros (>= 1) +
 *   `X-RateLimit-Limit`/`X-RateLimit-Remaining`. A resposta passa pelo
 *   ApiExceptionFilter (code `RATE_LIMITED`).
 * - A mesma request não é contada duas vezes se o guard estiver ligado tanto
 *   como APP_GUARD quanto via `@UseGuards` (marcador na request).
 *
 * NÃO faz parte deste guard: limites específicos de auth (já existem via
 * `AUTH_RATE_LIMIT_*` + `@Throttle`), limites por adapter (fora da subtarefa).
 */
import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Inject,
} from "@nestjs/common";
import { EnvService } from "../../config/env.service";
import { ContadorRateLimit } from "./contador-rate-limit";

/** Marca a request como já consumida pelo guard (evita duplo débito). */
const MARCADOR_REQ = Symbol.for("biblioteca-global.rate-limit-base.consumido");

interface ReqMinimal {
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
  originalUrl?: string;
  url?: string;
  authClaims?: { sub?: number | string } & Record<string, unknown>;
  [MARCADOR_REQ]?: boolean;
}

interface ResMinimal {
  setHeader?: (nome: string, valor: string | number) => unknown;
  header?: (nome: string, valor: string | number) => unknown;
}

/**
 * Prefixo de rota com boundary de segmento: `fila` casa `/api/fila`,
 * `/api/fila/jobs` mas NÃO casa `fila-backups` nem `outro/fila`.
 * O prefixo global `/api` (setGlobalPrefix) é tolerado na normalização.
 */
export function caminhoTemPrefixo(caminho: string, prefixo: string): boolean {
  const p = (prefixo ?? "").trim().replace(/^\/+/, "").replace(/\/+$/, "");
  if (!p) return false;
  let c = (caminho ?? "").split("?")[0] ?? "";
  c = c.replace(/^\/+/, "");
  if (c === "api" || c.startsWith("api/")) {
    c = c.slice(3).replace(/^\/+/, "");
  }
  return c === p || c.startsWith(`${p}/`);
}

/**
 * IP de origem: primeiro valor de `X-Forwarded-For` (a API fica atrás de
 * proxy reverso que define o header — padrão da infra), senão `req.ip`.
 */
export function ipDaReq(req: ReqMinimal | undefined): string {
  const xff = req?.headers?.["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    return xff.split(",")[0]!.trim();
  }
  if (Array.isArray(xff) && xff.length > 0 && String(xff[0]).trim()) {
    return String(xff[0]).split(",")[0]!.trim();
  }
  return req?.ip || "ip-desconhecido";
}

/** Chave do orçamento: identidade autenticada tem precedência sobre IP. */
export function chaveRateLimitDaReq(req: ReqMinimal | undefined): string {
  const sub = req?.authClaims?.sub;
  if (sub !== undefined && sub !== null && String(sub) !== "") {
    return `user:${String(sub)}`;
  }
  return `ip:${ipDaReq(req)}`;
}

@Injectable()
export class RateLimitBaseGuard implements CanActivate {
  constructor(
    // @Inject explícito: funciona mesmo sem emitDecoratorMetadata (tsx/esbuild).
    @Inject(EnvService) private readonly env: EnvService,
    @Inject(ContadorRateLimit) private readonly contador: ContadorRateLimit,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (!this.env.rateLimitEnabled) return true;

    const http = context.switchToHttp();
    const req = http.getRequest<ReqMinimal>();
    if (req?.[MARCADOR_REQ]) return true; // já debitado nesta request

    const caminho = req?.originalUrl ?? req?.url ?? "";
    const prefixo = this.env.rateLimitInfraPaths.find((p) =>
      caminhoTemPrefixo(caminho, p),
    );
    if (!prefixo) return true; // fora do escopo da infra

    const limite = this.env.rateLimitMax;
    const janelaMs = this.env.rateLimitWindowMs;
    const decisao = this.contador.consumir(
      chaveRateLimitDaReq(req),
      limite,
      janelaMs,
    );
    if (req) req[MARCADOR_REQ] = true;

    const res = http.getResponse<ResMinimal>();
    this.definirCabecalho(res, "X-RateLimit-Limit", String(decisao.limite));
    this.definirCabecalho(res, "X-RateLimit-Remaining", String(decisao.restantes));

    if (!decisao.permitido) {
      // Retry-After em segundos inteiros (>= 1), como exige o contrato.
      const segundos = Math.max(1, Math.ceil(decisao.retryAfterMs / 1000));
      this.definirCabecalho(res, "Retry-After", String(segundos));
      throw new HttpException(
        {
          message:
            "Limite de requisições da infra excedido; aguarde o Retry-After.",
          details: `retry-after ${segundos}s`,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return true;
  }

  private definirCabecalho(res: ResMinimal | undefined, nome: string, valor: string): void {
    if (!res) return;
    try {
      if (typeof res.setHeader === "function") res.setHeader(nome, valor);
      else if (typeof res.header === "function") res.header(nome, valor);
    } catch {
      // Resposta já enviada (ex.: streaming): cabeçalho é informativo.
    }
  }
}
