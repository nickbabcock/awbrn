/**
 * Web push delivery, encrypted the way the push services require.
 *
 * A push service carries a payload it cannot read, so the message is encrypted
 * to the browser's own key before it is handed over (RFC 8291), and the request
 * is signed so the service knows which application server sent it (RFC 8292).
 * Both are built here on the WebCrypto the workers runtime already has, which
 * is why this file has no dependency to keep current.
 */

/** The keys a browser hands out when a player allows notifications. */
export interface PushSubscription {
  /** Where the push service takes the message. */
  endpoint: string;
  /** The browser's public key, 65 bytes, base64url. */
  p256dh: string;
  /** The shared secret the browser generated, 16 bytes, base64url. */
  auth: string;
}

/** The application server's identity, as the push services check it. */
export interface VapidKeys {
  /** 65 bytes, base64url. The same value the browser subscribes with. */
  publicKey: string;
  /** The private scalar, 32 bytes, base64url. */
  privateKey: string;
  /** Who to contact about this sender: a `mailto:` or `https:` URL. */
  subject: string;
}

export interface VapidEnvironment {
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}

export function readVapidKeys(environment: VapidEnvironment): VapidKeys | null {
  const publicKey = environment.VAPID_PUBLIC_KEY;
  const privateKey = environment.VAPID_PRIVATE_KEY;
  const subject = environment.VAPID_SUBJECT;
  if (!publicKey || !privateKey || !subject) {
    return null;
  }
  return { publicKey, privateKey, subject };
}

/** How long a push service should hold a message for a browser that is away. */
export const DEFAULT_PUSH_TTL_SECONDS = 24 * 60 * 60;

/**
 * How long a signature stays good.
 *
 * The push services refuse anything more than 24 hours out, so this sits well
 * inside that and is still long enough that one signature covers a burst.
 */
const VAPID_EXPIRY_SECONDS = 12 * 60 * 60;

/**
 * The record size written into the header.
 *
 * One record carries the whole payload, so this only has to be larger than the
 * largest message plus its padding and tag, and the push services cap what
 * they accept at 4096 bytes anyway.
 */
const RECORD_SIZE = 4096;

/** How much of a record the delimiter and the tag take, leaving the rest. */
const RECORD_OVERHEAD = 1 + 16;

const P256_PUBLIC_KEY_BYTES = 65;
const AUTH_SECRET_BYTES = 16;
const SALT_BYTES = 16;

/** The salt, the record size, the key length, and the key itself. */
const HEADER_BYTES = SALT_BYTES + 4 + 1 + P256_PUBLIC_KEY_BYTES;

/** The most a message can be and still fit in the one record it travels in. */
export const MAX_PUSH_PLAINTEXT_BYTES = RECORD_SIZE - HEADER_BYTES - RECORD_OVERHEAD;

/**
 * The push services a subscription may name, by exact host or by the domain
 * the service's hosts sit under.
 *
 * A subscription arrives from a page, and its endpoint is a place this site
 * then sends signed requests to on every turn, so an endpoint anywhere else
 * would make the site a way to send requests to whoever a player chose. These
 * are the services the browsers that can subscribe actually use: Firebase for
 * Chrome, Edge on Android, and the other Chromium browsers; Mozilla's autopush
 * for Firefox; Apple's for Safari (Apple says to allow `*.push.apple.com`);
 * and WNS for Edge on Windows.
 */
const PUSH_SERVICE_HOSTS: readonly string[] = ["fcm.googleapis.com"];
const PUSH_SERVICE_DOMAINS: readonly string[] = [
  ".push.services.mozilla.com",
  ".push.apple.com",
  ".notify.windows.com",
];

/**
 * The host an endpoint names, for a log line.
 *
 * Only the host: the rest of an endpoint is the browser's token, which is as
 * good as the subscription itself.
 */
export function endpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return "(not a URL)";
  }
}

/** Whether an endpoint is an `https` URL on one of the push services above. */
export function isPushServiceEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  // A port or credentials in the URL is not something a push service hands
  // out, and either would point the request somewhere the host alone does not.
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") {
    return false;
  }
  const host = url.hostname;
  return (
    PUSH_SERVICE_HOSTS.includes(host) ||
    PUSH_SERVICE_DOMAINS.some((domain) => host.length > domain.length && host.endsWith(domain))
  );
}

/**
 * Whether a subscription's keys are the shapes a browser hands out: an
 * uncompressed P-256 point and a 16-byte secret.
 */
export function hasPushSubscriptionKeys(
  subscription: Pick<PushSubscription, "p256dh" | "auth">,
): boolean {
  try {
    const publicKey = base64UrlDecode(subscription.p256dh);
    const authSecret = base64UrlDecode(subscription.auth);
    return (
      publicKey.length === P256_PUBLIC_KEY_BYTES &&
      publicKey[0] === 0x04 &&
      authSecret.length === AUTH_SECRET_BYTES
    );
  } catch {
    return false;
  }
}

/**
 * A subscription that could never be delivered to, whatever is sent: its keys
 * are not a key a message can be encrypted to.
 *
 * It is told apart from every other failure while a message is built because
 * it is the subscription's fault, and dropping it is the answer, where any
 * other failure here is this site's and must not cost the player a browser.
 */
