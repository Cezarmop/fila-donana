import { pool } from './db.js';
import { config } from './config.js';

/**
 * Relatório de estatísticas da fila.
 *
 * Definições dos tempos (todos em segundos):
 * - espera_chamada: da entrada na fila até a PRIMEIRA chamada (primeiro_chamado_em - criado_em).
 * - espera_total:   da entrada na fila até ser liberado para entrar, só para quem foi atendido
 *                   (finalizado_em - criado_em).
 * - resposta:       da primeira chamada até a pessoa chegar na recepção, só para atendidos que
 *                   foram chamados (finalizado_em - primeiro_chamado_em).
 *
 * O período é filtrado pela data de ENTRADA na fila, no fuso do restaurante.
 */

export interface Periodo { de: string; ate: string } // AAAA-MM-DD, inclusivo

const LIMITE_LISTA = 2000;

// Converte a data local (dia inteiro) no intervalo [início, fim) em timestamptz.
const FILTRO = `criado_em >= ($1::date)::timestamp AT TIME ZONE $3
            AND criado_em <  ($2::date + 1)::timestamp AT TIME ZONE $3`;

const BASE = `
  WITH base AS (
    SELECT e.*,
      EXTRACT(EPOCH FROM (primeiro_chamado_em - criado_em))::float8 AS espera_chamada,
      CASE WHEN status = 'atendido' THEN EXTRACT(EPOCH FROM (finalizado_em - criado_em))::float8 END AS espera_total,
      CASE WHEN status = 'atendido' AND primeiro_chamado_em IS NOT NULL
           THEN EXTRACT(EPOCH FROM (finalizado_em - primeiro_chamado_em))::float8 END AS resposta,
      criado_em AT TIME ZONE $3 AS criado_local
    FROM entradas_fila e
    WHERE ${FILTRO}
  )`;

/** média, mediana, percentil 90 e máximo de uma coluna de segundos. */
const estat = (col: string, nome: string) => `
  avg(${col}) AS ${nome}_media,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY ${col}) AS ${nome}_mediana,
  percentile_cont(0.9) WITHIN GROUP (ORDER BY ${col}) AS ${nome}_p90,
  max(${col}) AS ${nome}_max,
  count(${col})::int AS ${nome}_n`;

export interface Estatistica { media: number | null; mediana: number | null; p90: number | null; max: number | null; n: number }

function agrupar(linha: Record<string, unknown>, nome: string): Estatistica {
  return {
    media: linha[`${nome}_media`] as number | null,
    mediana: linha[`${nome}_mediana`] as number | null,
    p90: linha[`${nome}_p90`] as number | null,
    max: linha[`${nome}_max`] as number | null,
    n: linha[`${nome}_n`] as number,
  };
}

export async function gerarRelatorio(periodo: Periodo) {
  const params = [periodo.de, periodo.ate, config.fusoHorario];

  const [resumo, porHora, porDiaSemana, porDia, lista] = await Promise.all([
    pool.query(`${BASE}
      SELECT count(*)::int AS grupos,
             coalesce(sum(pessoas), 0)::int AS pessoas,
             count(*) FILTER (WHERE status = 'atendido')::int AS atendidos,
             count(*) FILTER (WHERE status = 'nao_compareceu')::int AS nao_compareceu,
             count(*) FILTER (WHERE status = 'cancelado')::int AS cancelados,
             count(*) FILTER (WHERE status IN ('aguardando', 'chamado'))::int AS ainda_na_fila,
             count(*) FILTER (WHERE origem = 'qr')::int AS pelo_qr,
             count(*) FILTER (WHERE origem = 'recepcao')::int AS pela_recepcao,
             count(*) FILTER (WHERE vezes_chamado > 1)::int AS chamados_mais_de_uma_vez,
             ${estat('espera_chamada', 'espera_chamada')},
             ${estat('espera_total', 'espera_total')},
             ${estat('resposta', 'resposta')}
      FROM base`, params),
    pool.query(`${BASE}
      SELECT EXTRACT(HOUR FROM criado_local)::int AS hora,
             count(*)::int AS grupos, sum(pessoas)::int AS pessoas,
             avg(espera_chamada) AS espera_chamada_media
      FROM base GROUP BY 1 ORDER BY 1`, params),
    pool.query(`${BASE}
      SELECT EXTRACT(ISODOW FROM criado_local)::int AS dia_semana,
             count(*)::int AS grupos, sum(pessoas)::int AS pessoas,
             avg(espera_chamada) AS espera_chamada_media
      FROM base GROUP BY 1 ORDER BY 1`, params),
    pool.query(`${BASE}
      SELECT to_char(criado_local, 'YYYY-MM-DD') AS dia,
             count(*)::int AS grupos, sum(pessoas)::int AS pessoas,
             count(*) FILTER (WHERE status = 'atendido')::int AS atendidos,
             count(*) FILTER (WHERE status = 'nao_compareceu')::int AS nao_compareceu,
             count(*) FILTER (WHERE status = 'cancelado')::int AS cancelados,
             avg(espera_chamada) AS espera_chamada_media,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY espera_chamada) AS espera_chamada_mediana,
             max(espera_chamada) AS espera_chamada_max
      FROM base GROUP BY 1 ORDER BY 1`, params),
    pool.query(`${BASE}
      SELECT id, nome, sobrenome, pessoas, status, origem, vezes_chamado,
             criado_em, primeiro_chamado_em, chamado_em AS ultimo_chamado_em, finalizado_em,
             espera_chamada, espera_total, resposta
      FROM base ORDER BY criado_em DESC LIMIT ${LIMITE_LISTA + 1}`, params),
  ]);

  const r = resumo.rows[0];
  const finalizados = r.atendidos + r.nao_compareceu + r.cancelados;
  return {
    periodo: { ...periodo, fusoHorario: config.fusoHorario },
    resumo: {
      grupos: r.grupos,
      pessoas: r.pessoas,
      atendidos: r.atendidos,
      naoCompareceu: r.nao_compareceu,
      cancelados: r.cancelados,
      aindaNaFila: r.ainda_na_fila,
      peloQr: r.pelo_qr,
      pelaRecepcao: r.pela_recepcao,
      chamadosMaisDeUmaVez: r.chamados_mais_de_uma_vez,
      // proporções sobre quem já saiu da fila (atendido + não compareceu + cancelado)
      taxaNaoCompareceu: finalizados ? r.nao_compareceu / finalizados : null,
      taxaCancelamento: finalizados ? r.cancelados / finalizados : null,
      esperaChamada: agrupar(r, 'espera_chamada'),
      esperaTotal: agrupar(r, 'espera_total'),
      resposta: agrupar(r, 'resposta'),
    },
    porHora: porHora.rows,
    porDiaSemana: porDiaSemana.rows,
    porDia: porDia.rows,
    entradas: lista.rows.slice(0, LIMITE_LISTA),
    listaCortada: lista.rows.length > LIMITE_LISTA,
  };
}
