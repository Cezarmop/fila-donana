import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { CHAVE_TOKEN, Login } from './Painel'
import { api, ErroApi, ROTULO_STATUS, type Status } from '../lib/api'

interface Estatistica { media: number | null; mediana: number | null; p90: number | null; max: number | null; n: number }
interface Grupo { grupos: number; pessoas: number; espera_chamada_media: number | null }
interface LinhaDia extends Grupo {
  dia: string; atendidos: number; nao_compareceu: number; cancelados: number
  espera_chamada_mediana: number | null; espera_chamada_max: number | null
}
interface EntradaRelatorio {
  id: string; nome: string; sobrenome: string; pessoas: number; status: Status; origem: 'qr' | 'recepcao'
  vezes_chamado: number; criado_em: string; primeiro_chamado_em: string | null
  ultimo_chamado_em: string | null; finalizado_em: string | null
  espera_chamada: number | null; espera_total: number | null; resposta: number | null
}
interface DadosRelatorio {
  periodo: { de: string; ate: string; fusoHorario: string }
  resumo: {
    grupos: number; pessoas: number; atendidos: number; naoCompareceu: number; cancelados: number
    aindaNaFila: number; peloQr: number; pelaRecepcao: number; chamadosMaisDeUmaVez: number
    taxaNaoCompareceu: number | null; taxaCancelamento: number | null
    esperaChamada: Estatistica; esperaTotal: Estatistica; resposta: Estatistica
  }
  porHora: (Grupo & { hora: number })[]
  porDiaSemana: (Grupo & { dia_semana: number })[]
  porDia: LinhaDia[]
  entradas: EntradaRelatorio[]
  listaCortada: boolean
}