export class UnusableSubscriptionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UnusableSubscriptionError";
  }
}

export function base64UrlDecode(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, "="));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

/**
 * One block of HKDF, which is all this needs.
 *
 * Every value derived here is 32 bytes or shorter, so the expand step never
 * runs past its first block and the counter is always a single `0x01`.
 */
async function hkdf(
  salt: Uint8Array,
  inputKeyMaterial: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  const extractKey = await crypto.subtle.importKey(
    "raw",
    salt as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const pseudoRandomKey = new Uint8Array(
    await crypto.subtle.sign("HMAC", extractKey, inputKeyMaterial as BufferSource),
  );
  const expandKey = await crypto.subtle.importKey(
    "raw",
    pseudoRandomKey as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const block = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      expandKey,
      concatBytes(info, Uint8Array.of(1)) as BufferSource,
    ),
  );
  return block.slice(0, length);
}

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

/** Split an uncompressed P-256 point into the coordinates a JWK names. */
function pointToJwkCoordinates(publicKey: Uint8Array): { x: string; y: string } {
  if (publicKey.length !== P256_PUBLIC_KEY_BYTES || publicKey[0] !== 0x04) {
    throw new Error("expected an uncompressed P-256 public key of 65 bytes");
  }
  return {
    x: base64UrlEncode(publicKey.slice(1, 33)),
    y: base64UrlEncode(publicKey.slice(33, 65)),
  };
}

/**
 * Encrypt a payload to a browser's subscription keys.
 *
 * The result is a complete `aes128gcm` body: the header carries the salt and
 * the throwaway public key the browser needs to derive the same secret, and
 * the single record that follows carries the message.
 */
export async function encryptPushPayload(
  subscription: Pick<PushSubscription, "p256dh" | "auth">,
  plaintext: Uint8Array,
  options: { salt?: Uint8Array } = {},
): Promise<Uint8Array> {
  // The header counts against the size the push services accept, so it must
  // count against the guard too.
  if (plaintext.length > MAX_PUSH_PLAINTEXT_BYTES) {
    throw new Error("push payload is too large for one record");
  }

  if (!hasPushSubscriptionKeys(subscription)) {
    throw new UnusableSubscriptionError(
      "the subscription's keys are not the shape a browser gives",
    );
  }
  const userAgentPublicKey = base64UrlDecode(subscription.p256dh);
  const authSecret = base64UrlDecode(subscription.auth);
  const salt = options.salt ?? crypto.getRandomValues(new Uint8Array(SALT_BYTES));

  // A key pair for this message alone. The browser needs the public half to
  // reach the same shared secret, so it travels in the header.
  const ephemeral = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const ephemeralPublicKey = new Uint8Array(
    await crypto.subtle.exportKey("raw", ephemeral.publicKey),
  );

  let recipient: CryptoKey;
  try {
    recipient = await crypto.subtle.importKey(
      "raw",
      userAgentPublicKey as BufferSource,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
  } catch (error) {
    // Sixty-five bytes that are not a point on the curve.
    throw new UnusableSubscriptionError("the subscription's key is not a P-256 point", {
      cause: error,
    });
  }
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: recipient }, ephemeral.privateKey, 256),
  );

  // The browser is named in the derivation, so a payload encrypted for one
  // subscription cannot be read by another.
  const keyInfo = concatBytes(
    utf8("WebPush: info"),
    Uint8Array.of(0),
    userAgentPublicKey,
    ephemeralPublicKey,
  );
  const inputKeyMaterial = await hkdf(authSecret, sharedSecret, keyInfo, 32);
  const contentEncryptionKey = await hkdf(
    salt,
    inputKeyMaterial,
    concatBytes(utf8("Content-Encoding: aes128gcm"), Uint8Array.of(0)),
    16,
  );
  const nonce = await hkdf(
    salt,
    inputKeyMaterial,
    concatBytes(utf8("Content-Encoding: nonce"), Uint8Array.of(0)),
    12,
  );

  const aesKey = await crypto.subtle.importKey(
    "raw",
    contentEncryptionKey as BufferSource,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  // `0x02` marks the last record. There is only ever one here.
  const record = concatBytes(plaintext, Uint8Array.of(2));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce as BufferSource, tagLength: 128 },
      aesKey,
      record as BufferSource,
    ),
  );

  const header = new Uint8Array(HEADER_BYTES);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(SALT_BYTES, RECORD_SIZE, false);
  header[SALT_BYTES + 4] = P256_PUBLIC_KEY_BYTES;
  header.set(ephemeralPublicKey, SALT_BYTES + 5);

  return concatBytes(header, ciphertext);
}

/**
 * The `Authorization` header that identifies this sender to a push service.
 *
 * The signature covers the push service's own origin, so a token taken from
 * one request cannot be replayed against a different service.
 */
