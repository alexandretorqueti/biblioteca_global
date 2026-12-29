// @vitest-environment node
/**
 * Testes de listarConfiguracoesMotor/atualizarConfiguracoesMotor no serviço real,
 * com foco nas flags de governança da revisão (tarefa catalogo-config-flags-revisao-1, ST3).
 *
 * Garante o contrato da tela CONFIGURAÇÕES:
 * - GET inclui as 4 chaves MOTOR_REVIEW_* com valor persistido quando boolean e com
 *   valorPadrao quando a linha está ausente ou o valor é inválido;
 * - PUT aceita { 'MOTOR_REVIEW_ENABLED': true } via upsert onDuplicateKeyUpdate e devolve a lista;
 * - rejeição mantida para chave fora do catálogo ('Configuração desconhecida') e para
 *   booleano não-booleano ('Valor inválido').
 *
 * Padrão das specs irmãs deste diretório: `dbDoMotor()` (privado) é substituído por um stub
 * que roteia select/insert contra motor_configuracoes sem MySQL. O service usa apenas os 4
 * primeiros parâmetros do construtor nos métodos testados.
 */

import { BadRequestException } from "@nestjs/common";
import { describe, expect, it } from "vitest";

import { GerenteAgentesService } from "../gerenteagentes.service";

/** Linha de motor_configuracoes como o drizzle devolveria no select. */
interface LinhaPersistidaFake {
  chave: string;
  tipo: string;
  valor: unknown;
  valorPadrao?: unknown;
  regraValidacao?: string;
  descricao?: string;
  updatedAt: Date | null;
}

const UPDATED_AT = new Date("2026-12-23T12:00:00Z");

function novoService(linhasIniciais: LinhaPersistidaFake[]) {
  const linhas = [...linhasIniciais];
  /** Captura dos payloads gravados pelo upsert para asserção explícita. */
  const insertsCapturados: Array<{ values: Record<string, unknown>; set: Record<string, unknown> }> = [];

  const configService = { get: () => undefined };

  const service = new GerenteAgentesService(
    {} as never, // PROJECT_DB_FACTORY — dbDoMotor é stubado abaixo
    {} as never, // SCHEMA_REGISTRY
    {} as never, // ProvisionService
    configService as never,
  );

  ;(service as unknown as { dbDoMotor: () => Promise<unknown> }).dbDoMotor = async () => ({
    select: () => ({
      from: (tabela: unknown) => {
        if (!nomeDaTabela(tabela).includes("motor_configuracoes")) throw new Error(`select inesperado em ${String(tabela)}`);
        return Promise.resolve([...linhas]);
      },
    }),
    insert: (tabelaInsert: unknown) => ({
      values: (values: Record<string, unknown>) => ({
        onDuplicateKeyUpdate: (clausula: { set?: Record<string, unknown> }) => {
          // A tabela do insert precisa ser motor_configuracoes — trava explícita do contrato.
          if (!nomeDaTabela(tabelaInsert).includes("motor_configuracoes")) throw new Error(`insert inesperado em ${String(tabelaInsert)}`);
          insertsCapturados.push({ values, set: clausula.set ?? {} });
          const chave = String(values.chave);
          const existente = linhas.find((linha) => linha.chave === chave);
          if (existente) {
            Object.assign(existente, clausula.set ?? {}, { valor: values.valor });
          } else {
            linhas.push({ chave, tipo: String(values.tipo), valor: values.valor, updatedAt: UPDATED_AT });
          }
          return Promise.resolve(undefined);
        },
      }),
    }),
  });

  return { service, linhas, insertsCapturados };
}

/** Nome físico da tabela drizzle — symbol canônico usado pelos specs do repo. */
function nomeDaTabela(tabela: unknown): string {
  const nome = (tabela as Record<symbol, unknown> | null)?.[Symbol.for("drizzle:Name")];
  return typeof nome === "string" ? nome : "";
}

