/**
 * useArtefatoBlob — F-UI-2 (subtarefa 2): carrega os BYTES do artefato de uma
 * peça pela rota autenticada `GET /geracao/pecas/:id/artefato`
 * (`?tipo=thumbnail` para a thumbnail) e devolve um object URL estável para o
 * player/preview do drawer do kanban.
 *
 * Por que blob e não `<img src={artefinalUrl}>` direto: as colunas
 * `artefinal_url`/`thumbnail_url` guardam a CHAVE do bucket (ex.
 * `asset/1/arte.png`) — não é URL http. E o bucket nunca é público nem
 * exposto via presigned: o único acesso é a rota de stream autenticada (JWT
 * do projeto), que `<img>`/`<video>` não consegue invocar sozinha porque não
 * envia header `Authorization`. Então baixamos o bytes com o `fetch` do
 * api-client (que injeta o token e trata 401/refresh), transformamos em
 * `blob:` object URL e alimentamos `<img>`/`<video>`/`<audio>` com ele.
 *
 * Ciclo de vida (sem leak): cada chave nova revoga o object URL anterior;
 * fechar/trocar de peça (chave null) revoga também; o unmount revoga o último.
 * Requisições em voo são descartadas via AbortController quando a chave muda.
 */
import { useEffect, useState } from "react"
import type { ApiClientBundle } from "../../../apps/web/src/api/client"

interface ArtefatoBlob {
  /** Object URL (`blob:`) pronto para o src do player; null enquanto não há bytes. */
  url: string | null
  /** Erro de carga (404/falha de rede) — a UI degrada para o placeholder. */
  erro: string | null
  /** Carregando os bytes. */
  carregando: boolean
}

const VAZIO: ArtefatoBlob = { url: null, erro: null, carregando: false }

/**
 * @param bundle   bundle HTTP autenticado (useApi) — null desativa a carga.
 * @param pecaId   id numérico da peça (null/undefined desativa e revoga o
 *                 object URL anterior).
 * @param chave    chave do artefato (`artefinalUrl` ou `thumbnailUrl` da
 *                 peça) — identifica a qual arquivo os bytes pertencem; se a
 *                 chave some, a carga é desligada (a rota é por peça, não por
 *                 chave).
 * @param tipo     `thumbnail` serve `thumbnail_url` na rota; ausente, a arte
 *                 final (com fallback para thumbnail no servidor).
 */
export function useArtefatoBlob(
  bundle: ApiClientBundle | undefined,
  pecaId: number | null | undefined,
  chave: string | null | undefined,
  tipo?: "thumbnail",
): ArtefatoBlob {
  const [estado, setEstado] = useState<ArtefatoBlob>(VAZIO)

  useEffect(() => {
    // Sem peça/chave (peça sem arte/thumbnail) ou sem bundle: placeholder.
    if (!bundle || pecaId == null || !chave) {
      setEstado(VAZIO)
      return
    }

    const controlador = new AbortController()
    let ativo = true
    let criado: string | null = null

    setEstado((atual) => ({ ...atual, carregando: true, erro: null }))

    void (async () => {
      try {
        const blob = await bundle.http.request<Blob>(
          "GET",
          `/geracao/pecas/${String(pecaId)}/artefato`,
          {
            auth: "access",
            responseType: "blob",
            signal: controlador.signal,
            ...(tipo ? { query: { tipo } } : {}),
          },
        )
        if (!ativo) return
        // A rota só retorna Blob; se um fake/mock devolver outra coisa,
        // degrada em vez de quebrar o player.
        if (typeof blob === "string") {
          throw new Error("resposta inesperada ao buscar o artefato")
        }
        criado = URL.createObjectURL(blob)
        setEstado({ url: criado, erro: null, carregando: false })
      } catch (erro) {
        if (!ativo) return
        const bruto = erro as { message?: unknown }
        setEstado({
          url: null,
          erro:
            typeof bruto?.message === "string" && bruto.message.trim().length > 0
              ? bruto.message.trim()
              : "Falha ao carregar o artefato.",
          carregando: false,
        })
      }
    })()

    return () => {
      ativo = false
      controlador.abort()
      if (criado) URL.revokeObjectURL(criado)
    }
  }, [bundle, pecaId, chave, tipo])

  return estado
}
