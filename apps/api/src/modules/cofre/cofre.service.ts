/**
 * CofreService — put/get/rotate sobre a tabela `cofre` (macro #11, subtarefa
 * 4 — REQ-NF-005/REQ-I-006/REQ-F-027).
 *
 * Regras da spec materializadas aqui:
 * - Gravação SEMPRE cifra AES-256-GCM via `CofreCrypto` (formato
 *   `iv:tag:ciphertext` base64, `common/crypto/generic.ts`); a linha persiste
 *   apenas ciphertext + metadados (algoritmo, versão, datas).
 * - `rotacionar(chave, novoValor?)` incrementa `versao` e re-cifra — rotação
 *   de segredo e reencrypt de rotação de chave (chave nova em env + leitura
 *   autenticada pela anterior) acontecem sem perda do valor.
 * - Consumo por ponteiro (REQ-I-006): `contas.credencial_ref` e
 *   `provedores_modelos.chave_ref` guardam a `chave` do cofre e são resolvidos
 *   APENAS dentro deste service, no servidor (`resolverPonteiro` e os atalhos
 *   `credencialConta`/`chaveProvedor`). Nenhuma rota HTTP expõe leitura de
 *   valor — só gravação (admin) e listagem de metadados.
 * - Logs: apenas eventos e metadados; plaintext e material de chave são
 *   registrados na redação global e mascarados no logger.
 *
 * O service não abre conexão: `COFRE_REPOSITORIO_RESOLVER` mapeia
 * projetoId → repositório do banco do projeto (produção: ProjectDbFactory;
 * teste: memória).
 */
import { Inject, Injectable, Logger } from "@nestjs/common"
import {
  ALGORITMO_COFRE,
  CHAVE_MAX,
  COFRE_REPOSITORIO_RESOLVER,
  ChaveSegredoInvalidaError,
  SegredoNaoEncontradoError,
  VALOR_MAX,
  ValorSegredoInvalidoError,
  type MetadadoSegredo,
  type RepositorioCofre,
  type ResolvedorRepositorioCofre,
  type StatusChaveCofre,
} from "./cofre-tipos"
import { CofreCrypto } from "./cofre-crypto"

/** `chave` válida: texto imprimível sem espaços nas bordas, 1..128 chars. */
function chaveValida(bruto: unknown): string {
  if (typeof bruto !== "string") throw new ChaveSegredoInvalidaError()
  const chave = bruto.trim()
  if (
    chave.length === 0 ||
    chave.length > CHAVE_MAX ||
    // NUL/controles: quebram LIKE/paths e não são identificador legítimo.
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/.test(chave)
  ) {
    throw new ChaveSegredoInvalidaError()
  }
  return chave
}

/** `valor` válido: string não vazia até 1 MiB — nunca ecoado em erro. */
function valorValido(bruto: unknown): string {
  if (typeof bruto !== "string" || bruto.length === 0 || bruto.length > VALOR_MAX) {
    throw new ValorSegredoInvalidoError()
  }
  return bruto
}

function projetoValido(bruto: unknown): number {
  if (typeof bruto !== "number" || !Number.isSafeInteger(bruto) || bruto <= 0) {
    throw new Error("Projeto inválido para o cofre")
  }
  return bruto
}

@Injectable()
export class CofreService {
  private readonly logger = new Logger(CofreService.name)

  constructor(
    // @Inject explícito: funciona mesmo sem emitDecoratorMetadata (tsx/esbuild).
    @Inject(CofreCrypto) private readonly crypto: CofreCrypto,
    @Inject(COFRE_REPOSITORIO_RESOLVER)
    private readonly resolvedor: ResolvedorRepositorioCofre,
  ) {}

