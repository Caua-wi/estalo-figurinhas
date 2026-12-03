import './runtime.mjs';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const { convert, send, status, connect } = await import('./engine/api.ts');
const { probe, checkTools } = await import('./engine/ffmpeg.ts');
const problems = await checkTools();
if (problems.length) throw new Error(problems.join('\n'));
const port = Number(process.env.PORT || 3971);
const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
const uploadDir = resolve(process.env.ESTALO_DATA_DIR || '.local', 'uploads');
await mkdir(uploadDir, { recursive: true });
const uploads = new Map();
const jobs = new Map();
const retention = 60 * 60 * 1000;
let receiving = false;
let active = null;
const maxSize = 64 * 1024 * 1024;
const types = { '.css':'text/css', '.js':'text/javascript', '.html':'text/html', '.svg':'image/svg+xml', '.png':'image/png' };

function fail(code, message) { throw Object.assign(new Error(message), { httpCode: code }); }
function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}
async function body(req, limit) {
  if (Number(req.headers['content-length']) > limit) fail(413, 'O arquivo excede o limite permitido.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) fail(413, 'O arquivo excede o limite permitido.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function clean() {
  const cutoff = Date.now() - retention;
  for (const [key, job] of jobs) if (job.time < cutoff && active?.job !== key) jobs.delete(key);
  for (const name of await readdir(uploadDir)) {
    if (!/^[a-f\d-]{36}\.mp4$/.test(name)) continue;
    const id = name.slice(0,-4);
    if (active?.id === id) continue;
    const path = join(uploadDir,name);
    const time = uploads.get(id)?.time ?? (await stat(path)).mtimeMs;
    if (time < cutoff) { await unlink(path); uploads.delete(id); }
  }
}
await clean();
setInterval(() => clean().catch(() => {}), 60000).unref();

async function upload(req, res) {
  if (receiving || uploads.size >= 32) fail(429, 'Limite de uploads locais atingido. Tente novamente mais tarde.');
  if (req.headers['content-type']?.split(';')[0] !== 'video/mp4') fail(415, 'Selecione um arquivo MP4.');
  receiving = true;
  const id = randomUUID();
  const path = join(uploadDir, id + '.mp4');
  try {
    const bytes = await body(req,maxSize);
    if (bytes.length < 12 || bytes.toString('ascii',4,8) !== 'ftyp') fail(415,'O arquivo não é um MP4 reconhecido.');
    await writeFile(path, bytes, { flag:'wx' });
    let info;
    try { info = await probe(path); } catch { fail(422, 'Não consegui ler esse vídeo MP4.'); }
    if (!info.hasVideo || !info.durationSec) fail(422, 'O MP4 precisa ter vídeo com duração definida.');
    if (info.width * info.height > 4096 * 2304) fail(422, 'Escolha um vídeo de até 4K.');
    uploads.set(id, { path, duration:info.durationSec, time:Date.now() });
    json(res,201,{ id, duration:info.durationSec, hasAudio:info.hasAudio });
  } finally {
    receiving = false;
    if (!uploads.has(id)) await unlink(path).catch(() => {});
  }
}
async function processJob(job, source, start, end, mode) {
  try {
    const sticker = await convert(source.path, start, end, mode);
    job.state = 'sending';
    job.message = 'Enviando a figurinha para a conversa privada…';
    job.message = await send(sticker);
    job.state = 'sent';
  } catch (error) {
    job.state = 'error';
    job.message = error.message || 'Falha ao preparar ou enviar a figurinha.';
  } finally { active = null; job.time = Date.now(); }
}
async function submit(req, res) {
  let data;
  const raw = await body(req, 4096);
  try { data = JSON.parse(raw.toString()); } catch { fail(400,'Pedido inválido.'); }
  if (!data || Object.keys(data).some(key => !['id','start','end','mode'].includes(key))) fail(400,'Parâmetros de envio inválidos.');
  const { id,start,end,mode } = data;
  const source = uploads.get(id);
  if (!source) fail(404,'Arquivo expirado. Selecione o MP4 novamente.');
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > source.duration + 0.001 || end-start > 8.000001)
    fail(400,'Escolha um trecho válido de até 8 segundos dentro do vídeo.');
  if (!['contain','cover'].includes(mode)) fail(400,'Enquadramento inválido.');
  if (active) fail(409,'Já existe uma figurinha em processamento.');
  if (status().connection !== 'online') fail(409,'Vincule a conta de teste antes de enviar.');
  const key = randomUUID();
  const job = { state:'converting', message:'Convertendo a imagem e o áudio…', time:Date.now() };
  active = { id, job:key };
  jobs.set(key, job);
  void processJob(job,source,start,end,mode);
  json(res,202,{job:key});
}
const server = http.createServer(async (req,res) => {
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  try {
    const host = req.headers.host;
    if (!hosts.has(host) || (req.headers.origin && req.headers.origin !== 'http://' + host)) fail(403,'Acesso apenas pelo editor local.');
    const path = new URL(req.url,'http://' + host).pathname;
    if (req.method === 'POST') {
      if (req.headers['x-estalo'] !== '1') fail(403,'Abra o editor local para continuar.');
      if (path === '/api/upload') return await upload(req,res);
      if (path === '/api/send') return await submit(req,res);
      if (path === '/api/connect' && process.env.ESTALO_TEST !== '1') {
        await connect();
        return json(res,200,status());
      }
    }
    if (req.method === 'GET') {
      if (path === '/api/status') return json(res,200,status());
      if (path.startsWith('/api/jobs/')) {
        const job = jobs.get(path.slice(10));
        if (!job) fail(404,'Envio não encontrado.');
        return json(res,200,{state:job.state,message:job.message});
      }
      const name = path === '/' ? 'index.html' : path.slice(1);
      if (/^[a-zA-Z0-9_.-]+$/.test(name) && types[extname(name)]) {
        const file = await readFile(join('public',name)).catch(() => null);
        if (file) { res.writeHead(200,{'Content-Type':types[extname(name)]}); return res.end(file); }
      }
    }
    fail(404,'Página não encontrada.');
  } catch (error) {
    if (!res.headersSent && !res.destroyed) json(res,error.httpCode || 500,{ error:error.httpCode ? error.message : 'Falha local. Verifique a configuração no README e tente novamente.' });
  }
});
server.requestTimeout = 120000;
server.listen(port,'127.0.0.1',() => {
  console.log(`Estalo em http://127.0.0.1:${port}`);
  if (process.env.ESTALO_TEST !== '1' && existsSync('.local/session/creds.json')) connect().catch(() => {});
});
