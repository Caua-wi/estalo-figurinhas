/**
 * Versão do WhatsApp Web que o bot informa ao conectar.
 *
 * O WhatsApp recusa versões velhas com o erro 405 ("cliente velho demais"). A versão que vem dentro do Baileys
 * envelhece entre um lançamento e outro, então o bot pergunta a atual ao próprio WhatsApp (web.whatsapp.com) ao
 * conectar. Se não conseguir perguntar, usa a mais nova que conhece: a reserva abaixo ou a do Baileys.
 */
import { DEFAULT_CONNECTION_CONFIG, fetchLatestWaWebVersion, type WAVersion } from '@whiskeysockets/baileys';

/** Versão conhecida mais recente, para quando não der para perguntar ao WhatsApp. Atualize a cada lançamento. */
export const FALLBACK_WA_VERSION: WAVersion = [2, 3000, 1057002372];
/** Quanto tempo a versão perguntada vale antes de perguntar de novo (numa reconexão). */
const CACHE_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;

export type VersionResult = { version: WAVersion; fromWhatsApp: boolean };
type Fetcher = (options: RequestInit) => Promise<{ version: WAVersion; isLatest: boolean; error?: unknown }>;

function isValid(version: unknown): version is WAVersion {
  return Array.isArray(version) && version.length === 3 && version.every(n => Number.isInteger(n) && n >= 0) && version[2] > 0;
}

/** A mais nova de várias versões (compara número por número). */
export function newestVersion(...versions: WAVersion[]): WAVersion {
  return versions.filter(isValid).reduce((best, v) => {
    for (let i = 0; i < 3; i++) if (v[i] !== best[i]) return v[i]! > best[i]! ? v : best;
    return best;
  });
}

let cached: { result: VersionResult; at: number } | undefined;

/** Esquece a versão guardada (depois de um 405, para perguntar de novo). */
export function forgetWhatsAppVersion(): void { cached = undefined; }

/**
 * Versão a usar ao conectar. Nunca falha: sem internet ou com o site mudado, devolve a reserva.
 * `fetcher` e `builtIn` existem para os testes.
 */
export async function whatsAppVersion(
  fetcher: Fetcher = fetchLatestWaWebVersion, builtIn: WAVersion = DEFAULT_CONNECTION_CONFIG.version,
): Promise<VersionResult> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.result;
  const known = newestVersion(FALLBACK_WA_VERSION, builtIn);
  let result: VersionResult = { version: known, fromWhatsApp: false };
  try {
    const answer = await fetcher({ signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!answer.error && answer.isLatest && isValid(answer.version))
      result = { version: newestVersion(answer.version, known), fromWhatsApp: true };
  } catch { /* sem resposta: fica a reserva */ }
  if (result.fromWhatsApp) cached = { result, at: Date.now() };
  return result;
}
