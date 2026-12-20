// @vitest-environment node
/**
 * R5/C3 — timeouts dos proxies nginx para API/WebSocket (tarefa
 * helpdesk-classe-agente-invalido-1, subtarefa 5).
 *
 * O default do nginx (`proxy_read_timeout` = `proxy_send_timeout` = 60s) derruba
 * sockets WebSocket ociosos em qualquer app. Com o heartbeat hb:ping/hb:pong da
 * R4 (intervalo-alvo 25–30s; teto documentado no conf = 30s), o timeout precisa
 * ser estritamente maior que 2× o intervalo máximo (2 × 30s = 60s); a base adotada
 * é 180s (margem ≥ 6× sobre o teto e tolerância a atrasos intermediários).
 *
 * Este spec lê os arquivos de configuração versionados via fs e asseri:
 *   1) todo bloco `location /api/ { ... }` declara proxy_read_timeout e
 *      proxy_send_timeout com valor >= 120s;
 *   2) cada arquivo coberto tem ao menos uma das diretivas;
 *   3) nenhuma ocorrência de proxy_(read|send)_timeout no repositório tem valor
 *      < MINIMO_SEGUNDOS nem <= LIMIAR_HEARTBEAT_MAX_S*2.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve as resolverCaminho } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Raiz do repositório: localiza pelo diretório que contém `vitest.config.ts`
 * partindo do cwd do runner. O Vite reescreve `import.meta.url` dos specs para a
 * raiz durante os testes (comportamento observado nesta base), então caminho
 * estático relativo ao arquivo NÃO funciona — busca ascendente robusta via cwd.
 */
function localizarRaizRepo(): string {
  let atual = process.cwd();
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(resolverCaminho(atual, "vitest.config.ts"))) return atual;
    const pai = dirname(atual);
    if (pai === atual) break;
    atual = pai;
  }
  throw new Error(`raiz do repositório não encontrada a partir de ${process.cwd()}`);
}

const RAIZ_REPO = localizarRaizRepo();

/** Arquivos nginx versionados fora de wt-deploy/wt-motor-p0/.motor-v3-worktrees. */
const ARQUIVOS_CONF = [
  // Alvo principal da subtarefa (único location com upgrade websocket na raiz do web):
  "apps/web/nginx.conf",
  // Templates equivalentes mantidos no repo com proxy_pass para API/ws sem timeout:
  "infra/nginx/biblioteca-global.conf.template",
  "projects/chat-universal/nginx.conf",
] as const;

/** Critério de aceite da subtarefa R5/C3. */
const MINIMO_SEGUNDOS = 120;

/** Intervalo máximo documentado do heartbeat hb:ping (R4). */
const LIMIAR_HEARTBEAT_MAX_S = 30;

function lerConf(caminhoRelativo: string): string {
  return readFileSync(resolverCaminho(RAIZ_REPO, caminhoRelativo), "utf8");
}

/** Extrai o valor numérico em segundos de uma diretiva `proxy_*_timeout Ns`. */
function extrairSegundos(conteudo: string, nomeDiretiva: string): number | null {
  const regex = new RegExp(`${nomeDiretiva}\\s+(\\d+)s?`, "");
  const match = conteudo.match(regex);
  if (!match?.[1]) return null;
  return Number.parseInt(match[1], 10);
}

