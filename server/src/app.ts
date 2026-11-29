import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { z } from 'zod';
import { config } from './config.js';
import { exigirRecepcao, gerarToken, senhaConfere } from './auth.js';
import { normalizarTelefoneBR } from './telefone.js';
import { notificarChamada } from './notificador.js';
import * as fila from './fila.js';
import { gerarRelatorio } from './relatorio.js';

const uuid = z.uuid();

const cadastroSchema = z.object({
  nome: z.string().trim().min(2, 'Informe seu nome').max(60),
  sobrenome: z.string().trim().min(2, 'Informe seu sobrenome').max(80),
  telefone: z.string().trim(),
  pessoas: z.coerce.number().int().min(1, 'Mínimo 1 pessoa').max(30, 'Para grupos acima de 30, fale com a recepção'),
  consentimento: z.literal(true, { error: 'É preciso aceitar o aviso de privacidade' }),
});

/** Cadastro feito pela recepção: telefone e sobrenome opcionais (quem não tem celular é chamado na porta). */
const cadastroRecepcaoSchema = z.object({
  nome: z.string().trim().min(2, 'Informe o nome').max(60),
  sobrenome: z.string().trim().max(80).default(''),
  telefone: z.string().trim().default(''),
  pessoas: z.coerce.number().int().min(1, 'Mínimo 1 pessoa').max(30, 'Máximo 30 pessoas'),
  consentimento: z.literal(true, { error: 'Confirme que o cliente autorizou o uso dos dados' }),
});

const statusSchema = z.object({
  status: z.enum(['atendido', 'nao_compareceu', 'cancelado', 'aguardando']),
});

const data = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use datas no formato AAAA-MM-DD')
    // rejeita datas que não existem, como 31/02 (o Date do JS "rola" para março)
  .refine((d) => { const t = new Date(`${d}T00:00:00Z`); return !Number.isNaN(t.getTime()) && t.toISOString().startsWith(d); }, 'Data inválida');
const MAX_DIAS_RELATORIO = 366;

/** Data de hoje (AAAA-MM-DD) no fuso do restaurante. */
function hojeNoFuso(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: config.fusoHorario }).format(new Date());
}
function somarDias(d: string, dias: number): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + dias);
  return t.toISOString().slice(0, 10);
}

