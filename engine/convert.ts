import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ConversionError, ffmpeg, mapLimit, PARALLEL, probe, ToolError, withTempDir } from './ffmpeg.js';
import { addStickerMetadata, inspectWebp, type StickerMetadata } from './webp.js';

/** Limites das figurinhas do WhatsApp (repositório oficial WhatsApp/stickers). */
export const STICKER_SIZE = 512;
export const MAX_STATIC_BYTES = 100_000;
export const MAX_ANIMATED_BYTES = 500_000;
export const MAX_SECONDS = 10;
/** Duração usada quando ninguém pede um trecho ("!som" sem tempo, ou só com o início). */
export const DEFAULT_SECONDS = 10;
/**
 * Figurinha COM SOM: o WhatsApp aceita bem mais que os limites oficiais da figurinha comum.
 * Medido em novembro de 2026 (Android): tocaram até o fim figurinhas de 60 s e de 1,36 MB.
 *
 * MAX_SOUND_SECONDS pode ser aumentado para até 60. Ficou em 30 porque, quanto mais longa, mais a conversão
 * demora (segura a fila do grupo) e mais a imagem perde qualidade para caber no tamanho. Para mudar, troque
 * só o número abaixo: o limite do áudio e os textos de ajuda acompanham.
 */
export const MAX_SOUND_SECONDS = 30;
/** Com folga abaixo do 1,36 MB que tocou no teste (há relato de que a partir de 1,4 MB a figurinha não abre). */
export const MAX_SOUND_BYTES = 1_000_000;
export const MAX_INPUT_BYTES = 64 * 1024 * 1024;
/** Áudio Opus a 64 kbit/s: ~9,5 KB por segundo, com folga. */
export const MAX_AUDIO_BYTES = Math.max(256_000, MAX_SOUND_SECONDS * 12_000);
/** Resolução máxima aceita (vídeo até 4K; foto até 100 megapixels): acima disso só gasta CPU e memória. */
export const MAX_VIDEO_PIXELS = 4096 * 2304;
export const MAX_IMAGE_PIXELS = 100_000_000;

/** Espaço guardado para o bloco EXIF com nome do pacote. */
const METADATA_RESERVE = 2_000;
/** Volume máximo abaixo disso (dBFS) conta como "sem som audível". */
const SILENCE_DB = -50;

/**
 * Como o vídeo ocupa o quadrado 512×512:
 * - `cortar` (padrão): preenche o quadrado inteiro cortando o excesso no centro, sem bordas.
 * - `inteiro`: mostra o quadro todo, com bordas transparentes onde sobrar espaço.
 */
export type FitMode = 'cortar' | 'inteiro';

export type StickerOptions = {
  fit?: FitMode;
  meta?: StickerMetadata;
  /** Também extrai o áudio (em paralelo com a imagem). */
  withAudio?: boolean;
  /** Começa neste segundo do vídeo (padrão 0). */
  startSeconds?: number;
  /** Duração desejada. Padrão 10 s; no máximo 30 s com som (MAX_SOUND_SECONDS) ou 10 s sem som. */
  maxSeconds?: number;
  /** Recebe o tempo de cada etapa, para medir desempenho. */
  onStep?: (step: string, ms: number) => void;
  /** Chamado assim que o áudio fica pronto (e não está mudo), antes da imagem: dá para começar a enviá-lo. */
  onAudio?: (audio: Buffer) => void;
};

export type StickerResult = {
  sticker: Buffer;
  animated: boolean;
  durationMs: number;
  /** O vídeo era mais longo que 10 s e só o começo foi usado. */
  trimmed: boolean;
  /** Trecho usado, em segundos do vídeo de origem. */
  startSeconds?: number;
  clipSeconds?: number;
  /** O arquivo de origem tem uma faixa de áudio. */
  hasAudio: boolean;
  /**
   * Passou dos limites da figurinha comum (500 KB, 10 s): só serve para mandar com som.
   * Se o som não puder ir junto, é preciso converter de novo sem `withAudio`.
   */
  soundOnly?: boolean;
  /** Áudio Ogg/Opus pronto, quando `withAudio` foi pedido e deu certo. */
  audio?: Buffer;
  /** A faixa de áudio existe, mas está em silêncio. */
  audioSilent?: boolean;
  /** Por que o áudio não pôde ser preparado (a figurinha em si saiu). */
  audioError?: Error;
};

