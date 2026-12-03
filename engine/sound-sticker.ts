/**
 * Envio de figurinha com som.
 *
 * O WhatsApp representa a figurinha sonora como uma StickerMessage que carrega uma
 * AudioMessage no campo 26, embrulhada em um FutureProofMessage no campo 134 de Message:
 *
 *   Message
 *    └─ 134 FutureProofMessage
 *         └─ 1 Message
 *              └─ 26 StickerMessage (WebP animado)
 *                   └─ 26 AudioMessage (Ogg/Opus + streamingSidecar)
 *
 * Esses dois campos não existem no protobuf do Baileys 7.0.0-rc14, então os bytes são
 * montados aqui e anexados por um encoder adaptado. O formato vem de engenharia
 * reversa do aplicativo e pode mudar em versões futuras do WhatsApp.
 */
import { createCipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  BufferJSON, generateWAMessageFromContent, getMediaKeys, prepareWAMessageMedia, proto,
  type WAMessage, type WASocket,
} from '@whiskeysockets/baileys';

const FIELD_STICKER = 26;          // Message.stickerMessage
const FIELD_STICKER_AUDIO = 26;    // StickerMessage.<áudio>, ausente no proto do Baileys
const FIELD_SOUND_WRAPPER = 134;   // Message.<FutureProofMessage da figurinha sonora>, ausente no proto do Baileys
const FIELD_FUTURE_PROOF_MESSAGE = 1;
const SIDECAR_CHUNK = 64 * 1024;

/**
 * Marca o objeto Message que deve sair no formato sonoro. É um Symbol enumerável para
 * sobreviver aos `{ ...message }` que o Baileys faz em alguns caminhos (grupos, reenvio).
 * O protobufjs ignora chaves Symbol, então a marca não vaza para outras mensagens.
 */
export const SOUND_STICKER_BYTES = Symbol.for('bot-figurinha-som.wrapper');
type MarkedMessage = proto.IMessage & { [SOUND_STICKER_BYTES]?: Uint8Array };

function varint(value: number): Buffer {
  const bytes: number[] = [];
  do {
    let byte = value % 128;
    value = Math.floor(value / 128);
    if (value) byte |= 0x80;
    bytes.push(byte);
  } while (value);
  return Buffer.from(bytes);
}

/** Campo protobuf do tipo "length-delimited" (wire type 2). */
function lengthField(field: number, payload: Uint8Array): Buffer {
  return Buffer.concat([varint(field * 8 + 2), varint(payload.length), payload]);
}

/** Bytes do FutureProofMessage que vai no campo 134. */
export function buildSoundStickerWrapper(sticker: proto.Message.IStickerMessage, audio: proto.Message.IAudioMessage): Buffer {
  const stickerBytes = Buffer.concat([
    proto.Message.StickerMessage.encode(sticker).finish(),
    lengthField(FIELD_STICKER_AUDIO, proto.Message.AudioMessage.encode(audio).finish()),
  ]);
  const innerMessage = lengthField(FIELD_STICKER, stickerBytes);
  return lengthField(FIELD_FUTURE_PROOF_MESSAGE, innerMessage);
}

let encoderInstalled = false;
/**
 * Troca `proto.Message.encode` por uma versão que, para mensagens marcadas, envia o
 * envelope 134 no lugar do campo 26. As demais mensagens passam direto pelo original.
 * O Baileys chama essa função também ao copiar a mensagem para os seus outros aparelhos
 * (deviceSentMessage), então a cópia sai no mesmo formato.
 */
export function installSoundStickerEncoder(): void {
  if (encoderInstalled) return;
  const original = proto.Message.encode;
  const patched = function encode(message: MarkedMessage, writer?: Parameters<typeof original>[1]) {
    const wrapper = message?.[SOUND_STICKER_BYTES];
    if (!wrapper) return original.call(proto.Message, message, writer);
    // `stickerMessage` fica no objeto só para o Baileys marcar mediatype="sticker" na stanza.
    const { stickerMessage: _visibleOnlyToBaileys, ...rest } = message;
    const out = original.call(proto.Message, rest, writer);
    out.uint32(FIELD_SOUND_WRAPPER * 8 + 2).bytes(wrapper);
    return out;
  };
  proto.Message.encode = patched as typeof original;
  encoderInstalled = true;
}

