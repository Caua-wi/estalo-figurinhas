import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { after, before } from 'node:test';
import '../runtime.mjs';

const { ffmpeg, runFull } = await import('../engine/ffmpeg.ts');
const { convert } = await import('../engine/api.ts');
const { inspectWebp } = await import('../engine/webp.ts');
let dir, video, origin, server;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'estalo-teste-'));
  video = join(dir, 'sinal.mp4');
  // Mesmo vídeo, duas assinaturas verificáveis: vermelho/440 Hz e azul/880 Hz.
  await ffmpeg(['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=4',
    '-f', 'lavfi', '-i', "aevalsrc='0.3*sin(2*PI*if(lt(t,2),440,880)*t)':s=48000:d=4",
    '-vf', "drawbox=x=120:y=50:w=80:h=80:c=red:t=fill:enable='lt(t,2)',drawbox=x=120:y=50:w=80:h=80:c=blue:t=fill:enable='gte(t,2)'",
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', video]);
});

after(async () => {
  if (server && server.exitCode === null && server.signalCode === null) {
    const stopped = once(server, 'exit');
    server.kill();
    await stopped;
  }
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

async function startServer() {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  origin = 'http://127.0.0.1:' + port;
  server = spawn(process.execPath, ['--import', 'tsx', 'server.mjs'], {
    cwd: new URL('../', import.meta.url), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), ESTALO_DATA_DIR: join(dir, 'dados'), ESTALO_TEST: '1', DESTINO: 'self' },
  });
  let log = '';
  server.stdout.on('data', chunk => { log += chunk; });
  server.stderr.on('data', chunk => { log += chunk; });
  for (let i = 0; i < 120 && server.exitCode === null; i++) {
    try {
      const response = await fetch(origin + '/api/status');
      if (response.ok) return;
    } catch { /* O servidor ainda está iniciando. */ }
    await delay(150);
  }
  throw new Error('Falha ao iniciar o editor de teste. ' + log);
}

function post(path, type, body, extraHeaders = {}) {
  return fetch(origin + path, { method: 'POST', body, headers: {
    'Content-Type': type, Origin: origin, 'X-Estalo': '1', ...extraHeaders,
  } });
}

test('upload real de MP4 e recusa de arquivo, origem e corte inválidos', async () => {
  await startServer();
  const mp4 = await readFile(video);
  const response = await post('/api/upload', 'video/mp4', mp4);
  const uploaded = await response.json();
  assert.ok(response.ok, JSON.stringify(uploaded));
  assert.equal(uploaded.hasAudio, true);
  assert.ok(uploaded.id);
  assert.ok(Math.abs(uploaded.duration - 4) < 0.15);
  for (const res of [
    await post('/api/upload', 'video/mp4', Buffer.from('Arquivo inválido')),
    await post('/api/upload', 'video/mp4', mp4, { Origin: 'https://outro.exemplo' }),
    await post('/api/send', 'application/json', JSON.stringify({ id: uploaded.id, start: 3, end: 2, mode: 'cover' })),
  ]) {
    assert.ok(res.status >= 400 && res.status < 500, String(res.status));
    assert.equal(typeof (await res.json()).error, 'string');
  }
});

// O primeiro quadro ANMF contém blocos de uma imagem WebP simples. Lê-lo assim
// permite conferir o recorte até nas versões do FFmpeg sem leitor de WebP animado.
function firstFrame(data) {
  for (let chunk = 12; chunk + 8 <= data.length;) {
    const size = data.readUInt32LE(chunk + 4);
    const body = chunk + 8;
    if (data.toString('ascii', chunk, chunk + 4) === 'ANMF') {
      return {
        width: data.readUIntLE(body + 6, 3) + 1, height: data.readUIntLE(body + 9, 3) + 1,
        chunks: data.subarray(body + 16, body + size),
      };
    }
    chunk = body + size + size % 2;
  }
  throw new Error('WebP sem quadro animado');
}

for (const mode of ['contain', 'cover']) {
  test('corte de 2,25 a 3,50 s com áudio original e enquadramento ' + mode, async () => {
    const result = await convert(video, 2.25, 3.5, mode);
    const info = inspectWebp(result.sticker);
    assert.deepEqual([info.width, info.height], [512, 512]);
    assert.ok(info.animated && info.frames > 1);
    assert.ok(Math.abs(info.durationMs - 1250) < 150, String(info.durationMs));
    const frame = firstFrame(result.sticker);
    assert.equal(frame.width, 512);
    if (mode === 'contain') {
      assert.ok(frame.height < 512 || frame.chunks.includes(Buffer.from('ALPH')));
    } else {
      assert.equal(frame.height, 512);
      assert.ok(!frame.chunks.includes(Buffer.from('ALPH')));
      const header = Buffer.from('RIFF    WEBP');
      header.writeUInt32LE(frame.chunks.length + 4, 4);
      const still = join(dir, 'frame.webp'), pixel = join(dir, 'pixel.raw');
      await writeFile(still, Buffer.concat([header, frame.chunks]));
      await ffmpeg(['-v', 'error', '-i', still, '-vf', 'crop=16:16,scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', pixel]);
      const [red, , blue] = await readFile(pixel);
      assert.ok(blue > 180 && red < 60, 'O centro do quadro selecionado deve estar azul.');
    }
    assert.ok(result.audio);
    assert.equal(result.audioSilent, false);
    const ogg = join(dir, mode + '.ogg'), raw = join(dir, mode + '.pcm');
    await writeFile(ogg, result.audio);
    const { stdout } = await runFull(process.env.FFPROBE_PATH, ['-v', 'error', '-show_entries',
      'format=duration:stream=codec_name,channels', '-of', 'json', ogg]);
    const probe = JSON.parse(stdout);
    assert.equal(probe.streams[0].codec_name, 'opus');
    assert.equal(probe.streams[0].channels, 1);
    assert.ok(Math.abs(Number(probe.format.duration) - 1.25) < 0.15);
    await ffmpeg(['-v', 'error', '-i', ogg, '-ss', '0.1', '-t', '1', '-ac', '1', '-ar', '16000', '-f', 's16le', raw]);
    const pcm = await readFile(raw);
    let rises = 0;
    for (let i = 2; i < pcm.length; i += 2) {
      if (pcm.readInt16LE(i - 2) <= 0 && pcm.readInt16LE(i) > 0) rises++;
    }
    assert.ok(Math.abs(rises - 880) < 10, 'Frequência medida no trecho: ' + rises + ' Hz');
  });
}

test('distingue vídeo sem faixa de áudio e faixa em silêncio', async () => {
  const mute = join(dir, 'sem-faixa.mp4'), silent = join(dir, 'silencioso.mp4');
  await ffmpeg(['-v', 'error', '-i', video, '-c:v', 'copy', '-an', mute]);
  await ffmpeg(['-v', 'error', '-i', video, '-c:v', 'copy', '-af', 'volume=0', '-c:a', 'aac', silent]);
  const without = await convert(mute, 0.5, 1.5, 'cover');
  const silence = await convert(silent, 0.5, 1.5, 'cover');
  assert.equal(without.hasAudio, false);
  assert.ok(!without.audio);
  assert.equal(silence.audioSilent, true);
});
