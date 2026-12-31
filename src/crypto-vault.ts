import type { Env } from './types';

// Pure WebCrypto AES-256-GCM secret vault. Works identically in Cloudflare Workers
// and Node.js 24+ with zero external dependencies or extra mandatory bindings.
// Supports independent LINGQUN_MASTER_KEY decoupling from SETUP_SECRET and
// zero-downtime key rotation via LINGQUN_PREVIOUS_MASTER_KEY fallback decryption.
const PREFIX = 'v1:';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function primaryMaterial(env: Env): string {
  const material = (env.LINGQUN_MASTER_KEY || env.AGENTPEERCHAT_MASTER_KEY || env.SETUP_SECRET || '').trim();
  if (material.length < 16) throw new Error('Master key or SETUP_SECRET is required for secret encryption.');
  return material;
}

function candidateMaterials(env: Env): string[] {
  const raw = [
    env.LINGQUN_MASTER_KEY,
    env.AGENTPEERCHAT_MASTER_KEY,
    env.LINGQUN_PREVIOUS_MASTER_KEY,
    env.SETUP_SECRET
  ];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    const trimmed = (item || '').trim();
    if (trimmed.length >= 16 && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  if (!result.length) throw new Error('Master key or SETUP_SECRET is required for secret encryption.');
  return result;
}

async function deriveKeyFromMaterial(material: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode('agentpeerchat-vault-v1:' + material));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export function hasIndependentMasterKey(env: Env): boolean {
  const independent = (env.LINGQUN_MASTER_KEY || env.AGENTPEERCHAT_MASTER_KEY || '').trim();
  return independent.length >= 16 && independent !== (env.SETUP_SECRET || '').trim();
}

export async function encryptSecret(env: Env, plaintext: string): Promise<string> {
  const key = await deriveKeyFromMaterial(primaryMaterial(env));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(plaintext)));
  return `${PREFIX}${toBase64(iv)}:${toBase64(encrypted)}`;
}

export async function decryptSecret(env: Env, ciphertext: string | null | undefined): Promise<string | null> {
  if (!ciphertext) return null;
  if (!ciphertext.startsWith(PREFIX)) return null;
  const parts = ciphertext.slice(PREFIX.length).split(':');
  if (parts.length !== 2) return null;
  const iv = fromBase64(parts[0]);
  const data = fromBase64(parts[1]);
  let lastError: unknown = null;
  for (const material of candidateMaterials(env)) {
    try {
      const key = await deriveKeyFromMaterial(material);
      const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
      return decoder.decode(decrypted);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error
    ? new Error('已加密的模型 API Key 解密失败：若刚轮换过 SETUP_SECRET，请将旧值临时填入 LINGQUN_PREVIOUS_MASTER_KEY 并执行密钥重加密，或重新粘贴 API Key。')
    : new Error('Secret decryption failed.');
}