// ---------------------------------------------------------------- figurinha com som RECEBIDA

/**
 * Nome da propriedade onde fica o áudio de uma figurinha com som recebida (dentro do stickerMessage).
 * É texto comum (e não Symbol) para sobreviver ao arquivo de pedidos pendentes; o protobuf ignora campos
 * que não conhece, então ela nunca é enviada adiante.
 */
export const STICKER_AUDIO = 'soundStickerAudio';
type StickerWithAudio = proto.Message.IStickerMessage & { [STICKER_AUDIO]?: proto.Message.IAudioMessage };

/** O áudio de uma figurinha com som recebida (ou undefined, se for figurinha comum). */
export function stickerAudio(sticker: proto.Message.IStickerMessage | null | undefined): proto.Message.IAudioMessage | undefined {
  return (sticker as StickerWithAudio | null | undefined)?.[STICKER_AUDIO];
}

/** Campos "length-delimited" de primeiro nível de um protobuf: [número do campo, bytes]. */
function lengthFields(data: Uint8Array): [number, Uint8Array][] {
  const fields: [number, Uint8Array][] = [];
  let pos = 0;
  const varintAt = () => {
    let result = 0, shift = 0, byte: number;
    do {
      if (pos >= data.length) throw new Error('protobuf truncado');
      byte = data[pos++]!;
      result += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    } while (byte & 0x80);
    return result;
  };
  while (pos < data.length) {
    const tag = varintAt(), field = Math.floor(tag / 8), wire = tag % 8;
    if (wire === 0) varintAt();
    else if (wire === 1) pos += 8;
    else if (wire === 5) pos += 4;
    else if (wire === 2) { const size = varintAt(); fields.push([field, data.subarray(pos, pos + size)]); pos += size; }
    else throw new Error(`tipo de campo ${wire} não suportado`);
    if (pos > data.length) throw new Error('protobuf truncado');
  }
  return fields;
}
const fieldBytes = (data: Uint8Array, field: number) => lengthFields(data).find(([number]) => number === field)?.[1];

/** Lê o envelope 134 → 1 → 26 (figurinha) → 26 (áudio) de uma Message. Undefined se não for figurinha com som. */
export function readSoundSticker(message: Uint8Array): { sticker: proto.Message.IStickerMessage; audio?: proto.Message.IAudioMessage } | undefined {
  try {
    const wrapper = fieldBytes(message, FIELD_SOUND_WRAPPER);
    const inner = wrapper && fieldBytes(wrapper, FIELD_FUTURE_PROOF_MESSAGE);
    const stickerBytes = inner && fieldBytes(inner, FIELD_STICKER);
    if (!stickerBytes) return undefined;
    const audioBytes = fieldBytes(stickerBytes, FIELD_STICKER_AUDIO);
    return {
      sticker: proto.Message.StickerMessage.decode(stickerBytes),
      audio: audioBytes ? proto.Message.AudioMessage.decode(audioBytes) : undefined,
    };
  } catch { return undefined; }
}

/** Bytes da tag do campo 134 tipo 2 (varint de 134 × 8 + 2): procura rápida antes de ler os campos. */
const SOUND_TAG = Buffer.from([0xb2, 0x08]);
let decoderInstalled = false;

/**
 * O Baileys joga fora os campos que não conhece, então uma figurinha com som RECEBIDA chegaria vazia.
 * Este decoder adaptado lê o envelope 134 antes que ele se perca e devolve a mensagem como uma figurinha
 * comum (`stickerMessage`), com o áudio guardado nela (veja `stickerAudio`). Vale também para mensagens
 * citadas, que passam pelo mesmo decoder. As demais mensagens saem exatamente como antes (há teste).
 */
