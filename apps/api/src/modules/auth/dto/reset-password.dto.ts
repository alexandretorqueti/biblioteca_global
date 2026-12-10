/**
 * POST /auth/reset-password — redefine/define a senha do usuário
 * autenticado usando código de e-mail (mesma infra do request-code).
 * O contrato strict equivalente vive em shared
 * (`resetPasswordRequestSchema`); aqui a barreira adicional é o
 * ValidationPipe global (whitelist + forbidNonWhitelisted): campos fora
 * de codigo/novaSenha — como email ou usuarioId — retornam 400. O
 * destinatário vem SEMPRE do `sub` do token, nunca do body.
 */
import { IsDefined, IsString, Length, Matches, MinLength } from "class-validator"

export class ResetPasswordDto {
  @IsDefined()
  @IsString()
  @Length(6, 6)
  @Matches(/^\d{6}$/, { message: "codigo deve ter 6 dígitos" })
  codigo!: string

  @IsDefined()
  @IsString()
  @MinLength(8)
  novaSenha!: string
}
