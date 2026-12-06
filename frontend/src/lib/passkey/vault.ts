/**
 * Passkey vault for the CredETH treasury owner. The owner's secp256k1 key is generated in the browser, encrypted,
 * and stored in IndexedDB; a passkey (Face ID, fingerprint, device PIN) unlocks it for five minutes at a time.
 *
 * - With the WebAuthn `prf` extension the AES-GCM key is derived (HKDF-SHA-256) from the passkey's PRF output, so the
 *   key can only be decrypted by that passkey on this device.
 * - Without PRF the AES key is random and kept in `sessionStorage`, still gated by a passkey assertion: the vault then
 *   lasts for this browser session only (the page says so).
 *
 * The decrypted key lives only in memory. Every storage call is wrapped: a private window or a blocked store surfaces
 * as a readable error, never a crash.
 */
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { Address, Hex } from "viem";

export const UNLOCK_MS = 5 * 60 * 1000;
export const RP_NAME = "CredETH";
const HKDF_INFO = "cash2eth-vault-v1";
/** Fixed PRF input: the same passkey always yields the same secret for it. */
export const PRF_SALT = new TextEncoder().encode("cash2eth-vault-prf-salt-v1");

export type VaultMode = "prf" | "session";

export type VaultRecord = {
  credentialId: string; // base64url
  ciphertext: string; // base64
  iv: string; // base64
  address: Address;
  mode: VaultMode;
  createdAt: number;
};

export interface VaultStorage {
  get(): Promise<VaultRecord | undefined>;
  put(record: VaultRecord): Promise<void>;
  clear(): Promise<void>;
}

export interface SessionKeyStore {
  get(): string | null;
  set(value: string): void;
  clear(): void;
}

export class VaultError extends Error {}

// ---- encoding -----------------------------------------------------------------------------------------------------

function bytes(input: ArrayBuffer | ArrayBufferView): Uint8Array<ArrayBuffer> {
  // ArrayBuffer.isView, not instanceof: buffers from WebCrypto may come from another realm.
  const view = ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
  const copy = new Uint8Array(new ArrayBuffer(view.byteLength));
  copy.set(view);
  return copy;
}

export function toBase64(data: ArrayBuffer | ArrayBufferView): string {
  let s = "";
  for (const b of bytes(data)) s += String.fromCharCode(b);
  return btoa(s);
}

export function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const s = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(s.length));
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export const toBase64Url = (data: ArrayBuffer | ArrayBufferView) => toBase64(data).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const fromBase64Url = (s: string) => fromBase64(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));

// ---- crypto -------------------------------------------------------------------------------------------------------

const subtle = () => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new VaultError("this browser has no Web Crypto (use https or localhost)");
  return s;
};

/** AES-GCM key from a PRF output (HKDF-SHA-256, salt = PRF_SALT, info = cash2eth-vault-v1). */
export async function aesKeyFromPrf(prfOutput: ArrayBuffer | ArrayBufferView): Promise<CryptoKey> {
  const ikm = await subtle().importKey("raw", bytes(prfOutput), "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: bytes(PRF_SALT), info: new TextEncoder().encode(HKDF_INFO) },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function aesKeyFromRaw(raw: ArrayBuffer | ArrayBufferView): Promise<CryptoKey> {
  return subtle().importKey("raw", bytes(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptPrivateKey(key: CryptoKey, privateKey: Hex): Promise<{ ciphertext: string; iv: string }> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const ct = await subtle().encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(privateKey));
  return { ciphertext: toBase64(ct), iv: toBase64(iv) };
}

export async function decryptPrivateKey(key: CryptoKey, ciphertext: string, iv: string): Promise<Hex> {
  let plain: ArrayBuffer;
  try {
    plain = await subtle().decrypt({ name: "AES-GCM", iv: fromBase64(iv) }, key, fromBase64(ciphertext));
  } catch {
    throw new VaultError("this passkey cannot open the vault");
  }
  const hex = new TextDecoder().decode(plain);
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new VaultError("the vault holds no valid key");
  return hex as Hex;
}

// ---- storage ------------------------------------------------------------------------------------------------------

const DB = "cash2eth-vault";
const STORE = "vault";
const KEY = "owner";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
  });
}

async function idb<T>(mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const req = op(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result as T);
      req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
    });
  } finally {
    db.close();
  }
}

export const indexedDbStorage: VaultStorage = {
  get: () => idb<VaultRecord | undefined>("readonly", (s) => s.get(KEY)),
  put: async (record) => {
    await idb("readwrite", (s) => s.put(record, KEY));
  },
  clear: async () => {
    await idb("readwrite", (s) => s.delete(KEY));
  },
};

const SESSION_KEY = "cash2eth-vault-session-key";
export const sessionKeyStore: SessionKeyStore = {
  get: () => sessionStorage.getItem(SESSION_KEY),
  set: (v) => sessionStorage.setItem(SESSION_KEY, v),
  clear: () => sessionStorage.removeItem(SESSION_KEY),
};

