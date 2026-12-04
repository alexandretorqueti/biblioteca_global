import { Module } from "@nestjs/common"
import { EnvModule } from "../../config/env.module"
import { AuthModule } from "../auth/auth.module"
import { StorageController } from "./storage.controller"
import { StorageService } from "./storage.service"

/**
 * Object storage S3-compatível com versionamento imutável (macro #11,
 * subtarefa 5). Sem DB: estado vive no bucket/volume — restart é seguro.
 * `AuthModule` entra pelo JwtService que os guards das rotas `storage/*`
 * consomem (mesmo wiring do CofreModule); CrudModule NÃO é importado —
 * a ordem das rotas estáticas antes de `:slug/:resource` é do AppModule.
 */
@Module({
  imports: [EnvModule, AuthModule],
  controllers: [StorageController],
  providers: [StorageService],
  exports: [StorageService],
})
export class StorageModule {}
