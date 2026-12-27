/**
 * POST /auth/ia-token — troca o token estático de env por JWT por projeto.
 * A IA envia Authorization: Bearer <IA_LOCAL_TOKEN>; o body traz apenas o slug.
 */
import { IsDefined, IsNotEmpty, IsString } from "class-validator"

export class TrocarIaTokenDto {
  @IsDefined()
  @IsString()
  @IsNotEmpty()
  projetoSlug!: string
}