  /**
   * PUT (admin): cria ou substitui o segredo. Substituição incrementa
   * `versao` (rotação de segredo). Retorna apenas metadados.
   */
  async colocar(projetoId: number, chaveBruta: unknown, valorBruto: unknown): Promise<MetadadoSegredo> {
    const chave = chaveValida(chaveBruta)
    const valor = valorValido(valorBruto)
    const repo = await this.repo(projetoValido(projetoId))

    const atual = await repo.buscar(chave)
    const versao = (atual?.versao ?? 0) + 1
    const gravado = await repo.gravar({
      chave,
      valorEncrypted: this.crypto.criptografar(valor),
      algoritmo: ALGORITMO_COFRE,
      versao: Math.max(1, Number.isSafeInteger(versao) ? versao : 1),
    })

    // Log só de metadado: nem valor, nem cifra.
    this.logger.log(`cofre: segredo gravado chave=${gravado.chave} versao=${gravado.versao}`)
    return comoMetadado(gravado)
  }

  /**
   * GET server-side: único caminho que devolve plaintext (para consumo
   * interno — adapters/pipeline de outras subtarefas). NUNCA ligado a rota.
   * Se a cifra ainda pertence à chave anterior (rotação de chave em curso),
   * re-cifra com a atual e incrementa `versao` — retomada sem perda.
   */
  async obter(projetoId: number, chaveBruta: unknown): Promise<string> {
    const chave = chaveValida(chaveBruta)
    const repo = await this.repo(projetoValido(projetoId))

    const linha = await repo.buscar(chave)
    if (!linha) throw new SegredoNaoEncontradoError()

    const { valor, requerReencrypt } = this.crypto.descriptografar(linha.valorEncrypted)
    if (requerReencrypt) {
      await this.reencryptar(repo, linha.chave, linha.versao, valor)
    }
    this.logger.log(`cofre: segredo lido chave=${chave} (valor não logado)`)
    return valor
  }

  /**
   * ROTAÇÃO: `novoValor` presente → substitui o segredo (PUT com versão+1);
   * ausente → re-cifra o valor existente com a chave atual (reencrypt puro,
   * para rotação de chave) mantendo o plaintext. Retorna só metadados.
   */
  async rotacionar(
    projetoId: number,
    chaveBruta: unknown,
    novoValorBruto?: unknown,
  ): Promise<MetadadoSegredo> {
    const chave = chaveValida(chaveBruta)
    const repo = await this.repo(projetoValido(projetoId))

    const atual = await repo.buscar(chave)
    if (!atual) throw new SegredoNaoEncontradoError()

    let valor: string
    if (novoValorBruto !== undefined) {
      valor = valorValido(novoValorBruto)
    } else {
      valor = this.crypto.descriptografar(atual.valorEncrypted).valor
    }

    const versao = Math.max(1, (Number.isSafeInteger(atual.versao) ? atual.versao : 1) + 1)
    const gravado = await repo.gravar({
      chave,
      valorEncrypted: this.crypto.criptografar(valor),
      algoritmo: ALGORITMO_COFRE,
      versao,
    })
    this.logger.log(`cofre: segredo rotacionado chave=${chave} versao=${gravado.versao}`)
    return comoMetadado(gravado)
  }

  /** LISTAGEM: apenas metadados (chave, algoritmo, versao, datas). */
  async listarMetadados(projetoId: number): Promise<MetadadoSegredo[]> {
    const repo = await this.repo(projetoValido(projetoId))
    return repo.listarMetadados()
  }

  /** Metadados de uma chave (sem valor) — 404 domain se inexistente. */
  async metadado(projetoId: number, chaveBruta: unknown): Promise<MetadadoSegredo> {
    const chave = chaveValida(chaveBruta)
    const repo = await this.repo(projetoValido(projetoId))
    const linha = await repo.buscar(chave)
    if (!linha) throw new SegredoNaoEncontradoError()
    return comoMetadado(linha)
  }

  /**
   * EXPURGO (t13 — fechar a dívida "expurgo = t13" de `contas.service`):
   * apaga a cifra da chave do banco do projeto. Desconectar chama isto para
   * o segredo deixar de existir — depois daqui, `obter` da mesma chave dá
   * `SegredoNaoEncontradoError` para sempre (nunca recupera o plaintext).
   * Idempotente: chave ausente devolve `false` sem lançar. Log só metadado.
   */
  async expurgar(projetoId: number, chaveBruta: unknown): Promise<boolean> {
    const chave = chaveValida(chaveBruta)
    const repo = await this.repo(projetoValido(projetoId))
    const removido = await repo.expurgar(chave)
    this.logger.log(
      `cofre: expurgo chave=${chave} removido=${String(removido)}`,
    )
    return removido
  }