export async function vapidAuthorization(endpoint: string, keys: VapidKeys): Promise<string> {
  const audience = new URL(endpoint).origin;
  const header = base64UrlEncode(utf8(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = base64UrlEncode(
    utf8(
      JSON.stringify({
        aud: audience,
        exp: Math.floor(Date.now() / 1000) + VAPID_EXPIRY_SECONDS,
        sub: keys.subject,
      }),
    ),
  );
  const signingInput = `${header}.${payload}`;

  const publicKey = base64UrlDecode(keys.publicKey);
  const { x, y } = pointToJwkCoordinates(publicKey);
  const signingKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x, y, d: keys.privateKey, ext: true },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  // WebCrypto signs to the raw `r || s` pair that JWS wants, so there is no
  // DER to unwrap here.
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      signingKey,
      utf8(signingInput) as BufferSource,
    ),
  );

  return `vapid t=${signingInput}.${base64UrlEncode(signature)}, k=${keys.publicKey}`;
}

/** What each key pair checked so far turned out to be, by its public half. */
const checkedVapidKeys = new Map<string, Promise<boolean>>();

/**
 * Whether the configured keys can sign a token that their public half checks.
 *
 * A private key that does not parse, or that is not the partner of the public
 * key the browsers subscribed with, fails every notification for every player
 * alike, so it is found once here and reported once, rather than surfacing as
 * a failure per send. The answer is kept for as long as this isolate lives.
 */
export function checkVapidKeys(keys: VapidKeys): Promise<boolean> {
  const cacheKey = `${keys.publicKey}.${keys.privateKey}`;
  let checked = checkedVapidKeys.get(cacheKey);
  if (checked === undefined) {
    checked = signsWithPublicKey(keys).then((ok) => {
      if (!ok) {
        console.error(
          "VAPID_PRIVATE_KEY does not sign for VAPID_PUBLIC_KEY; turn alerts are not being sent",
        );
      }
      return ok;
    });
    checkedVapidKeys.set(cacheKey, checked);
  }
  return checked;
}

async function signsWithPublicKey(keys: VapidKeys): Promise<boolean> {
  try {
    const header = await vapidAuthorization("https://fcm.googleapis.com", keys);
    const [, signingInput, signature] = /^vapid t=([\w-]+\.[\w-]+)\.([\w-]+),/.exec(header) ?? [];
    if (signingInput === undefined || signature === undefined) {
      return false;
    }
    const publicKey = await crypto.subtle.importKey(
      "raw",
      base64UrlDecode(keys.publicKey) as BufferSource,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      base64UrlDecode(signature) as BufferSource,
      utf8(signingInput) as BufferSource,
    );
  } catch {
    return false;
  }
}

/** What a push service said about a subscription. */
export interface PushDeliveryResult {
  ok: boolean;
  status: number;
  /**
   * True when the push service says this subscription is finished, which is
   * the browser having dropped it. It is removed rather than retried.
   */
  isGone: boolean;
}

/**
 * Hand one encrypted message to a push service.
 *
 * A `404` or `410` is the push service reporting that the browser has thrown
 * the subscription away, which is a normal end for one and is reported apart
 * from the failures that are worth trying again. A subscription this site
 * would no longer accept, on a host that is not a push service or with keys
 * that cannot be encrypted to, is reported the same way without a request
 * being made, which is what clears rows stored before those checks existed.
 *
 * Everything the push service or the subscription can get wrong comes back as
 * a result. A throw is this site's own failure (a message too large, a key it
 * cannot sign with), and the caller must not hold that against the browser.
 */
export async function sendWebPush(
  subscription: PushSubscription,
  payload: unknown,
  keys: VapidKeys,
  options: { ttlSeconds?: number } = {},
): Promise<PushDeliveryResult> {
  if (!isPushServiceEndpoint(subscription.endpoint)) {
    console.warn(
      `Dropping a push subscription on ${endpointHost(subscription.endpoint)}: not a known push service`,
    );
    return { ok: false, status: 0, isGone: true };
  }

  let body: Uint8Array;
  try {
    body = await encryptPushPayload(subscription, utf8(JSON.stringify(payload)));
  } catch (error) {
    if (error instanceof UnusableSubscriptionError) {
      console.warn(
        `Dropping a push subscription on ${endpointHost(subscription.endpoint)}: ${error.message}`,
      );
      return { ok: false, status: 0, isGone: true };
    }
    throw error;
  }
  const authorization = await vapidAuthorization(subscription.endpoint, keys);

  let response: Response;
  try {
    response = await fetch(subscription.endpoint, {
      method: "POST",
      // The endpoint comes from a browser rather than from anywhere trusted, so
      // a redirect is reported rather than followed: where a push service sends
      // this request is not somewhere it gets to choose after the fact.
      redirect: "manual",
      headers: {
        Authorization: authorization,
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String(options.ttlSeconds ?? DEFAULT_PUSH_TTL_SECONDS),
      },
      body: body as BodyInit,
    });
  } catch (error) {
    // The push service could not be reached, which is worth trying again.
    console.warn("Failed to reach a push service:", error);
    return { ok: false, status: 0, isGone: false };
  }

  return {
    ok: response.ok,
    status: response.status,
    isGone: response.status === 404 || response.status === 410,
  };
}
