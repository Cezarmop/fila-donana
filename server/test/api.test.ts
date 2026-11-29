import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { criarApp } from '../src/app.js';
import { pool } from '../src/db.js';

// Usa o banco do DATABASE_URL: rode contra um banco de TESTE, pois a tabela é limpa.
let avisos = 0;
const app = criarApp(() => { avisos++; });
let tokenPainel = '';

const cliente = (o: Partial<Record<string, unknown>> = {}) => ({
  nome: 'Maria', sobrenome: 'Silva', telefone: '(48) 99999-0001', pessoas: 2, consentimento: true, ...o,
});

beforeAll(async () => {
  const r = await request(app).post('/api/painel/login').send({ senha: process.env.PAINEL_SENHA });
  tokenPainel = r.body.token;
});
beforeEach(async () => { await pool.query('TRUNCATE entradas_fila'); avisos = 0; });
afterAll(async () => { await pool.end(); });

describe('cadastro do cliente', () => {
  it('cria entrada e informa posição', async () => {
    const a = await request(app).post('/api/fila').send(cliente());
    const b = await request(app).post('/api/fila').send(cliente({ nome: 'João', telefone: '48999990002' }));
    expect(a.status).toBe(201);
    expect(avisos).toBe(2);
    const st = await request(app).get(`/api/fila/${b.body.id}`).query({ token: b.body.token });
    expect(st.body).toMatchObject({ nome: 'João', status: 'aguardando', posicao: 2 });
    expect(st.body.telefone).toBeUndefined();
  });

  it('não duplica o mesmo telefone na fila', async () => {
    const a = await request(app).post('/api/fila').send(cliente());
    const b = await request(app).post('/api/fila').send(cliente({ telefone: '+55 48 99999-0001' }));
    expect(b.status).toBe(200);
    expect(b.body).toMatchObject({ id: a.body.id, jaExistia: true });
  });

  it('valida campos e consentimento', async () => {
    expect((await request(app).post('/api/fila').send(cliente({ consentimento: false }))).status).toBe(400);
    expect((await request(app).post('/api/fila').send(cliente({ telefone: '123' }))).status).toBe(400);
    expect((await request(app).post('/api/fila').send(cliente({ nome: '' }))).status).toBe(400);
  });

  it('não mostra a entrada com token errado', async () => {
    const a = await request(app).post('/api/fila').send(cliente());
    const r = await request(app).get(`/api/fila/${a.body.id}`).query({ token: crypto.randomUUID() });
    expect(r.status).toBe(404);
  });

  it('cliente pode desistir', async () => {
    const a = await request(app).post('/api/fila').send(cliente());
    const r = await request(app).post(`/api/fila/${a.body.id}/cancelar`).send({ token: a.body.token });
    expect(r.body.ok).toBe(true);
  });
});

describe('painel', () => {
  it('exige login', async () => {
    expect((await request(app).get('/api/painel/fila')).status).toBe(401);
    expect((await request(app).post('/api/painel/login').send({ senha: 'errada' })).status).toBe(401);
  });

  it('chama, gera link do WhatsApp e atualiza posições', async () => {
    const a = await request(app).post('/api/fila').send(cliente());
    const b = await request(app).post('/api/fila').send(cliente({ nome: 'João', telefone: '48999990002' }));
    const auth = { Authorization: `Bearer ${tokenPainel}` };

    const r = await request(app).post(`/api/painel/fila/${a.body.id}/chamar`).set(auth);
    expect(r.status).toBe(200);
    expect(r.body.notificacao.tipo).toBe('link');
    expect(r.body.notificacao.whatsappLink).toMatch(/^https:\/\/wa\.me\/5548999990001\?text=Ol%C3%A1%2C%20Maria/);

    const stA = await request(app).get(`/api/fila/${a.body.id}`).query({ token: a.body.token });
    expect(stA.body).toMatchObject({ status: 'chamado', posicao: null });
    const stB = await request(app).get(`/api/fila/${b.body.id}`).query({ token: b.body.token });
    expect(stB.body.posicao).toBe(1);

    const fim = await request(app).post(`/api/painel/fila/${a.body.id}/status`).set(auth).send({ status: 'atendido' });
    expect(fim.body.status).toBe('atendido');
    // não pode chamar quem já foi atendido
    expect((await request(app).post(`/api/painel/fila/${a.body.id}/chamar`).set(auth)).status).toBe(409);

    const lista = await request(app).get('/api/painel/fila').set(auth);
    expect(lista.body.map((e: { nome: string }) => e.nome)).toEqual(['João', 'Maria']);
  });
});