  /**
   * Status fino de uma chave (tela de provedores — macro #11, subtarefa 1):
   * `{existe, versao, atualizadoEm}`; inexistente responde `existe: false`
   * (sem 404, sem eco). Nunca toca em `valorEncrypted` — a cifra nem sai do
   * repositório nesta rota (só `buscar` pontual, campos descartados).
   */
  async statusChave(projetoId: number, chaveBruta: unknown): Promise<StatusChaveCofre> {
    const chave = chaveValida(chaveBruta)
    const repo = await this.repo(projetoValido(projetoId))
    const linha = await repo.buscar(chave)
    if (!linha) return { existe: false }
    return { existe: true, versao: linha.versao, atualizadoEm: linha.atualizadoEm }
  }

  // ── Consumo por ponteiro (REQ-I-006) ──────────────────────────────────
  // Ponteiros gravados em `contas.credencial_ref` e
  // `provedores_modelos.chave_ref` são o nome da chave no cofre; resolver é
  // server-side, dentro deste service — nunca uma rota.

  /** Resolve um `credencial_ref`/`chave_ref` (texto do ponteiro) em plaintext. */
  async resolverPonteiro(projetoId: number, ponteiro: unknown): Promise<string> {
    const chave = chaveValida(ponteiro)
    return this.obter(projetoId, chave)
  }

  /** Convenção de chave para credenciais OAuth de conta: `conta/<id>/oauth`. */
  static chaveCredencialConta(contaId: number): string {
    return `conta/${idValido(contaId)}/oauth`
  }

  /** Convenção de chave para API key de provedor/modelo: `provedor/<id>/chave`. */
  static chaveProvedorModelo(provedorId: number): string {
    return `provedor/${idValido(provedorId)}/chave`
  }

  /** `contas.credencial_ref` → segredo OAuth (server-side). */
  async credencialConta(projetoId: number, contaId: number): Promise<string> {
    return this.obter(projetoId, CofreService.chaveCredencialConta(contaId))
  }

  /** `provedores_modelos.chave_ref` → API key (server-side). */
  async chaveProvedor(projetoId: number, provedorId: number): Promise<string> {
    return this.obter(projetoId, CofreService.chaveProvedorModelo(provedorId))
  }

  private async repo(projetoId: number): Promise<RepositorioCofre> {
    return this.resolvedor.paraProjeto(projetoId)
  }

  /**
   * Reencrypt de rotação de chave: grava a cifra da chave nova com versao+1.
   * Falha aqui NÃO derruba a leitura (o plaintext já foi autenticado pela
   * chave anterior; a janela de rotação continua funcional).
   */
  private async reencryptar(
    repo: RepositorioCofre,
    chave: string,
    versaoAtual: number,
    valor: string,
  ): Promise<void> {
    try {
      const versao = Math.max(1, (Number.isSafeInteger(versaoAtual) ? versaoAtual : 1) + 1)
      await repo.gravar({
        chave,
        valorEncrypted: this.crypto.criptografar(valor),
        algoritmo: ALGORITMO_COFRE,
        versao,
      })
      this.logger.log(`cofre: reencrypt (rotação de chave) chave=${chave} versao=${versao}`)
    } catch (erro) {
      this.logger.error(
        `cofre: reencrypt falhou chave=${chave}: ${erro instanceof Error ? erro.name : "erro"}`,
      )
    }
  }
}

function comoMetadado(linha: {
  chave: string
  algoritmo: string
  versao: number
  criadoEm: Date
  atualizadoEm: Date
}): MetadadoSegredo {
  return {
    chave: linha.chave,
    algoritmo: linha.algoritmo,
    versao: linha.versao,
    criadoEm: linha.criadoEm,
    atualizadoEm: linha.atualizadoEm,
  }
}

function idValido(id: unknown): number {
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw new ChaveSegredoInvalidaError()
  }
  return id
}