async function guarded<T>(what: string, fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof VaultError) throw error;
    throw new VaultError(`${what} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ---- WebAuthn -----------------------------------------------------------------------------------------------------

type PrfResults = { enabled?: boolean; results?: { first?: ArrayBuffer | ArrayBufferView } };

export type VaultDeps = {
  credentials: Pick<CredentialsContainer, "create" | "get">;
  storage: VaultStorage;
  session: SessionKeyStore;
  rpId?: string;
  now?: () => number;
};

const browserDeps = (): VaultDeps => ({ credentials: navigator.credentials, storage: indexedDbStorage, session: sessionKeyStore });

const random = (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(new ArrayBuffer(n)));

function prfOf(cred: Credential | null): PrfResults | undefined {
  const pk = cred as PublicKeyCredential | null;
  return (pk?.getClientExtensionResults?.() as { prf?: PrfResults } | undefined)?.prf;
}

async function assertion(d: VaultDeps, credentialId: string, withPrf: boolean): Promise<PrfResults | undefined> {
  const cred = await guarded("passkey", () =>
    d.credentials.get({
      publicKey: {
        challenge: random(32),
        ...(d.rpId ? { rpId: d.rpId } : {}),
        allowCredentials: [{ type: "public-key", id: fromBase64Url(credentialId) }],
        userVerification: "required",
        timeout: 60_000,
        ...(withPrf ? { extensions: { prf: { eval: { first: bytes(PRF_SALT) } } } as AuthenticationExtensionsClientInputs } : {}),
      },
    }),
  );
  if (!cred) throw new VaultError("the passkey prompt was dismissed");
  return prfOf(cred);
}

// ---- vault --------------------------------------------------------------------------------------------------------

let unlocked: { account: PrivateKeyAccount; until: number } | undefined;

export function lock(): void {
  unlocked = undefined;
}

export type VaultInfo = { exists: false } | { exists: true; address: Address; mode: VaultMode };

export async function vaultInfo(d: VaultDeps = browserDeps()): Promise<VaultInfo> {
  const r = await guarded("reading the vault", () => d.storage.get());
  return r ? { exists: true, address: r.address, mode: r.mode } : { exists: false };
}

/**
 * Creates the passkey and the owner key. Refuses if a vault already exists (one owner per device).
 *
 * `privateKey` adopts an existing owner key instead of generating one: the treasury is minted and configured by the
 * owner EOA from the CLI (`TREASURY_OWNER_KEY`), so the owner pastes that key here once and then deletes it from `.env`.
 */
export async function createVault(d: VaultDeps = browserDeps(), opts: { privateKey?: Hex } = {}): Promise<{ address: Address; mode: VaultMode }> {
  if (opts.privateKey !== undefined) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(opts.privateKey)) throw new VaultError("the owner key must be a 0x-prefixed 32-byte hex private key");
    await guarded("reading the owner key", () => privateKeyToAccount(opts.privateKey!));
  }
  if (await guarded("reading the vault", () => d.storage.get())) throw new VaultError("a vault already exists on this device");
  const cred = await guarded("creating the passkey", () =>
    d.credentials.create({
      publicKey: {
        challenge: random(32),
        rp: { name: RP_NAME, ...(d.rpId ? { id: d.rpId } : {}) },
        user: { id: random(16), name: "CredETH treasury owner", displayName: "CredETH treasury owner" },
        pubKeyCredParams: [
          { type: "public-key", alg: -7 },
          { type: "public-key", alg: -257 },
        ],
        authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "preferred", userVerification: "required" },
        timeout: 60_000,
        extensions: { prf: { eval: { first: bytes(PRF_SALT) } } } as AuthenticationExtensionsClientInputs,
      },
    }),
  );
  if (!cred) throw new VaultError("the passkey prompt was dismissed");
  const credentialId = toBase64Url((cred as PublicKeyCredential).rawId);
  const created = prfOf(cred);

  const privateKey = opts.privateKey ?? generatePrivateKey();
  const address = privateKeyToAccount(privateKey).address;
  let mode: VaultMode;
  let key: CryptoKey;
  if (created?.enabled === true) {
    // Some authenticators return the PRF output at creation; the rest need one assertion.
    const first = created.results?.first ?? (await assertion(d, credentialId, true))?.results?.first;
    if (!first) throw new VaultError("the passkey reported PRF support but returned no PRF output");
    key = await aesKeyFromPrf(first);
    mode = "prf";
  } else {
    const raw = random(32);
    key = await aesKeyFromRaw(raw);
    await guarded("saving the session key", () => d.session.set(toBase64(raw)));
    mode = "session";
  }
  const { ciphertext, iv } = await encryptPrivateKey(key, privateKey);
  await guarded("saving the vault", () => d.storage.put({ credentialId, ciphertext, iv, address, mode, createdAt: (d.now ?? Date.now)() }));
  return { address, mode };
}

/** Passkey prompt, then the owner account (kept in memory for five minutes). */
export async function unlock(d: VaultDeps = browserDeps()): Promise<PrivateKeyAccount> {
  const now = (d.now ?? Date.now)();
  if (unlocked && unlocked.until > now) return unlocked.account;
  const r = await guarded("reading the vault", () => d.storage.get());
  if (!r) throw new VaultError("no vault on this device: create one first");
  let key: CryptoKey;
  if (r.mode === "prf") {
    const first = (await assertion(d, r.credentialId, true))?.results?.first;
    if (!first) throw new VaultError("the passkey returned no PRF output");
    key = await aesKeyFromPrf(first);
  } else {
    await assertion(d, r.credentialId, false);
    const raw = await guarded("reading the session key", () => d.session.get());
    if (!raw) throw new VaultError("this vault was session-only and the browser session ended: create a new vault");
    key = await aesKeyFromRaw(fromBase64(raw));
  }
  const account = privateKeyToAccount(await decryptPrivateKey(key, r.ciphertext, r.iv));
  if (account.address !== r.address) throw new VaultError("the decrypted key does not match the vault address");
  unlocked = { account, until: now + UNLOCK_MS };
  return account;
}