describe('cadastro pela recepção', () => {
  const auth = () => ({ Authorization: `Bearer ${tokenPainel}` });

  it('exige login', async () => {
    expect((await request(app).post('/api/painel/fila').send({ nome: 'Ana', pessoas: 2, consentimento: true })).status).toBe(401);
  });

  it('adiciona sem telefone e chama sem WhatsApp', async () => {
    const r = await request(app).post('/api/painel/fila').set(auth()).send({ nome: 'Seu José', pessoas: 3, consentimento: true });
    expect(r.status).toBe(201);
    expect(avisos).toBe(1);
    const lista = await request(app).get('/api/painel/fila').set(auth());
    expect(lista.body[0]).toMatchObject({ nome: 'Seu José', sobrenome: '', telefone: null, pessoas: 3, origem: 'recepcao' });
    const c = await request(app).post(`/api/painel/fila/${r.body.id}/chamar`).set(auth());
    expect(c.status).toBe(200);
    expect(c.body.notificacao).toBeNull();
  });

  it('entra na mesma fila, na ordem de chegada', async () => {
    const a = await request(app).post('/api/fila').send(cliente());
    await request(app).post('/api/painel/fila').set(auth()).send({ nome: 'Rita', telefone: '(48) 98888-0003', pessoas: 2, consentimento: true });
    const lista = await request(app).get('/api/painel/fila').set(auth());
    expect(lista.body.map((e: { nome: string }) => e.nome)).toEqual(['Maria', 'Rita']);
    expect(lista.body[0]).toMatchObject({ id: a.body.id, origem: 'qr' });
  });

  it('valida telefone, consentimento e duplicidade', async () => {
    const base = { nome: 'Rita', pessoas: 2, consentimento: true };
    expect((await request(app).post('/api/painel/fila').set(auth()).send({ ...base, consentimento: false })).status).toBe(400);
    expect((await request(app).post('/api/painel/fila').set(auth()).send({ ...base, telefone: '123' })).status).toBe(400);
    await request(app).post('/api/fila').send(cliente());
    const dup = await request(app).post('/api/painel/fila').set(auth()).send({ ...base, telefone: '48999990001' });
    expect(dup.status).toBe(409);
  });
});

