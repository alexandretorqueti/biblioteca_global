/**
 * Módulo do rate-limit BASE da infra (macro #11, subtarefa 3).
 *
 * Ligação: o AppModule registra `RateLimitBaseGuard` como APP_GUARD (depois
 * do ThrottlerGuard) e importa este módulo. Controllers de fila/storage/cofre
 * recém-criados nascem limitados pelo prefixo configurado; quem quiser
 * orçamento POR USUÁRIO (e não só por IP) aplica `@UseGuards(JwtAuthGuard,
 * RateLimitBaseGuard)` no controller — o marcador da request impede débito
 * duplo quando as duas ligações coexistem.
 */
import { Module } from "@nestjs/common";
import { ContadorRateLimit } from "./contador-rate-limit";
import { RateLimitBaseGuard } from "./rate-limit.guard";

@Module({
  providers: [
    // Singleton do processo: o estado de janelas é compartilhado por todas as
    // execuções do guard (APP_GUARD e @UseGuards).
    { provide: ContadorRateLimit, useFactory: () => new ContadorRateLimit() },
    RateLimitBaseGuard,
  ],
  exports: [ContadorRateLimit, RateLimitBaseGuard],
})
export class RateLimitModule {}