/** Retorna os blocos `location /api/ { ... }` com chaves balanceadas. */
function blocosLocationApi(conteudo: string): string[] {
  const blocos: string[] = [];
  let posicao = 0;
  for (;;) {
    const inicioAbsoluto = conteudo.indexOf("location", posicao);
    if (inicioAbsoluto === -1) break;
    const trechoAposLoc = conteudo.slice(inicioAbsoluto + "location".length);
    const matchInicio = trechoAposLoc.match(/^\s+\/api\/\s*\{/);
    if (!matchInicio) {
      posicao = inicioAbsoluto + "location".length;
      continue;
    }
    // Avança do `{` inicial até fechar o bloco contando chaves aninhadas.
    const aberturaChave = inicioAbsoluto + "location".length + matchInicio[0].length - 1;
    let profundidade = 0;
    let indiceFechamento = -1;
    for (let i = aberturaChave; i < conteudo.length; i += 1) {
      const caractere = conteudo[i];
      if (caractere === "{") profundidade += 1;
      else if (caractere === "}") {
        profundidade -= 1;
        if (profundidade === 0) {
          indiceFechamento = i;
          break;
        }
      }
    }
    if (indiceFechamento === -1) break; // chave nunca fechada — arquivo malformado para fins deste spec
    blocos.push(conteudo.slice(aberturaChave, indiceFechamento + 1));
    posicao = indiceFechamento + 1;
  }
  return blocos;
}

describe("nginx — timeouts de proxy para API/WebSocket (R5/C3)", () => {
  for (const caminho of ARQUIVOS_CONF) {
    it(`${caminho} define proxy_read_timeout e proxy_send_timeout >= ${MINIMO_SEGUNDOS}s`, () => {
      const conteudo = lerConf(caminho);

      // Presença mínima: ao menos uma das duas diretivas existe no arquivo.
      expect(conteudo).toMatch(/proxy_(read|send)_timeout\s+\d+s?/);

      const leitura = extrairSegundos(conteudo, "proxy_read_timeout");
      const envio = extrairSegundos(conteudo, "proxy_send_timeout");

      expect(leitura, `${caminho}: proxy_read_timeout ausente`).not.toBeNull();
      expect(envio, `${caminho}: proxy_send_timeout ausente`).not.toBeNull();

      // Critério de aceite: valor >= 120s.
      expect(leitura!).toBeGreaterThanOrEqual(MINIMO_SEGUNDOS);
      expect(envio!).toBeGreaterThanOrEqual(MINIMO_SEGUNDOS);

      // Coerência com R4: timeout > 2× o intervalo máximo do hb:ping.
      const tetoHeartbeatDobrado = LIMIAR_HEARTBEAT_MAX_S * 2;
      expect(
        leitura!,
        `proxy_read_timeout <= 2×${LIMIAR_HEARTBEAT_MAX_S}s (viola R4)`,
      ).toBeGreaterThan(tetoHeartbeatDobrado);
      expect(
        envio!,
        `proxy_send_timeout <= 2×${LIMIAR_HEARTBEAT_MAX_S}s (viola R4)`,
      ).toBeGreaterThan(tetoHeartbeatDobrado);
    });
  }

  it("apps/web/nginx.conf: location /api/ declara ambos os timeouts dentro do bloco", () => {
    const conteudo = lerConf("apps/web/nginx.conf");

    // Localiza o(s) bloco(s) `location /api/ { ... }` e verifica que as diretivas
    // estão DENTRO dele (não em outro server/location). O map $http_upgrade no topo
    // do arquivo também tem chaves — por isso o parser de blocos balanceados acima.
    const blocos = blocosLocationApi(conteudo);
    expect(blocos.length >= 1, `nenhum bloco location /api/ encontrado em ${"apps/web/nginx.conf"}`).toBe(true);

    for (const corpo of blocos) {
      expect(corpo).toMatch(/proxy_read_timeout\s+\d+s?/);
      expect(corpo).toMatch(/proxy_send_timeout\s+\d+s?/);

      const leitura = extrairSegundos(corpo, "proxy_read_timeout");
      const envio = extrairSegundos(corpo, "proxy_send_timeout");
      expect(leitura!).toBeGreaterThanOrEqual(MINIMO_SEGUNDOS);
      expect(envio!).toBeGreaterThanOrEqual(MINIMO_SEGUNDOS);
    }
  });

  it("nenhum occurrence dos arquivos cobertos define timeout < MINIMO_SEGUNDOS nem <= teto de heartbeat dobrado", () => {
    for (const caminho of ARQUIVOS_CONF) {
      const conteudo = lerConf(caminho);

      // Varre TODAS as ocorrências de proxy_*_timeout no arquivo.
      const regexDiretivas = /proxy_(read|send)_timeout\s+(\d+)s?/g;
      let match: RegExpExecArray | null;

      while ((match = regexDiretivas.exec(conteudo)) !== null) {
        // Grupos garantidos pelo próprio regex; guarda explícita satisfaz
        // noUncheckedIndexedAccess sem alterar a semântica.
        const grupoValor = match[2];
        if (grupoValor === undefined) continue;
        const trechoDiretiva = match[0] ?? caminho;
        const valor = Number.parseInt(grupoValor, 10);

        // Critério R5/C3: nunca menor que o mínimo aceito.
        expect(valor, `${caminho}: ${trechoDiretiva} < ${MINIMO_SEGUNDOS}s`).toBeGreaterThanOrEqual(
          MINIMO_SEGUNDOS,
        );

        // Coerência R4: estritamente maior que 2× o intervalo máximo do hb:ping.
        const tetoDobrado = LIMIAR_HEARTBEAT_MAX_S * 2;
        expect(
          valor,
          `${caminho}: ${trechoDiretiva} <= 2×${LIMIAR_HEARTBEAT_MAX_S}s (viola coerência com R4)`,
        ).toBeGreaterThan(tetoDobrado);
      }
    }
  });

  it("projects/chat-proxy/nginx.conf fica FORA da lista verificada (upstream web estático)", () => {
    // chat-proxy não é tocado porque seu proxy_pass aponta para container web
    // estático (biblioteca-global-chat-universal:80), sem upgrade websocket —
    // fora dos critérios de varredura da subtarefa. Esta asserção documenta a
    // exclusão deliberada e garante que ele permanece sem diretivas de timeout.
    const conteudo = lerConf("projects/chat-proxy/nginx.conf");
    expect(conteudo).not.toMatch(/proxy_(read|send)_timeout/);
  });
});
