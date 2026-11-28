import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto';
import type { SignatureEnvelope, TrustedKey } from './artifact-format';

export class SignatureError extends Error {
  override readonly name = 'SignatureError';
}

export interface SigningKey {
  readonly keyId: string;
  sign(payload: Uint8Array): SignatureEnvelope;
}

export function keyIdOf(publicKeyDer: Uint8Array): string {
  return createHash('sha256').update(publicKeyDer).digest('hex').slice(0, 16);
}

export function signingKeyFromPem(privateKeyPem: string): SigningKey {
  const privateKey = createPrivateKey(privateKeyPem);
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new SignatureError('the signing key is not an Ed25519 key');
  }
  const publicKeyDer = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const keyId = keyIdOf(publicKeyDer);
  return {
    keyId,
    sign(payload) {
      const signature = sign(null, payload, privateKey).toString('base64');
      return { algorithm: 'ed25519', keyId, signature };
    },
  };
}

export function trustedKeyFromPem(privateKeyPem: string): TrustedKey {
  const publicKeyDer = createPublicKey(createPrivateKey(privateKeyPem)).export({
    type: 'spki',
    format: 'der',
  });
  return { keyId: keyIdOf(publicKeyDer), publicKey: publicKeyDer.toString('base64') };
}

export function generateSigningKeyPem(): string {
  const { privateKey } = generateKeyPairSync('ed25519');
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

export function verifySignature(
  payload: Uint8Array,
  envelope: SignatureEnvelope,
  trustedKeys: readonly TrustedKey[],
): void {
  const trusted = trustedKeys.find((key) => key.keyId === envelope.keyId);
  if (!trusted) throw new SignatureError(`signed by an untrusted key (${envelope.keyId})`);
  const publicKey = createPublicKey({
    key: Buffer.from(trusted.publicKey, 'base64'),
    format: 'der',
    type: 'spki',
  });
  if (keyIdOf(publicKey.export({ type: 'spki', format: 'der' })) !== trusted.keyId) {
    throw new SignatureError(`trusted key ${trusted.keyId} does not match its id`);
  }
  const isValid = verify(null, payload, publicKey, Buffer.from(envelope.signature, 'base64'));
  if (!isValid) throw new SignatureError(`invalid signature from key ${envelope.keyId}`);
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