describe('relatório de estatísticas', () => {
  const auth = () => ({ Authorization: `Bearer ${tokenPainel}` });
  // Fixa os horários para os números do relatório serem previsíveis (horário de Brasília = UTC-3).
  const horarios = (id: string, criado: string, primeiro: string | null, fim: string | null) =>
    pool.query(
      `UPDATE entradas_fila SET criado_em = $2, primeiro_chamado_em = $3, chamado_em = $3, finalizado_em = $4 WHERE id = $1`,
      [id, criado, primeiro, fim],
    );

  it('exige login e valida as datas', async () => {
    expect((await request(app).get('/api/painel/relatorio')).status).toBe(401);
    const r = (q: Record<string, string>) => request(app).get('/api/painel/relatorio').set(auth()).query(q);
    expect((await r({ de: '29/11/2026' })).status).toBe(400);
    expect((await r({ de: '2026-02-31', ate: '2026-03-31' })).status).toBe(400);
    expect((await r({ de: '2026-11-10', ate: '2026-11-01' })).status).toBe(400);
    expect((await r({ de: '2024-01-01', ate: '2026-01-01' })).status).toBe(400);
    expect((await r({})).status).toBe(200);
  });

  it('calcula tempos de espera, taxas e agrupa por hora no fuso do restaurante', async () => {
    const a = await request(app).post('/api/fila').send(cliente());
    const b = await request(app).post('/api/fila').send(cliente({ nome: 'João', telefone: '48999990002', pessoas: 4 }));
    const c = await request(app).post('/api/fila').send(cliente({ nome: 'Ana', telefone: '48999990003' }));
    const d = await request(app).post('/api/fila').send(cliente({ nome: 'Fora', telefone: '48999990004' }));
    await pool.query(`UPDATE entradas_fila SET status = 'atendido' WHERE id = ANY($1)`, [[a.body.id, b.body.id]]);
    await pool.query(`UPDATE entradas_fila SET status = 'nao_compareceu' WHERE id = $1`, [c.body.id]);
    // 20/11 às 19:00 em Brasília (22:00 UTC): esperou 10 min até a chamada e chegou 2 min depois
    await horarios(a.body.id, '2026-11-20T22:00:00Z', '2026-11-20T22:10:00Z', '2026-11-20T22:12:00Z');
    // 20/11 às 19:30: esperou 30 min e chegou 4 min depois
    await horarios(b.body.id, '2026-11-20T22:30:00Z', '2026-11-20T23:00:00Z', '2026-11-20T23:04:00Z');
    // 20/11 às 20:00: chamado após 20 min e não veio
    await horarios(c.body.id, '2026-11-20T23:00:00Z', '2026-11-20T23:20:00Z', '2026-11-20T23:35:00Z');
    // 21/11 às 00:30 em Brasília (03:30 UTC): fora do período pedido
    await horarios(d.body.id, '2026-11-22T03:30:00Z', null, null);

    const r = await request(app).get('/api/painel/relatorio').set(auth()).query({ de: '2026-11-20', ate: '2026-11-21' });
    expect(r.status).toBe(200);
    const { resumo } = r.body;
    expect(resumo).toMatchObject({ grupos: 3, pessoas: 8, atendidos: 2, naoCompareceu: 1, cancelados: 0, aindaNaFila: 0 });
    expect(resumo.taxaNaoCompareceu).toBeCloseTo(1 / 3);
    expect(resumo.esperaChamada).toMatchObject({ media: 1200, mediana: 1200, max: 1800, n: 3 });
    expect(resumo.esperaTotal).toMatchObject({ media: (720 + 2040) / 2, n: 2 });
    expect(resumo.resposta).toMatchObject({ media: 180, n: 2 });
    expect(r.body.porHora).toEqual([
      { hora: 19, grupos: 2, pessoas: 6, espera_chamada_media: 1200 },
      { hora: 20, grupos: 1, pessoas: 2, espera_chamada_media: 1200 },
    ]);
    expect(r.body.porDia.map((x: { dia: string }) => x.dia)).toEqual(['2026-11-20']);
    expect(r.body.entradas.map((x: { nome: string }) => x.nome)).toEqual(['Ana', 'João', 'Maria']);
    expect(r.body.entradas[0].telefone).toBeUndefined();
  });

  it('mede a espera até a PRIMEIRA chamada, mesmo chamando de novo', async () => {
    const a = await request(app).post('/api/fila').send(cliente());
    await request(app).post(`/api/painel/fila/${a.body.id}/chamar`).set(auth());
    const { rows: [antes] } = await pool.query('SELECT primeiro_chamado_em FROM entradas_fila WHERE id = $1', [a.body.id]);
    await new Promise((ok) => setTimeout(ok, 20));
    await request(app).post(`/api/painel/fila/${a.body.id}/chamar`).set(auth());
    const { rows: [depois] } = await pool.query(
      'SELECT primeiro_chamado_em, chamado_em, vezes_chamado FROM entradas_fila WHERE id = $1', [a.body.id]);
    expect(depois.vezes_chamado).toBe(2);
    expect(depois.primeiro_chamado_em).toEqual(antes.primeiro_chamado_em);
    expect(depois.chamado_em.getTime()).toBeGreaterThan(depois.primeiro_chamado_em.getTime());
  });

  it('exclui registros que já saíram da fila (ex.: testes)', async () => {
    const a = await request(app).post('/api/fila').send(cliente());
    const url = `/api/painel/fila/${a.body.id}`;
    expect((await request(app).delete(url)).status).toBe(401);
    // quem ainda está na fila não pode ser apagado por engano
    expect((await request(app).delete(url).set(auth())).status).toBe(409);
    await request(app).post(`${url}/status`).set(auth()).send({ status: 'atendido' });
    expect((await request(app).delete(url).set(auth())).status).toBe(200);
    const r = await request(app).get('/api/painel/relatorio').set(auth());
    expect(r.body.resumo.grupos).toBe(0);
    expect((await request(app).delete(url).set(auth())).status).toBe(409);
  });
});
