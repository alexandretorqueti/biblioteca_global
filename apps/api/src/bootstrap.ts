/**
 * Configuração comum da aplicação Nest (usada pelo main.ts e pelos testes
 * funcionais, para que ambos exercitem exatamente o mesmo pipeline).
 */
import { ValidationPipe, type INestApplication } from "@nestjs/common"
import { WsAdapter } from "@nestjs/platform-ws"
import { RedactingLogger } from "./common/logs"

export function configureApp(app: INestApplication): INestApplication {
  // Logger global com redação (macro #11, subtarefa 4 — REQ-NF-005): todo
  // texto que passa pelo LoggerService do Nest sai por `redagirTexto` —
  // campos sensíveis e segredos registrados em runtime (plaintext do cofre,
  // material de chave) nunca chegam ao log em claro. O guard opcional existe
  // só para fakes de teste sem `useLogger`; app real sempre tem.
  ;(app as { useLogger?: (logger: unknown) => unknown }).useLogger?.(new RedactingLogger())
  // O realtime da Biblioteca usa WebSocket padrão (ws), não Socket.IO.
  // Este bootstrap também é usado pelos testes funcionais; configurar o
  // adapter aqui evita que o Nest tente carregar Socket.IO implicitamente.
  app.useWebSocketAdapter(new WsAdapter(app))
  app.setGlobalPrefix("api")
  // O front de produção é servido no mesmo host; manter o CORS padrão
  // preserva os consumidores cross-origin existentes. O WebSocket usa
  // cookie automaticamente em conexões same-origin.
  app.enableCors({
    origin: ["https://biblioteca.globaltecnologia.net"],
    credentials: true,
    methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  )
  return app
}
