"use strict";

const byId = (id) => document.getElementById(id);
const video = byId("video");
const fileInput = byId("file");
const dialog = byId("dialog");
const start = byId("start");
const end = byId("end");
const startRange = byId("start-range");
const endRange = byId("end-range");
const connectionLabels = {
  online: "WhatsApp conectado",
  offline: "Vincular WhatsApp",
  connecting: "Conectando…",
  qr: "Escanear QR",
};
let account = { connection: "offline" };
let clip = null;
let mediaUrl = "";
let uploadVersion = 0;
let activeUpload;
let busy = false;
let playedUntil = 0;
let requestedConnection = false;
let refreshing = false;
let previewFailed = false;

function feedback(message, state = "") {
  const box = byId("feedback");
  box.textContent = message;
  box.dataset.state = state;
  box.hidden = !message;
}

async function api(path, options) {
  const response = await fetch(path, { cache: "no-store", ...options });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || "Falha na comunicação com o estúdio.");
  return body;
}

function post(path, body, type, signal) {
  const headers = { "X-Estalo": "1" };
  if (type) headers["Content-Type"] = type;
  return api(path, { method: "POST", body, headers, signal });
}

function updateControls() {
  byId("trim").disabled = !clip || busy;
  byId("play").disabled = !clip || previewFailed || busy;
  byId("send").disabled = !clip || busy;
  fileInput.disabled = busy;
  byId("framing").disabled = busy;
}

function renderConnection() {
  const state = account.connection;
  byId("connection").textContent = connectionLabels[state] || "Conexão indisponível";
  byId("account").classList.toggle("online", state === "online");
  byId("destination").textContent = account.destination
    ? "Destino · " + account.destination : "Destino privado configurado no computador";
  const qr = byId("qr");
  if (dialog.open && state === "qr" && typeof account.qr === "string" && account.qr.startsWith("data:image/png;base64,")) {
    if (qr.getAttribute("src") !== account.qr) qr.src = account.qr;
    qr.hidden = false;
  } else {
    qr.removeAttribute("src");
    qr.hidden = true;
  }
  const help = {
    online: "Conta vinculada. Feche esta janela para continuar a edição.",
    qr: "No WhatsApp da conta de teste, abra Aparelhos conectados, toque em Conectar aparelho e escaneie este QR.",
    connecting: "Aguarde enquanto o bot conecta ao WhatsApp.",
    offline: "Use o WhatsApp da sua conta de teste para vincular este computador.",
  };
  byId("account-help").textContent = account.detail && (state === "offline" || state === "unknown")
    ? account.detail : help[state] || "Verifique se o servidor local está em execução.";
  byId("connect").hidden = state === "online" || state === "qr" || state === "connecting";
  byId("connect").disabled = requestedConnection;
}

async function refreshAccount() {
  if (refreshing) return;
  refreshing = true;
  try {
    account = await api("/api/status");
  } catch {
    account = { connection: "unknown" };
  } finally {
    refreshing = false;
    renderConnection();
  }
}

function openAccount() {
  byId("account-error").hidden = true;
  dialog.showModal();
  renderConnection();
  refreshAccount();
}
byId("account").addEventListener("click", openAccount);
byId("close").addEventListener("click", () => dialog.close());
dialog.addEventListener("close", renderConnection);
byId("connect").addEventListener("click", async () => {
  requestedConnection = true;
  renderConnection();
  const error = byId("account-error");
  error.hidden = true;
  try {
    await post("/api/connect");
    await refreshAccount();
  } catch (reason) {
    error.textContent = reason.message;
    error.hidden = false;
  } finally {
    requestedConnection = false;
    renderConnection();
  }
});

const seconds = (n) => Number(n.toFixed(3));
function time(n) {
  const tenths = Math.round(Math.max(0, n || 0) * 10);
  return Math.floor(tenths / 600) + ":" + String(Math.floor(tenths / 10) % 60).padStart(2, "0") + "," + tenths % 10;
}
function clock() {
  const current = Math.min(Math.max(video.currentTime - Number(start.value), 0), Number(end.value) - Number(start.value));
  byId("clock").textContent = time(current) + " / " + time(Number(end.value) - Number(start.value));
}
function trimValues(from, to) {
  start.value = startRange.value = seconds(from);
  end.value = endRange.value = seconds(to);
  byId("duration").textContent = "Trecho de " + time(to - from) + " · máximo de 8 s";
  clock();
}
function seek(t) {
  if (video.readyState >= 1) video.currentTime = Math.min(t, video.duration);
}
function setBoundary(which, raw) {
  if (!clip || !Number.isFinite(raw)) return;
  video.pause();
  let from = Number(startRange.value), to = Number(endRange.value);
  const step = 0.2;
  if (which === "start") {
    from = Math.max(0, Math.min(raw, clip.duration - step));
    to = Math.min(clip.duration, Math.max(from + step, Math.min(to, from + 8)));
  } else {
    to = Math.min(clip.duration, Math.max(step, raw));
    from = Math.max(0, Math.min(to - step, Math.max(from, to - 8)));
  }
  trimValues(from, to);
  seek(which === "start" ? from : Math.max(from, to - 0.02));
}
for (const [input, which] of [[start, "start"], [end, "end"], [startRange, "start"], [endRange, "end"]]) {
  input.addEventListener(input.type === "range" ? "input" : "change", () => {
    if (Number.isFinite(input.valueAsNumber)) setBoundary(which, input.valueAsNumber);
    else if (clip) trimValues(Number(startRange.value), Number(endRange.value));
  });
}