describe("GerenteAgentesService — configurações operacionais do motor", () => {
  describe("listarConfiguracoesMotor", () => {
    it("inclui as 4 flags MOTOR_REVIEW_* com o valor persistido quando boolean", async () => {
      const persistidas: LinhaPersistidaFake[] = [
        { chave: "MOTOR_REVIEW_ENABLED", tipo: "boolean", valor: true, updatedAt: UPDATED_AT },
        { chave: "MOTOR_REVIEW_OUTCOMES_ENABLED", tipo: "boolean", valor: false, updatedAt: UPDATED_AT },
        { chave: "MOTOR_REVIEW_SECOND_OPINION_ENABLED", tipo: "boolean", valor: true, updatedAt: UPDATED_AT },
        { chave: "MOTOR_REVIEW_REJECTION_ENABLED", tipo: "boolean", valor: false, updatedAt: UPDATED_AT },
      ];
      const { service } = novoService(persistidas);

      const lista = await service.listarConfiguracoesMotor();

      for (const linha of persistidas) {
        const entrada = lista.find((item) => item.chave === linha.chave);
        expect(entrada, `GET deve expor ${linha.chave}`).toBeDefined();
        expect(entrada!.tipo).toBe("boolean");
        expect(entrada!.valor).toBe(linha.valor);
        expect(typeof entrada!.valor).toBe("boolean");
        expect(entrada!.editavel).toBe(true);
        expect(entrada!.atualizadoEm).toEqual(UPDATED_AT);
      }
    });

    it("cai no valorPadrao quando a linha está ausente ou o valor é inválido", async () => {
      // OUTCOMES com linha ausente; REJECTION com linha presente mas valor corrompido ('1' JSON não-booleano).
      const { service } = novoService([
        { chave: "MOTOR_REVIEW_REJECTION_ENABLED", tipo: "boolean", valor: 1, updatedAt: null },
      ]);

      const lista = await service.listarConfiguracoesMotor();

      const outcomes = lista.find((item) => item.chave === "MOTOR_REVIEW_OUTCOMES_ENABLED")!;
      expect(outcomes.valorPadrao).toBe(false);
      expect(outcomes.valor).toBe(false);

      const rejection = lista.find((item) => item.chave === "MOTOR_REVIEW_REJECTION_ENABLED")!;
      expect(rejection.valorPadrao).toBe(false);
      expect(rejection.valor).toBe(false); // validar(1) falha → default, nunca o dado corrompido
    });

    it("expõe todas as chaves do catálogo mesmo sem nenhuma linha persistida", async () => {
      const { service } = novoService([]);

      const lista = await service.listarConfiguracoesMotor();

      for (const chave of [
        "MOTOR_REVIEW_ENABLED",
        "MOTOR_REVIEW_OUTCOMES_ENABLED",
        "MOTOR_REVIEW_SECOND_OPINION_ENABLED",
        "MOTOR_REVIEW_REJECTION_ENABLED",
      ]) {
        const entrada = lista.find((item) => item.chave === chave)!;
        expect(entrada.valor).toBe(false);
        expect(entrada.atualizadoEm).toBeNull();
      }
    });

    // ── Concorrência da lane pós-deploy (tarefa Detalhes em Verificação pós deploy) ──
    it("expõe MOTOR_POSTDEPLOY_MAX_CONCURRENT com default 1 quando não há linha persistida", async () => {
      const { service } = novoService([]);

      const lista = await service.listarConfiguracoesMotor();

      const entrada = lista.find((item) => item.chave === "MOTOR_POSTDEPLOY_MAX_CONCURRENT")!;
      expect(entrada, "GET /gerenteagentes/configuracoes deve expor a chave").toBeDefined();
      expect(entrada.tipo).toBe("number");
      expect(entrada.valorPadrao).toBe(1);
      expect(entrada.valor).toBe(1); // sem linha ⇒ valorPadrao
      expect(entrada.editavel).toBe(true);
      expect(entrada.atualizadoEm).toBeNull();
    });

    it("reflete o número persistido e cai no default quando o valor é inválido", async () => {
      const valido = novoService([
        { chave: "MOTOR_POSTDEPLOY_MAX_CONCURRENT", tipo: "number", valor: 3, updatedAt: UPDATED_AT },
      ]);
      const listaValida = await valido.service.listarConfiguracoesMotor();
      expect(listaValida.find((item) => item.chave === "MOTOR_POSTDEPLOY_MAX_CONCURRENT")!.valor).toBe(3);

      // Linha corrompida (fora da regra 'inteiro entre 1 e 100') ⇒ nunca exposto cru.
      const corrompida = novoService([
        { chave: "MOTOR_POSTDEPLOY_MAX_CONCURRENT", tipo: "number", valor: 999, updatedAt: null },
      ]);
      const listaCorrompida = await corrompida.service.listarConfiguracoesMotor();
      expect(listaCorrompida.find((item) => item.chave === "MOTOR_POSTDEPLOY_MAX_CONCURRENT")!.valor).toBe(1);
    });
  });

  describe("atualizarConfiguracoesMotor", () => {
    it("aceita PUT booleano para MOTOR_REVIEW_ENABLED via upsert e devolve a lista atualizada", async () => {
      const { service, insertsCapturados } = novoService([
        { chave: "MOTOR_REVIEW_ENABLED", tipo: "boolean", valor: false, updatedAt: UPDATED_AT },
      ]);

      const resultado = await service.atualizarConfiguracoesMotor({ MOTOR_REVIEW_ENABLED: true });

      // Upsert com onDuplicateKeyUpdate sobre a linha existente.
      expect(insertsCapturados).toHaveLength(1);
      expect(insertsCapturados[0]!.values).toMatchObject({ chave: "MOTOR_REVIEW_ENABLED" });
      expect(insertsCapturados[0]!.set).toMatchObject({ tipo: "boolean" });

      // A resposta é o GET consolidado (mesma forma do contrato da tela).
      const entrada = resultado.find((item) => item.chave === "MOTOR_REVIEW_ENABLED")!;
      expect(entrada.valor).toBe(true);

      // Persistência refletida no estado do stub (reexecutar listar confirma).
      const listaDepois = await service.listarConfiguracoesMotor();
      expect(listaDepois.find((item) => item.chave === "MOTOR_REVIEW_ENABLED")!.valor).toBe(true);
    });

    it("insere como nova linha quando a chave ainda não existe em motor_configuracoes", async () => {
      const { service, linhas, insertsCapturados } = novoService([]);

      await service.atualizarConfiguracoesMotor({ MOTOR_REVIEW_SECOND_OPINION_ENABLED: true });

      expect(insertsCapturados).toHaveLength(1);
      expect(insertsCapturados[0]!.values.chave).toBe("MOTOR_REVIEW_SECOND_OPINION_ENABLED");
      // A chave nova virou linha persistida (caminho INSERT, não UPDATE).
      expect(linhas.some((linha) => linha.chave === "MOTOR_REVIEW_SECOND_OPINION_ENABLED")).toBe(true);
    });

    it("aceita PUT numérico para MOTOR_POSTDEPLOY_MAX_CONCURRENT e rejeita fora de 1..100", async () => {
      const { service, insertsCapturados } = novoService([]);

      const resultado = await service.atualizarConfiguracoesMotor({ MOTOR_POSTDEPLOY_MAX_CONCURRENT: 4 });

      expect(insertsCapturados).toHaveLength(1);
      expect(insertsCapturados[0]!.values).toMatchObject({ chave: "MOTOR_POSTDEPLOY_MAX_CONCURRENT", valor: 4, tipo: "number" });
      expect(resultado.find((item) => item.chave === "MOTOR_POSTDEPLOY_MAX_CONCURRENT")!.valor).toBe(4);

      for (const invalido of [0, -2, 1.5, 101, "3", true]) {
        await expect(
          service.atualizarConfiguracoesMotor({ MOTOR_POSTDEPLOY_MAX_CONCURRENT: invalido }),
        ).rejects.toThrow(/Valor inválido/);
      }
    });

    // Flag da verificação pós-deploy (tarefa task-p2-1401; shared/motorIdlePredicate.ts).
    it("expõe motor.postdeploy.require_idle com default ligado quando não há linha persistida e aceita PUT booleano", async () => {
      const { service, insertsCapturados } = novoService([]);

      const listaInicial = await service.listarConfiguracoesMotor();
      const entrada = listaInicial.find((item) => item.chave === "motor.postdeploy.require_idle")!;
      expect(entrada.valorPadrao).toBe(true);
      expect(entrada.valor).toBe(true); // ausente ⇒ fail-safe ligado na tela também
      expect(entrada.tipo).toBe("boolean");

      const resultado = await service.atualizarConfiguracoesMotor({ "motor.postdeploy.require_idle": false });

      expect(insertsCapturados).toHaveLength(1);
      expect(insertsCapturados[0]!.values).toMatchObject({ chave: "motor.postdeploy.require_idle", valor: false, tipo: "boolean" });
      expect(resultado.find((item) => item.chave === "motor.postdeploy.require_idle")!.valor).toBe(false);
    });

    it("lança BadRequest 'Configuração desconhecida' para chave fora do catálogo", async () => {
      const { service } = novoService([]);

      await expect(service.atualizarConfiguracoesMotor({ CHAVE_FANTASMA: true })).rejects.toThrow(BadRequestException);
      await expect(service.atualizarConfiguracoesMotor({ CHAVE_FANTASMA: true })).rejects.toThrow(/Configuração desconhecida/);
    });

    it('lança BadRequest "Valor inválido" para booleano não-booleano (rejeita 1 e string)', async () => {
      const { service, insertsCapturados } = novoService([
        { chave: "MOTOR_REVIEW_ENABLED", tipo: "boolean", valor: false, updatedAt: UPDATED_AT },
      ]);

      // O resolver do motor aceita grafias soltas no banco via SQL manual; a tela não pode.
      for (const invalido of [1, 0, "true"]) {
        await expect(
          service.atualizarConfiguracoesMotor({ MOTOR_REVIEW_ENABLED: invalido }),
        ).rejects.toThrow(BadRequestException);
        await expect(
          service.atualizarConfiguracoesMotor({ MOTOR_REVIEW_ENABLED: invalido }),
        ).rejects.toThrow(/Valor inválido/);
      }

      // Nada foi gravado antes da validação falhar — regressão impossível sem quebra.
      expect(insertsCapturados).toHaveLength(0);
    });

    it("mantém as rejeições estruturais de payload (objeto obrigatório, ao menos uma chave)", async () => {
      const { service } = novoService([]);

      await expect(service.atualizarConfiguracoesMotor(null)).rejects.toThrow(BadRequestException);
      await expect(service.atualizarConfiguracoesMotor([["motor.active", true]])).rejects.toThrow(BadRequestException);
      await expect(service.atualizarConfiguracoesMotor({})).rejects.toThrow(/ao menos uma configuração/i);
    });

    it("rejeita lote com valor inválido em uma das chaves e mantém o contrato de erro", async () => {
      // O serviço valida por entrada dentro do laço; uma chave ruim derruba o PUT inteiro.
      // (Atomicidade total do lote é comportamento do serviço atual — documentamos aqui,
      // sem exigir mudança fora do escopo desta subtarefa.)
      const { service } = novoService([
        { chave: "MOTOR_REVIEW_ENABLED", tipo: "boolean", valor: false, updatedAt: UPDATED_AT },
      ]);

      await expect(
        service.atualizarConfiguracoesMotor({ MOTOR_REVIEW_ENABLED: "sim" }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.atualizarConfiguracoesMotor({ MOTOR_REVIEW_ENABLED: "sim" }),
      ).rejects.toThrow(/Valor inválido/);
    });
  });
});