/**
 * Degraus de qualidade, do melhor para o mais leve: [quadros/s, qualidade WebP, resolução de trabalho].
 * Abaixo de 512 o conteúdo é reduzido e ampliado de volta: o arquivo fica menor e a figurinha
 * continua do mesmo tamanho na tela.
 */
const LADDER: readonly (readonly [number, number, number])[] = [
  [15, 60, 512], [12, 50, 512], [10, 45, 448], [10, 35, 384], [8, 30, 320], [6, 25, 256], [5, 20, 192],
];

function withMetadata(webp: Buffer, meta?: StickerMetadata): Buffer {
  return meta?.packName || meta?.publisher ? addStickerMetadata(webp, meta) : webp;
}

/**
 * Pulo até o início do trecho. Antes do -i, o FFmpeg pula direto para perto do ponto e decodifica
 * só a partir dali: rápido e preciso no quadro (porque o vídeo é recodificado depois).
 */
function seekArgs(start: number): string[] {
  return start > 0 ? ['-ss', start.toFixed(3)] : [];
}

function formatSeconds(seconds: number): string {
  const s = Math.floor(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Recusa logo, antes de decodificar, imagens e vídeos com resolução absurda (8K, fotos de 200 MP, arquivos forjados). */
function checkResolution(info: { width?: number; height?: number }, maxPixels: number, kind: 'vídeo' | 'imagem'): void {
  const { width = 0, height = 0 } = info;
  if (width * height > maxPixels || Math.max(width, height) > 16384)
    throw new ConversionError(`Esse ${kind} tem resolução alta demais (${width}×${height}). ` +
      (kind === 'vídeo' ? 'Mande em 4K ou menos.' : 'Mande uma foto menor.'), 'RESOLUCAO');
}

function checkInput(input: Buffer): void {
  if (!input.length) throw new ConversionError('O arquivo veio vazio.', 'ARQUIVO-VAZIO');
  if (input.length > MAX_INPUT_BYTES) throw new ConversionError('O arquivo passa de 64 MiB.', 'TAMANHO');
}

/** Primeira etapa: só ajusta o enquadramento (o resto fica para os degraus). */
function framingFilter(fit: FitMode, fps?: number): string {
  const S = STICKER_SIZE;
  const steps = [fps ? `fps=${fps}` : ''];
  if (fit === 'cortar') steps.push(`scale=${S}:${S}:force_original_aspect_ratio=increase:flags=lanczos`, `crop=${S}:${S}`);
  else steps.push(`scale=${S}:${S}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos`);
  steps.push('setsar=1');
  return steps.filter(Boolean).join(',');
}

/** Filtro de um degrau, aplicado sobre o intermediário já enquadrado (largura w × altura h). */
function stepFilter(fit: FitMode, [fps, , detail]: readonly [number, number, number], w: number, h: number, prefix = ''): string {
  const S = STICKER_SIZE;
  const steps = [prefix, `fps=${fps}`];
  if (detail < S) {
    const dw = Math.max(2, Math.round(w * detail / S / 2) * 2), dh = Math.max(2, Math.round(h * detail / S / 2) * 2);
    steps.push(`scale=${dw}:${dh}:flags=area`, `scale=${w}:${h}:flags=bicubic`);
  }
  if (fit === 'inteiro') {
    // yuva420p em todos os quadros: as sobras ficam transparentes (e não pretas).
    steps.push('format=rgba', `pad=${S}:${S}:(ow-iw)/2:(oh-ih)/2:color=black@0`, 'format=yuva420p');
  } else steps.push('format=yuv420p');
  return steps.filter(Boolean).join(',');
}

async function encodeWebp(source: string, output: string, filter: string, quality: number, timeoutMs = 120_000): Promise<number> {
  await ffmpeg(['-loglevel', 'error', '-i', source, '-an', '-vf', filter,
    '-c:v', 'libwebp_anim', '-lossless', '0', '-quality', String(quality), '-compression_level', '4',
    '-loop', '0', '-f', 'webp', output], timeoutMs);
  return (await stat(output)).size;
}

/**
 * Extrai o áudio do trecho usado: Ogg/Opus mono 48 kHz (o formato das mensagens de voz, que
 * toca em todos os aparelhos), com um fade curto nas pontas para não estalar quando repete.
 */
async function extractAudio(source: string, start: number, seconds: number, output: string): Promise<{ audio: Buffer; silent: boolean }> {
  const fadeOut = Math.max(0, seconds - 0.12).toFixed(3);
  const { stderr } = await ffmpeg(['-loglevel', 'info', ...seekArgs(start), '-t', seconds.toFixed(3), '-i', source,
    '-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', '48000',
    // aresample ... first_pts=0: o Ogg precisa começar no instante zero. Em vídeos cujo som começa um pouco depois (ou
    // antes) da imagem, o arquivo saía com o início deslocado, e há aparelhos em que o WhatsApp recusa tocar um áudio
    // assim ("Não foi possível reproduzir o som"). O filtro completa o começo com silêncio, sem perder o sincronismo.
    '-af', `aresample=async=1:first_pts=0,afade=t=in:d=0.02,afade=t=out:st=${fadeOut}:d=0.12,volumedetect`,
    '-c:a', 'libopus', '-b:a', '64k', '-application', 'audio', '-map_metadata', '-1', '-f', 'ogg', output], 60_000);
  const audio = await readFile(output);
  if (!audio.length) throw new ConversionError('O áudio saiu vazio.', 'AUDIO');
  if (audio.length > MAX_AUDIO_BYTES) throw new ConversionError('O áudio ficou grande demais.', 'AUDIO');
  const raw = /max_volume:\s*(-?[\d.]+|-inf) dB/.exec(stderr)?.[1];
  const maxVolume = raw === '-inf' ? -Infinity : Number(raw);
  return { audio, silent: raw !== undefined && maxVolume <= SILENCE_DB };
}

/**
 * Áudio que veio pronto de fora (entrada local) → o mesmo Ogg/Opus mono 48 kHz das figurinhas do bot,
 * cortado em MAX_SOUND_SECONDS. Aceita qualquer formato que o FFmpeg leia (ogg, mp3, m4a...).
 */
export async function normalizeStickerAudio(input: Buffer): Promise<{ audio: Buffer; durationMs: number }> {
  return withTempDir(async dir => {
    const source = join(dir, 'entrada'), output = join(dir, 'som.ogg');
    await writeFile(source, input);
    const info = await probe(source);
    if (!info.hasAudio) throw new ConversionError('O arquivo de som não tem áudio.', 'AUDIO');
    const seconds = Math.min(MAX_SOUND_SECONDS, info.durationSec ?? MAX_SOUND_SECONDS);
    const { audio } = await extractAudio(source, 0, seconds, output);
    return { audio, durationMs: Math.round(seconds * 1000) };
  });
}

/**
 * Figurinha PARADA que tem som (alguns sites fazem assim) → animada com a duração do som, porque a figurinha com
 * som do WhatsApp é sempre animada. A imagem não muda: os quadros só alternam a transparência de um canto de 2×2
 * pixels (96% e 100%), senão o codificador junta quadros iguais num só e a figurinha deixa de ser animada.
 * (Mudar a cor não basta: a compressão com perda apaga a diferença; a transparência é guardada sem perda.)
 */
export async function stillToAnimated(webp: Buffer, durationMs: number): Promise<Buffer> {
  const seconds = Math.min(MAX_SOUND_SECONDS, Math.max(1, durationMs / 1000));
  return withTempDir(async dir => {
    const source = join(dir, 'parada.webp'), output = join(dir, 'animada.webp');
    await writeFile(source, webp);
    await ffmpeg(['-loglevel', 'error', '-loop', '1', '-framerate', '2', '-t', seconds.toFixed(2), '-i', source,
      '-vf', `scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease,` +
        `pad=${STICKER_SIZE}:${STICKER_SIZE}:-1:-1:color=0x00000000,format=rgba,` +
        `geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(eq(mod(N,2),1)*lt(X,2)*lt(Y,2),alpha(X,Y)*0.96,alpha(X,Y))'`,
      '-c:v', 'libwebp_anim', '-lossless', '0', '-quality', '80', '-compression_level', '4', '-loop', '0', '-f', 'webp', output], 60_000);
    return readFile(output);
  });
}

/** Foto → figurinha estática (WebP 512×512, até 100 KB). */
export async function createStaticSticker(input: Buffer, fit: FitMode = 'cortar', meta?: StickerMetadata): Promise<StickerResult> {
  checkInput(input);
  return withTempDir(async dir => {
    const source = join(dir, 'entrada'), output = join(dir, 'figurinha.webp');
    await writeFile(source, input);
    const info = await probe(source);
    if (!info.hasVideo) throw new ConversionError('Não encontrei uma imagem nesse arquivo.', 'SEM-IMAGEM');
    checkResolution(info, MAX_IMAGE_PIXELS, 'imagem');
    const S = STICKER_SIZE;
    const filter = fit === 'cortar'
      ? `scale=${S}:${S}:force_original_aspect_ratio=increase:flags=lanczos,crop=${S}:${S},setsar=1`
      : `scale=${S}:${S}:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=${S}:${S}:(ow-iw)/2:(oh-ih)/2:color=black@0,setsar=1`;
    for (const quality of [80, 65, 50, 35, 20]) {
      await ffmpeg(['-loglevel', 'error', '-i', source, '-frames:v', '1', '-vf', filter,
        '-c:v', 'libwebp', '-quality', String(quality), '-compression_level', '6', '-f', 'webp', output], 30_000);
      const sticker = withMetadata(await readFile(output), meta);
      if (sticker.length <= MAX_STATIC_BYTES) {
        inspectWebp(sticker);
        return { sticker, animated: false, durationMs: 0, trimmed: false, hasAudio: false };
      }
    }
    throw new ConversionError('Não consegui deixar a figurinha abaixo de 100 KB.', 'LIMITE-100KB');
  });
}

/**
 * Vídeo/GIF → figurinha animada (WebP 512×512, em loop), opcionalmente com o áudio.
 * Sem som: até 10 s e 500 KB (limites oficiais). Com som: até 30 s e 1 MB (veja MAX_SOUND_SECONDS).
 *
 * Para ser rápido mesmo com vídeos pesados:
 * 1. decodifica o vídeo uma única vez para um intermediário 512 px (e, em paralelo, extrai o áudio);
 * 2. estima o tamanho final de cada degrau de qualidade com amostras curtas, codificadas em paralelo;
 * 3. faz a codificação completa direto no melhor degrau que deve caber (e desce um se não couber).
 */
export async function createAnimatedSticker(input: Buffer, options: StickerOptions = {}): Promise<StickerResult> {
  checkInput(input);
  const fit = options.fit ?? 'cortar';
  const timed = async <T>(step: string, work: () => Promise<T>): Promise<T> => {
    const t = performance.now();
    try { return await work(); } finally { options.onStep?.(step, performance.now() - t); }
  };
  return withTempDir(async dir => {
    const source = join(dir, 'entrada'), base = join(dir, 'base.mkv');
    await writeFile(source, input);
    const info = await timed('analisar', () => probe(source));
    if (!info.hasVideo) throw new ConversionError('Não encontrei vídeo nesse arquivo.', 'SEM-VIDEO');
    checkResolution(info, MAX_VIDEO_PIXELS, 'vídeo');
    const start = Math.max(0, options.startSeconds ?? 0);
    const total = info.durationSec;
    if (total !== undefined && start > 0 && start > total - 0.2)
      throw new ConversionError(`O vídeo tem só ${formatSeconds(total)}. Escolha um início antes disso.`, 'TRECHO');
    // Os limites maiores só valem quando o som vai junto; vídeo sem faixa de áudio sai como figurinha comum.
    const sound = !!options.withAudio && info.hasAudio;
    const limit = (sound ? MAX_SOUND_BYTES : MAX_ANIMATED_BYTES) - METADATA_RESERVE;
    const wanted = Math.min(sound ? MAX_SOUND_SECONDS : MAX_SECONDS, options.maxSeconds ?? DEFAULT_SECONDS);
    const seconds = Math.min(wanted, (total ?? start + wanted) - start);
    if (seconds < 0.2) throw new ConversionError('O trecho é curto demais (mínimo 0,2 s).', 'TRECHO');

    // Áudio em paralelo com todo o trabalho de imagem. Falha no áudio não derruba a figurinha.
    const audioTask = options.withAudio && info.hasAudio
      ? timed('áudio', () => extractAudio(source, start, seconds, join(dir, 'audio.ogg'))).then(
        result => {
          if (!result.silent) options.onAudio?.(result.audio);
          return { ...result, error: undefined };
        },
        (error: Error) => ({ audio: undefined, silent: false, error }))
      : undefined;

    // 1. Intermediário: enquadrado em 512, no máximo 15 quadros/s, só o trecho escolhido.
    const baseFps = Math.min(15, Math.round(info.fps ?? 15)) || 15;
    await timed('decodificar', () => ffmpeg(['-loglevel', 'error', ...seekArgs(start), '-t', seconds.toFixed(3), '-i', source,
      '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', framingFilter(fit, baseFps),
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '10', '-pix_fmt', 'yuv444p', base], 120_000)
      .catch((error: unknown) => {
        throw error instanceof ToolError && !/não foi encontrado/.test(error.message)
          ? new ConversionError('Não consegui ler o vídeo. Ele pode estar corrompido ou num formato não suportado.', 'ARQUIVO-ILEGIVEL') : error;
      }));
    const baseInfo = await probe(base);
    const w = baseInfo.width ?? STICKER_SIZE, h = baseInfo.height ?? STICKER_SIZE;

    // 2. Estimativa: amostra de três janelas curtas (começo, meio, fim), ~1,5 s de vídeo.
    //    Busca binária pelo melhor degrau que deve caber: 2–3 amostras em vez de codificar tudo.
    let first = 0;
    if (seconds > 3) {
      const win = 0.5, mid = seconds / 2 - win / 2, end = seconds - win;
      // Entre aspas simples as vírgulas fazem parte da expressão, não separam filtros.
      const select = `select='between(t,0,${win})+between(t,${mid.toFixed(2)},${(mid + win).toFixed(2)})+between(t,${end.toFixed(2)},${seconds.toFixed(2)})',setpts=N/${baseFps}/TB`;
      const fitsEstimate = async (i: number) => {
        const size = await encodeWebp(base, join(dir, `amostra-${i}.webp`), stepFilter(fit, LADDER[i]!, w, h, select), LADDER[i]![1], 60_000);
        return size * seconds / (3 * win) <= limit * 0.85;
      };
      // Duas rodadas de duas amostras em paralelo (7 degraus):
      //   1ª: degraus 1 e 4. Se o 1 cabe, pronto (vídeos leves param aqui).
      //   2ª: degraus 2 e 3 (se o 4 cabe) ou 5 e 6 (se não); o 7 é o último recurso.
      first = await timed('estimar', async () => {
        const check = (steps: number[]) => Promise.all(steps.map(fitsEstimate));
        const [top, middle] = await check([0, 3]);
        if (top) return 0;
        const [a, b] = await check(middle ? [1, 2] : [4, 5]);
        if (middle) return a ? 1 : b ? 2 : 3;
        return a ? 4 : b ? 5 : 6;
      });
    }

    // 3. Codificação final no degrau escolhido; se a estimativa errou, desce um degrau.
    let sticker: Buffer | undefined;
    for (let i = first; i < LADDER.length && !sticker; i++) {
      const output = join(dir, `final-${i}.webp`), step = LADDER[i]!;
      const size = await timed(`codificar (degrau ${i + 1})`, () => encodeWebp(base, output, stepFilter(fit, step, w, h), step[1]));
      if (size <= limit) sticker = withMetadata(await readFile(output), options.meta);
    }
    if (!sticker) throw sound
      ? new ConversionError('Não consegui deixar a animação abaixo de 1 MB. Tente um trecho mais curto.', 'LIMITE-1MB')
      : new ConversionError('Não consegui deixar a animação abaixo de 500 KB. Tente um trecho mais curto.', 'LIMITE-500KB');

    const webp = inspectWebp(sticker);
    if (!webp.animated || webp.frames < 2) throw new ConversionError('Esse vídeo é curto ou parado demais para virar animação.', 'ANIMACAO');
    if (webp.width !== STICKER_SIZE || webp.height !== STICKER_SIZE) throw new ToolError(`Figurinha saiu com ${webp.width}×${webp.height}.`);

    let audio = await audioTask;
    if (audio?.error) {
      // Segunda tentativa isolada, depois de liberar os processos de vídeo.
      try {
        const recovered = await extractAudio(source, start, seconds, join(dir, 'audio-retry.ogg'));
        audio = { ...recovered, error: undefined };
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw new ConversionError('Falha ao extrair o áudio do trecho após duas tentativas. ' +
          'Nenhuma figurinha foi enviada. Detalhe: ' + detail, 'AUDIO');
      }
    }
    return {
      sticker, animated: true, durationMs: webp.durationMs,
      trimmed: (total ?? 0) > start + seconds + 0.05, hasAudio: info.hasAudio,
      startSeconds: start, clipSeconds: seconds,
      soundOnly: sticker.length > MAX_ANIMATED_BYTES || seconds > MAX_SECONDS + 0.05,
      audio: audio?.audio, audioSilent: audio?.silent, audioError: audio?.error,
    };
  });
}