async function loadFile(file) {
  if (!file || busy) return;
  const version = ++uploadVersion;
  activeUpload?.abort();
  activeUpload = new AbortController();
  clip = null;
  video.pause();
  video.removeAttribute("src");
  video.load();
  if (mediaUrl) URL.revokeObjectURL(mediaUrl);
  mediaUrl = "";
  video.hidden = true;
  previewFailed = false;
  byId("empty").hidden = false;
  byId("audio-note").hidden = true;
  byId("filename").textContent = file.name;
  trimValues(0, 0);
  updateControls();
  if (!file.size || file.size > 64 * 1024 * 1024 || (!/\.mp4$/i.test(file.name) && file.type !== "video/mp4")) {
    feedback("Escolha um arquivo MP4 de até 64 MB.", "error");
    return;
  }
  mediaUrl = URL.createObjectURL(file);
  video.src = mediaUrl;
  video.hidden = false;
  byId("empty").hidden = true;
  byId("choose-label").textContent = "Trocar MP4";
  feedback("Lendo o MP4…");
  try {
    const result = await post("/api/upload", file, "video/mp4", activeUpload.signal);
    if (version !== uploadVersion) return;
    if (!Number.isFinite(result.duration) || result.duration < 0.2) {
      feedback("O MP4 precisa ter ao menos 0,2 segundo para criar a figurinha.", "error");
      return;
    }
    clip = result;
    for (const input of [start, startRange, end, endRange]) {
      input.max = clip.duration;
      input.step = input.type === "range" ? "0.001" : "any";
    }
    trimValues(0, Math.min(8, clip.duration));
    const note = byId("audio-note");
    note.textContent = "Este MP4 não tem faixa de áudio. A figurinha será enviada sem som.";
    note.hidden = clip.hasAudio;
    feedback(previewFailed ? "O navegador não conseguiu reproduzir este MP4. Use um vídeo H.264 com áudio AAC para ouvir a prévia." : "", previewFailed ? "error" : "");
    updateControls();
  } catch (reason) {
    if (version === uploadVersion) feedback(reason.message, "error");
  }
}
fileInput.addEventListener("change", () => { loadFile(fileInput.files[0]); fileInput.value = ""; });
const stage = byId("stage");
stage.addEventListener("dragover", (e) => { e.preventDefault(); if (!busy) stage.classList.add("drag"); });
stage.addEventListener("dragleave", () => stage.classList.remove("drag"));
stage.addEventListener("drop", (e) => { e.preventDefault(); stage.classList.remove("drag"); loadFile(e.dataTransfer.files[0]); });
for (const radio of document.querySelectorAll("[name=mode]")) {
  radio.addEventListener("change", () => { video.style.objectFit = radio.value; });
}
video.addEventListener("error", () => {
  if (!video.getAttribute("src")) return;
  previewFailed = true;
  updateControls();
  feedback("O navegador não conseguiu reproduzir este MP4. Para ouvir a prévia, use vídeo H.264 com áudio AAC.", "error");
});
function playState(playing) {
  byId("play-icon").textContent = playing ? "Ⅱ" : "▶";
  byId("play-label").textContent = playing ? "Pausar trecho" : "Ouvir trecho";
}
function tick() {
  clock();
  if (video.paused) return;
  if (video.currentTime >= playedUntil) {
    video.pause();
    seek(playedUntil);
  } else requestAnimationFrame(tick);
}
video.addEventListener("pause", () => playState(false));
video.addEventListener("play", () => { playState(true); requestAnimationFrame(tick); });
video.addEventListener("timeupdate", () => {
  if (!video.paused && video.currentTime >= playedUntil) video.pause();
  clock();
});
byId("play").addEventListener("click", async () => {
  if (!video.paused) { video.pause(); return; }
  playedUntil = Number(end.value);
  seek(Number(start.value));
  try { await video.play(); }
  catch { feedback("Falha ao reproduzir o trecho neste navegador.", "error"); }
});

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
byId("send").addEventListener("click", async () => {
  if (!clip || busy) return;
  if (account.connection !== "online") { openAccount(); return; }
  video.pause();
  busy = true;
  updateControls();
  feedback("Convertendo a figurinha…");
  let submitted = false;
  try {
    const mode = document.querySelector("[name=mode]:checked").value;
    const payload = { id: clip.id, start: Number(start.value), end: Number(end.value), mode };
    const { job } = await post("/api/send", JSON.stringify(payload), "application/json");
    submitted = true;
    for (;;) {
      const result = await api("/api/jobs/" + encodeURIComponent(job));
      const labels = { converting: "Convertendo a figurinha…", sending: "Enviando ao WhatsApp…", sent: "Figurinha enviada.", error: "Erro ao enviar a figurinha." };
      feedback(result.message || labels[result.state], result.state);
      if (result.state === "sent" || result.state === "error") break;
      await delay(700);
    }
  } catch (reason) {
    feedback(submitted ? "A consulta do envio falhou. Confira o chat de destino antes de tentar de novo." : reason.message, "error");
  } finally {
    busy = false;
    updateControls();
  }
});
refreshAccount();
setInterval(refreshAccount, 2500);