export function installSoundStickerDecoder(): void {
  if (decoderInstalled) return;
  const original = proto.Message.decode as (...args: unknown[]) => proto.Message;
  const patched = function decode(...args: unknown[]): proto.Message {
    const [source, length] = args as [Uint8Array | { buf: Uint8Array; pos: number } | undefined, number | undefined];
    let bytes: Uint8Array | undefined;
    if (source instanceof Uint8Array) bytes = source;
    else if (source && typeof length === 'number') bytes = source.buf.subarray(source.pos, source.pos + length);
    const message = original.apply(proto.Message, args);
    if (bytes && !message.stickerMessage && Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).indexOf(SOUND_TAG) >= 0) {
      const sound = readSoundSticker(bytes);
      if (sound) {
        if (sound.audio) (sound.sticker as StickerWithAudio)[STICKER_AUDIO] = sound.audio;
        message.stickerMessage = sound.sticker as proto.Message.StickerMessage;
      }
    }
    return message;
  };
  proto.Message.decode = patched as unknown as typeof proto.Message.decode;
  decoderInstalled = true;
}

/**
 * streamingSidecar do áudio: um HMAC-SHA256 truncado em 10 bytes para cada bloco de 64 KiB
 * do arquivo cifrado, encadeado com os 16 bytes anteriores (o IV, no primeiro bloco).
 * Refaz a cifragem com a mesma mediaKey do upload e confere o hash antes de confiar no resultado.
 */
export async function createStreamingSidecar(audio: Buffer, mediaKey: Uint8Array, fileEncSha256: Uint8Array): Promise<Buffer> {
  const { iv, cipherKey, macKey } = await getMediaKeys(Buffer.from(mediaKey), 'audio');
  if (!iv || !cipherKey || !macKey) throw new Error('Não consegui derivar as chaves do áudio.');
  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
  const encrypted = Buffer.concat([cipher.update(audio), cipher.final()]);
  const mac = createHmac('sha256', macKey).update(iv).update(encrypted).digest().subarray(0, 10);
  const hash = createHash('sha256').update(encrypted).update(mac).digest();
  if (hash.length !== fileEncSha256.length || !timingSafeEqual(hash, Buffer.from(fileEncSha256)))
    throw new Error('O áudio cifrado não confere com o que foi enviado ao servidor.');
  const parts: Buffer[] = [];
  for (let start = 0; start < encrypted.length; start += SIDECAR_CHUNK) {
    const previous = start === 0 ? iv : encrypted.subarray(start - 16, start);
    const chunk = encrypted.subarray(start, start + SIDECAR_CHUNK);
    parts.push(createHmac('sha256', macKey).update(previous).update(chunk).digest().subarray(0, 10));
  }
  return Buffer.concat(parts);
}

export type SoundStickerInput = {
  sticker: Buffer;      // WebP animado 512×512
  audio: Buffer;        // Ogg/Opus
  durationMs: number;
  quoted?: WAMessage;
  /** Áudio que já começou a subir antes (enquanto o vídeo era convertido). Se falhar, sobe de novo. */
  uploadedAudio?: Promise<proto.Message.IAudioMessage>;
};

const uploadOptions = (socket: WASocket) => ({ upload: socket.waUploadToServer, mediaUploadTimeoutMs: 60_000 });

/**
 * Sobe o áudio da figurinha (com o streamingSidecar). Pode começar antes de a imagem ficar pronta:
 * o áudio sai da conversão em ~0,3 s, e a imagem leva alguns segundos.
 */
export async function uploadStickerAudio(socket: WASocket, audio: Buffer): Promise<proto.Message.IAudioMessage> {
  const sound = await prepareWAMessageMedia({ audio, mimetype: 'audio/ogg; codecs=opus', seconds: 1 }, uploadOptions(socket));
  const audioMessage = sound.audioMessage;
  if (!audioMessage?.mediaKey || !audioMessage.fileEncSha256) throw new Error('Falha ao preparar o áudio da figurinha.');
  audioMessage.streamingSidecar = await createStreamingSidecar(audio, audioMessage.mediaKey, audioMessage.fileEncSha256);
  return audioMessage;
}

