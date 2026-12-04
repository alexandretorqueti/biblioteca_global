import { Module } from "@nestjs/common"
import { StorageController } from "./storage.controller"
import { StorageService } from "./storage.service"

/**
 * Object storage S3-compatível com versionamento imutável (macro #11,
 * subtarefa 5). Sem DB: estado vive no bucket/volume — restart é seguro.
 */
@Module({
  controllers: [StorageController],
  providers: [StorageService],
  exports: [StorageService],
})
export class StorageModule {}
