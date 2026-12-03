// Conversão e envio adaptados de whatsapp-figurinhas-com-som, © 2026 Gabriel Fonseca Silva (MIT).
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import makeWASocket, { DisconnectReason, jidNormalizedUser, useMultiFileAuthState, type WASocket } from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { createAnimatedSticker, type StickerOptions } from './convert.js';
import { sendSoundSticker, UnconfirmedRelayError } from './sound-sticker.js';
import { forgetWhatsAppVersion, whatsAppVersion } from './wa-version.js';

export const sessionDirectory = fileURLToPath(new URL('../.local/session/', import.meta.url));
const configured = process.env.DESTINO ?? 'self';
if (configured !== 'self' && !/^[1-9]\d{6,14}$/.test(configured)) {
  throw new Error('DESTINO inválido no .env. Use self ou um número com DDI e DDD, apenas dígitos.');
}
const logger = pino({ level: 'silent' });
let connection: 'offline' | 'connecting' | 'qr' | 'online' = 'offline';
let qr: string | null = null;
let detail = 'Vincule a conta de teste.';
let socket: WASocket | undefined;
let attempts = 0;
let qrRevision = 0;
let retry: NodeJS.Timeout | undefined;
let starting = false;

export function status() {
  const destination = configured === 'self' ? 'Conversa com você na conta de teste' : 'Número terminado em ' + configured.slice(-4);
  return { connection, qr, destination, detail };
}

async function openSocket() {
  if (socket || starting) return;
  starting = true;
  connection = 'connecting';
  detail = 'Conectando ao WhatsApp…';
  try {
    const { state, saveCreds } = await useMultiFileAuthState(sessionDirectory);
    const { version } = await whatsAppVersion();
    const current = makeWASocket({ version, auth: state, logger, markOnlineOnConnect: false, syncFullHistory: false });
    socket = current;
    let writes = Promise.resolve();
    current.ev.on('creds.update', () => {
      writes = writes.then(saveCreds).catch(() => {
        detail = 'Falha ao salvar a sessão. Confira o espaço e as permissões da pasta .local.';
      });
    });
    current.ev.on('connection.update', update => {
      if (socket !== current) return;
      if (update.qr) {
        const revision = ++qrRevision;
        qr = null;
        connection = 'connecting';
        QRCode.toDataURL(update.qr, { width: 288, margin: 4 }).then(image => {
          if (socket !== current || qrRevision !== revision) return;
          qr = image;
          connection = 'qr';
          detail = 'Escaneie com a conta de teste.';
        }).catch(() => { current.end(new Error('Não foi possível gerar o QR.')); });
      }
      if (update.connection === 'open') {
        qrRevision++;
        qr = null;
        attempts = 0;
        connection = 'online';
        detail = 'Conta de teste vinculada.';
      }
      if (update.connection !== 'close') return;
      qrRevision++;
      qr = null;
      socket = undefined;
      connection = 'offline';
      const code = (update.lastDisconnect?.error as { output?: { statusCode?: number } })?.output?.statusCode;
      if (code === DisconnectReason.loggedOut || code === DisconnectReason.badSession) {
        detail = 'Sessão encerrada. Feche o Estalo, remova .local/session e abra novamente para vincular.';
        return;
      }
      if (code === DisconnectReason.connectionReplaced || code === DisconnectReason.forbidden) {
        detail = 'Conexão recusada ou substituída. Confira a conta de teste e feche outras cópias do Estalo.';
        return;
      }
      if (code === 405) forgetWhatsAppVersion();
      if (++attempts > 4) {
        detail = 'Conexão interrompida. Confira a internet e clique para vincular novamente.';
        return;
      }
      connection = 'connecting';
      detail = 'Reconectando ao WhatsApp…';
      retry = setTimeout(() => {
        retry = undefined;
        void writes.then(openSocket).catch(() => {});
      }, code === DisconnectReason.restartRequired ? 500 : 1000 * 2 ** (attempts - 1));
    });
  } catch {
    connection = 'offline';
    detail = 'Falha ao iniciar a conexão. Confira a internet e as permissões da pasta .local.';
    throw new Error(detail);
  } finally {
    starting = false;
  }
}

export async function connect() {
  if (retry || socket || starting) return;
  attempts = 0;
  await openSocket();
}

export async function convert(path: string, start: number, end: number, mode: 'contain' | 'cover') {
  const seconds = end - start;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || seconds < 0.2 - 1e-9 || seconds > 8 + 1e-9) {
    throw new Error('Escolha um trecho entre 0,2 e 8 segundos.');
  }
  if (mode !== 'contain' && mode !== 'cover') throw new Error('Escolha um enquadramento válido.');
  const options: StickerOptions = { fit: mode === 'cover' ? 'cortar' : 'inteiro', startSeconds: start,
    maxSeconds: Math.round(seconds * 1000) / 1000, meta: { packName: 'Estalo' } };
  const result = await createAnimatedSticker(await readFile(path), { ...options, withAudio: true });
  return { ...result, source: path, options };
}

export async function send(result: Awaited<ReturnType<typeof convert>>): Promise<string> {
  const current = socket;
  if (connection !== 'online' || !current?.user?.id) throw new Error('O WhatsApp está desconectado. Vincule a conta e tente novamente.');
  const jid = configured === 'self' ? jidNormalizedUser(current.user.id) : configured + '@s.whatsapp.net';
  if (!/^[1-9]\d{5,19}@s\.whatsapp\.net$/.test(jid)) throw new Error('Destino privado indisponível. Confira DESTINO e a sessão.');
  if (configured !== 'self') {
    const found = await current.onWhatsApp(configured);
    if (!found?.some(entry => entry.exists && entry.jid === jid)) throw new Error('O WhatsApp não confirmou o número configurado em DESTINO.');
  }
  let reason = !result.hasAudio ? 'O MP4 não tem faixa de áudio.' : result.audioSilent ?
    'O trecho selecionado está em silêncio.' : 'Não foi possível extrair o áudio.';
  if (result.audio && !result.audioSilent) {
    try {
      await sendSoundSticker(current, jid, { sticker: result.sticker, audio: result.audio, durationMs: result.durationMs });
      return 'Figurinha enviada com faixa de áudio. Toque nela no celular para conferir o som.';
    } catch (error) {
      if (error instanceof UnconfirmedRelayError) throw error;
      reason = 'Não foi possível preparar a versão sonora para envio.';
    }
  }
  const plain = result.soundOnly ? await createAnimatedSticker(await readFile(result.source), result.options) : result;
  const sent = await current.sendMessage(jid, { sticker: plain.sticker, isAnimated: true, width: 512, height: 512 });
  if (!sent?.key.id) throw new Error('Envio sem confirmação. Confira a conversa antes de repetir.');
  return 'Figurinha enviada sem som. ' + reason;
}