/**
 * Faz upload das duas mídias (ao mesmo tempo), monta a mensagem sonora e envia.
 * Devolve o id da mensagem e o áudio enviado (para o bot lembrar o som dessa figurinha; veja SoundMemory).
 */
export class UnconfirmedRelayError extends Error {}

export async function sendSoundSticker(socket: WASocket, jid: string, input: SoundStickerInput): Promise<{ id: string; audio: proto.Message.IAudioMessage }> {
  if (!socket.user?.id) throw new Error('Socket ainda não autenticado.');
  const [visual, audioMessage] = await Promise.all([
    prepareWAMessageMedia({ sticker: input.sticker, isAnimated: true, width: 512, height: 512 }, uploadOptions(socket)),
    (input.uploadedAudio ?? Promise.reject(new Error('sem upload prévio'))).catch(() => uploadStickerAudio(socket, input.audio)),
  ]);
  if (!visual.stickerMessage) throw new Error('Falha ao preparar as mídias da figurinha.');
  audioMessage.seconds = Math.max(1, Math.ceil(input.durationMs / 1000));

  const message = generateWAMessageFromContent(jid, visual, { userJid: socket.user.id, quoted: input.quoted });
  const content = message.message as MarkedMessage | null | undefined;
  if (!content?.stickerMessage || !message.key.id) throw new Error('Falha ao montar a mensagem.');
  content.stickerMessage.isAnimated = true;
  content[SOUND_STICKER_BYTES] = buildSoundStickerWrapper(content.stickerMessage, audioMessage);

  installSoundStickerEncoder();
  try {
    await socket.relayMessage(jid, content, { messageId: message.key.id });
  } catch (cause) {
    throw new UnconfirmedRelayError('O envio ficou sem confirmação. Confira a conversa antes de tentar novamente.', { cause });
  }
  return { id: message.key.id, audio: audioMessage };
}

/**
 * Memória do som das figurinhas com som vistas pelo bot (as que ele fez e as que chegaram nas conversas),
 * em `dados/figurinhas-com-som.json`. Precisa existir porque, quando alguém RESPONDE a uma figurinha com som,
 * o WhatsApp copia na resposta só a imagem: o som só é achado pelo id da mensagem original.
 * Guarda as 1000 mais recentes (só as chaves para baixar o áudio, nada de conteúdo de conversa).
 */
export class SoundMemory {
  private readonly items = new Map<string, proto.Message.IAudioMessage>();
  private readonly file: string;
  private saveTimer: NodeJS.Timeout | undefined;

  constructor(dir: string, private readonly limit = 1000) {
    this.file = join(dir, 'figurinhas-com-som.json');
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8'), BufferJSON.reviver) as [string, proto.Message.IAudioMessage][];
      for (const [id, audio] of saved) if (id && audio) this.items.set(id, audio);
    } catch { /* ainda não há memória */ }
  }

  get size(): number { return this.items.size; }

  get(id: string | null | undefined): proto.Message.IAudioMessage | undefined {
    return id ? this.items.get(id) : undefined;
  }

  remember(id: string | null | undefined, audio: proto.Message.IAudioMessage | undefined): void {
    if (!id || !audio?.mediaKey || !audio.directPath) return;
    this.items.delete(id);
    this.items.set(id, audio);
    while (this.items.size > this.limit) this.items.delete(this.items.keys().next().value!);
    // Grava pouco depois (várias figurinhas seguidas = uma gravação só).
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 2000);
    this.saveTimer.unref?.();
  }

  flush(): void {
    clearTimeout(this.saveTimer);
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const temp = `${this.file}.tmp`;
      writeFileSync(temp, JSON.stringify([...this.items], BufferJSON.replacer));
      renameSync(temp, this.file);
    } catch { /* sem disco: fica só na memória */ }
  }
}