/** `avisarMudanca` é chamado sempre que a fila muda, para atualizar as telas em tempo real. */
export function criarApp(avisarMudanca: () => void = () => {}) {
  const app = express();
  app.use(cors({ origin: config.webUrl }));
  app.use(express.json({ limit: '10kb' }));

  app.get('/api/saude', (_req, res) => {
    res.json({ ok: true });
  });

  // ---------- Cliente (página aberta pelo QR code) ----------

  app.post('/api/fila', async (req, res) => {
    const parse = cadastroSchema.safeParse(req.body);
    if (!parse.success) {
      res.status(400).json({ erro: parse.error.issues[0]?.message ?? 'Dados inválidos' });
      return;
    }
    const telefone = normalizarTelefoneBR(parse.data.telefone);
    if (!telefone) {
      res.status(400).json({ erro: 'Telefone inválido. Use DDD + número, ex.: (48) 99999-8888' });
      return;
    }
    const existente = await fila.buscarAtivaPorTelefone(telefone);
    if (existente) {
      // Mesma pessoa leu o QR de novo: devolve a entrada que já existe em vez de duplicar.
      res.status(200).json({ ...existente, jaExistia: true });
      return;
    }
    const { nome, sobrenome, pessoas } = parse.data;
    const criada = await fila.criarEntrada({ nome, sobrenome, telefone, pessoas });
    avisarMudanca();
    res.status(201).json(criada);
  });

  app.get('/api/fila/:id', async (req, res) => {
    const token = String(req.query.token ?? '');
    if (!uuid.safeParse(req.params.id).success || !uuid.safeParse(token).success) {
      res.status(404).json({ erro: 'Entrada não encontrada' });
      return;
    }
    const status = await fila.statusDoCliente(req.params.id, token);
    if (!status) {
      res.status(404).json({ erro: 'Entrada não encontrada' });
      return;
    }
    res.json(status);
  });

  app.post('/api/fila/:id/cancelar', async (req, res) => {
    const token = String(req.body?.token ?? '');
    if (!uuid.safeParse(req.params.id).success || !uuid.safeParse(token).success) {
      res.status(404).json({ erro: 'Entrada não encontrada' });
      return;
    }
    const ok = await fila.cancelarPeloCliente(req.params.id, token);
    if (ok) avisarMudanca();
    res.status(ok ? 200 : 409).json({ ok });
  });

  // ---------- Recepção (painel) ----------

  app.post('/api/painel/login', (req, res) => {
    if (typeof req.body?.senha !== 'string' || !senhaConfere(req.body.senha)) {
      res.status(401).json({ erro: 'Senha incorreta' });
      return;
    }
    res.json({ token: gerarToken() });
  });

  app.get('/api/painel/fila', exigirRecepcao, async (_req, res) => {
    res.json(await fila.listarParaPainel());
  });

  app.post('/api/painel/fila', exigirRecepcao, async (req, res) => {
    const parse = cadastroRecepcaoSchema.safeParse(req.body);
    if (!parse.success) {
      res.status(400).json({ erro: parse.error.issues[0]?.message ?? 'Dados inválidos' });
      return;
    }
    let telefone: string | null = null;
    if (parse.data.telefone) {
      telefone = normalizarTelefoneBR(parse.data.telefone);
      if (!telefone) {
        res.status(400).json({ erro: 'Telefone inválido. Use DDD + número, ex.: (48) 99999-8888, ou deixe em branco' });
        return;
      }
      if (await fila.buscarAtivaPorTelefone(telefone)) {
        res.status(409).json({ erro: 'Este telefone já está na fila' });
        return;
      }
    }
    const { nome, sobrenome, pessoas } = parse.data;
    const criada = await fila.criarEntrada({ nome, sobrenome, telefone, pessoas, origem: 'recepcao' });
    avisarMudanca();
    res.status(201).json({ id: criada.id });
  });

  app.post('/api/painel/fila/:id/chamar', exigirRecepcao, async (req, res) => {
    if (!uuid.safeParse(req.params.id).success) {
      res.status(404).json({ erro: 'Entrada não encontrada' });
      return;
    }
    const entrada = await fila.chamar(String(req.params.id));
    if (!entrada) {
      res.status(409).json({ erro: 'Esta pessoa não está mais na fila' });
      return;
    }
    avisarMudanca();
    // Sem telefone (cadastro feito pela recepção): não há WhatsApp, a recepção chama na porta.
    const notificacao = entrada.telefone
      ? await notificarChamada({ nome: entrada.nome, telefone: entrada.telefone })
      : null;
    res.json({ entrada, notificacao });
  });

  app.post('/api/painel/fila/:id/status', exigirRecepcao, async (req, res) => {
    const parse = statusSchema.safeParse(req.body);
    if (!parse.success || !uuid.safeParse(req.params.id).success) {
      res.status(400).json({ erro: 'Status inválido' });
      return;
    }
    const entrada = await fila.mudarStatus(String(req.params.id), parse.data.status);
    if (!entrada) {
      res.status(409).json({ erro: 'Não é possível mudar para esse status agora' });
      return;
    }
    avisarMudanca();
    res.json(entrada);
  });

  app.delete('/api/painel/fila/:id', exigirRecepcao, async (req, res) => {
    if (!uuid.safeParse(req.params.id).success) {
      res.status(404).json({ erro: 'Registro não encontrado' });
      return;
    }
    const ok = await fila.excluir(String(req.params.id));
    if (!ok) {
      res.status(409).json({ erro: 'Só dá para excluir quem já saiu da fila' });
      return;
    }
    avisarMudanca();
    res.json({ ok: true });
  });

  // Relatório de estatísticas (só a recepção). Padrão: últimos 30 dias, contando hoje.
  app.get('/api/painel/relatorio', exigirRecepcao, async (req, res) => {
    const ate = req.query.ate ? data.safeParse(req.query.ate) : { success: true as const, data: hojeNoFuso() };
    const de = req.query.de
      ? data.safeParse(req.query.de)
      : { success: true as const, data: somarDias(ate.success ? ate.data : hojeNoFuso(), -29) };
    if (!de.success || !ate.success) {
      res.status(400).json({ erro: 'Datas inválidas. Use o formato AAAA-MM-DD.' });
      return;
    }
    const dias = (Date.parse(ate.data) - Date.parse(de.data)) / 86_400_000;
    if (dias < 0) {
      res.status(400).json({ erro: 'A data inicial precisa ser antes da final.' });
      return;
    }
    if (dias >= MAX_DIAS_RELATORIO) {
      res.status(400).json({ erro: `Escolha um período de até ${MAX_DIAS_RELATORIO} dias.` });
      return;
    }
    res.json(await gerarRelatorio({ de: de.data, ate: ate.data }));
  });

  // ---------- Site (React) ----------
  // Em produção a própria API entrega o site já compilado (web/dist), assim site, API e
  // WebSocket ficam no mesmo endereço e não há problema de CORS.
  const pastaSite = config.webDist ?? fileURLToPath(new URL('../../web/dist', import.meta.url));
  if (existsSync(pastaSite)) {
    app.use(express.static(pastaSite, { index: false }));
    app.get(/^(?!\/api\/|\/socket\.io\/).*/, (_req, res) => {
      res.sendFile('index.html', { root: pastaSite });
    });
  }

  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error(err);
    res.status(500).json({ erro: 'Erro interno' });
  });

  return app;
}