const DIAS_SEMANA = ['', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado', 'Domingo']

/** Duração legível: 45 s, 12 min, 1 h 05 min. */
function duracao(seg: number | null | undefined): string {
  if (seg == null) return '—'
  if (seg < 60) return `${Math.round(seg)} s`
  const min = Math.round(seg / 60)
  if (min < 60) return `${min} min`
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`
}
const pct = (x: number | null) => (x == null ? '—' : `${(x * 100).toFixed(1).replace('.', ',')}%`)

function hojeLocal(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date())
}
function somarDias(d: string, dias: number): string {
  const t = new Date(`${d}T00:00:00Z`)
  t.setUTCDate(t.getUTCDate() + dias)
  return t.toISOString().slice(0, 10)
}
const dataBR = (d: string) => d.split('-').reverse().join('/')

function baixarCsv(dados: DadosRelatorio) {
  const fuso = dados.periodo.fusoHorario
  const hora = (iso: string | null) =>
    iso ? new Date(iso).toLocaleString('pt-BR', { timeZone: fuso }) : ''
  const min = (s: number | null) => (s == null ? '' : (s / 60).toFixed(1).replace('.', ','))
  const cab = ['Nome', 'Pessoas', 'Origem', 'Situação', 'Entrou na fila', 'Primeira chamada', 'Última chamada',
    'Saiu da fila', 'Vezes chamado', 'Espera até a chamada (min)', 'Espera até entrar (min)', 'Chegou após a chamada (min)']
  const linhas = dados.entradas.map((e) => [
    `${e.nome} ${e.sobrenome}`.trim(), e.pessoas, e.origem === 'qr' ? 'QR code' : 'Recepção', ROTULO_STATUS[e.status],
    hora(e.criado_em), hora(e.primeiro_chamado_em), hora(e.ultimo_chamado_em), hora(e.finalizado_em), e.vezes_chamado,
    min(e.espera_chamada), min(e.espera_total), min(e.resposta),
  ])
  // ";" e BOM para o Excel em português abrir com acentos e colunas certas
  const csv = '﻿' + [cab, ...linhas]
    .map((l) => l.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(';')).join('\r\n')
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = `fila-donana_${dados.periodo.de}_a_${dados.periodo.ate}.csv`
  a.click()
  URL.revokeObjectURL(url)
}

function Barras({ itens }: { itens: { rotulo: string; valor: number; detalhe: string }[] }) {
  const maior = Math.max(1, ...itens.map((i) => i.valor))
  return (
    <ul className="barras">
      {itens.map((i) => (
        <li key={i.rotulo}>
          <span className="barras-rotulo">{i.rotulo}</span>
          <span className="barras-trilho"><span style={{ width: `${(i.valor / maior) * 100}%` }} /></span>
          <span className="barras-valor">{i.detalhe}</span>
        </li>
      ))}
    </ul>
  )
}

function Numero({ titulo, valor, detalhe }: { titulo: string; valor: string; detalhe?: string }) {
  return (
    <div className="numero">
      <span className="numero-titulo">{titulo}</span>
      <strong>{valor}</strong>
      {detalhe && <span className="discreto">{detalhe}</span>}
    </div>
  )
}

export default function Relatorio() {
  const [token, setToken] = useState(() => sessionStorage.getItem(CHAVE_TOKEN) ?? '')
  const [ate, setAte] = useState(hojeLocal)
  const [de, setDe] = useState(() => somarDias(hojeLocal(), -29))
  const [dados, setDados] = useState<DadosRelatorio | null>(null)
  const [erro, setErro] = useState('')
  const [carregando, setCarregando] = useState(false)

  const carregar = useCallback(async (inicio: string, fim: string) => {
    if (!token) return
    setCarregando(true)
    try {
      setDados(await api<DadosRelatorio>(`/api/painel/relatorio?de=${inicio}&ate=${fim}`, { token }))
      setErro('')
    } catch (e) {
      if (e instanceof ErroApi && e.status === 401) { sessionStorage.removeItem(CHAVE_TOKEN); setToken('') }
      else setErro(e instanceof Error ? e.message : 'Erro')
    } finally {
      setCarregando(false)
    }
  }, [token])

  // carrega uma vez ao abrir; depois só quando a pessoa pede (o relatório não precisa de polling)
  useEffect(() => { carregar(de, ate) }, [carregar])

  if (!token) return <Login aoEntrar={(t) => { sessionStorage.setItem(CHAVE_TOKEN, t); setToken(t) }} />

  function aplicar(e: FormEvent) {
    e.preventDefault()
    carregar(de, ate)
  }
  function atalho(dias: number) {
    const fim = hojeLocal()
    const inicio = somarDias(fim, -(dias - 1))
    setDe(inicio); setAte(fim); carregar(inicio, fim)
  }

  async function excluir(e: EntradaRelatorio) {
    const quando = new Date(e.criado_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })
    if (!window.confirm(`Excluir de vez o registro de ${e.nome} ${e.sobrenome} (${quando})?\nIsso não pode ser desfeito.`)) return
    try {
      await api(`/api/painel/fila/${e.id}`, { method: 'DELETE', token })
      carregar(de, ate)
    } catch (err) {
      setErro(err instanceof Error ? err.message : 'Erro')
    }
  }

  const r = dados?.resumo
  const fuso = dados?.periodo.fusoHorario ?? 'America/Sao_Paulo'
  const hora = (iso: string | null) =>
    iso ? new Date(iso).toLocaleTimeString('pt-BR', { timeZone: fuso, hour: '2-digit', minute: '2-digit' }) : '—'
  const diaHora = (iso: string) =>
    new Date(iso).toLocaleString('pt-BR', { timeZone: fuso, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })

  return (
    <main className="pagina larga relatorio">
      <div className="barra-painel">
        <img src="/logo.png" alt="Don'Ana" />
        <h1>Relatório da fila</h1>
        <a className="botao secundario pequeno nao-imprimir" href="/painel">← Voltar ao painel</a>
      </div>

      <form className="cartao filtros nao-imprimir" onSubmit={aplicar}>
        <label>De<input type="date" value={de} max={ate} onChange={(e) => setDe(e.target.value)} required /></label>
        <label>Até<input type="date" value={ate} min={de} onChange={(e) => setAte(e.target.value)} required /></label>
        <button className="botao primario" disabled={carregando}>{carregando ? 'Carregando…' : 'Ver relatório'}</button>
        <div className="atalhos">
          <button type="button" className="botao secundario pequeno" onClick={() => atalho(1)}>Hoje</button>
          <button type="button" className="botao secundario pequeno" onClick={() => atalho(7)}>7 dias</button>
          <button type="button" className="botao secundario pequeno" onClick={() => atalho(30)}>30 dias</button>
          {dados && dados.entradas.length > 0 && (
            <>
              <button type="button" className="botao secundario pequeno" onClick={() => baixarCsv(dados)}>Baixar planilha (CSV)</button>
              <button type="button" className="botao secundario pequeno" onClick={() => window.print()}>Imprimir</button>
            </>
          )}
        </div>
      </form>
      {erro && <p className="erro" role="alert">{erro}</p>}

      {dados && r && (
        <>
          <p className="discreto">
            Período: {dataBR(dados.periodo.de)} a {dataBR(dados.periodo.ate)} (pela data de entrada na fila, horário de Brasília).
          </p>

          {r.grupos === 0 ? (
            <p className="cartao centro discreto">Ninguém entrou na fila nesse período.</p>
          ) : (
            <>
              <section className="numeros">
                <Numero titulo="Grupos na fila" valor={String(r.grupos)} detalhe={`${r.pessoas} pessoas`} />
                <Numero titulo="Espera até ser chamado" valor={duracao(r.esperaChamada.media)}
                  detalhe={`média · mediana ${duracao(r.esperaChamada.mediana)}`} />
                <Numero titulo="Espera até entrar" valor={duracao(r.esperaTotal.media)}
                  detalhe={`média dos atendidos · mediana ${duracao(r.esperaTotal.mediana)}`} />
                <Numero titulo="Chegou após a chamada" valor={duracao(r.resposta.media)}
                  detalhe={`média · mediana ${duracao(r.resposta.mediana)}`} />
                <Numero titulo="Maior espera até a chamada" valor={duracao(r.esperaChamada.max)}
                  detalhe={`90% esperaram até ${duracao(r.esperaChamada.p90)}`} />
                <Numero titulo="Atendidos" valor={String(r.atendidos)}
                  detalhe={r.aindaNaFila ? `${r.aindaNaFila} ainda na fila` : undefined} />
                <Numero titulo="Não compareceram" valor={String(r.naoCompareceu)} detalhe={pct(r.taxaNaoCompareceu)} />
                <Numero titulo="Desistiram ou removidos" valor={String(r.cancelados)} detalhe={pct(r.taxaCancelamento)} />
                <Numero titulo="Entraram pelo QR code" valor={String(r.peloQr)}
                  detalhe={`${r.pelaRecepcao} pela recepção`} />
              </section>

              <div className="graficos">
                <section className="cartao">
                  <h2>Movimento por horário de chegada</h2>
                  <Barras itens={dados.porHora.map((h) => ({
                    rotulo: `${String(h.hora).padStart(2, '0')}h`,
                    valor: h.grupos,
                    detalhe: `${h.grupos} grupos · espera ${duracao(h.espera_chamada_media)}`,
                  }))} />
                </section>
                <section className="cartao">
                  <h2>Movimento por dia da semana</h2>
                  <Barras itens={dados.porDiaSemana.map((d) => ({
                    rotulo: DIAS_SEMANA[d.dia_semana].slice(0, 3),
                    valor: d.grupos,
                    detalhe: `${d.grupos} grupos · espera ${duracao(d.espera_chamada_media)}`,
                  }))} />
                </section>
              </div>

              {dados.porDia.length > 1 && (
                <section className="cartao">
                  <h2>Por dia</h2>
                  <div className="tabela-rolagem">
                    <table>
                      <thead><tr>
                        <th>Dia</th><th>Grupos</th><th>Pessoas</th><th>Atendidos</th><th>Não vieram</th>
                        <th>Desistiram</th><th>Espera média</th><th>Mediana</th><th>Maior</th>
                      </tr></thead>
                      <tbody>
                        {dados.porDia.map((d) => (
                          <tr key={d.dia}>
                            <td>{dataBR(d.dia)}</td><td>{d.grupos}</td><td>{d.pessoas}</td><td>{d.atendidos}</td>
                            <td>{d.nao_compareceu}</td><td>{d.cancelados}</td><td>{duracao(d.espera_chamada_media)}</td>
                            <td>{duracao(d.espera_chamada_mediana)}</td><td>{duracao(d.espera_chamada_max)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}

              <section className="cartao">
                <h2>Quem passou pela fila ({dados.entradas.length})</h2>
                {dados.listaCortada && <p className="discreto">Mostrando só os {dados.entradas.length} mais recentes. Escolha um período menor para ver todos.</p>}
                <div className="tabela-rolagem">
                  <table>
                    <thead><tr>
                      <th>Nome</th><th>Pessoas</th><th>Entrou</th><th>Chamado</th><th>Saiu</th>
                      <th>Espera até chamada</th><th>Espera até entrar</th><th>Situação</th>
                      <th className="nao-imprimir"></th>
                    </tr></thead>
                    <tbody>
                      {dados.entradas.map((e) => (
                        <tr key={e.id}>
                          <td>
                            {e.nome} {e.sobrenome}
                            {e.origem === 'recepcao' && <span className="etiqueta">recepção</span>}
                          </td>
                          <td>{e.pessoas}</td>
                          <td className="nowrap">{diaHora(e.criado_em)}</td>
                          <td className="nowrap">{hora(e.primeiro_chamado_em)}{e.vezes_chamado > 1 && ` (${e.vezes_chamado}x)`}</td>
                          <td className="nowrap">{hora(e.finalizado_em)}</td>
                          <td>{duracao(e.espera_chamada)}</td>
                          <td>{duracao(e.espera_total)}</td>
                          <td>{ROTULO_STATUS[e.status]}</td>
                          <td className="nao-imprimir">
                            {e.status !== 'aguardando' && e.status !== 'chamado' && (
                              <button className="botao secundario pequeno" title="Apagar registro (ex.: teste)" onClick={() => excluir(e)}>Excluir</button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              <details className="historico nao-imprimir">
                <summary>Como os tempos são calculados</summary>
                <ul className="explicacao">
                  <li><strong>Espera até ser chamado:</strong> da entrada na fila até a primeira vez que a recepção apertou “Chamar”.</li>
                  <li><strong>Espera até entrar:</strong> da entrada na fila até a recepção marcar “Chegou” ou “Sentou”. Só conta quem foi atendido.</li>
                  <li><strong>Chegou após a chamada:</strong> da primeira chamada até a recepção marcar “Chegou”.</li>
                  <li><strong>Mediana:</strong> metade dos grupos esperou menos que esse tempo. Ela é menos afetada por um caso isolado muito demorado do que a média.</li>
                  <li>Quem ainda está na fila, desistiu ou não veio não entra nas médias de “espera até entrar”.</li>
                  <li>O botão “Excluir” apaga o registro de vez (use para cadastros de teste). Quem ainda está na fila não pode ser excluído por aqui.</li>
                  <li>Registros de antes desta versão não guardavam a primeira chamada: para quem foi chamado mais de uma vez, o tempo até a chamada aparece maior do que foi.</li>
                </ul>
              </details>
            </>
          )}
        </>
      )}
    </main>
  )
}
