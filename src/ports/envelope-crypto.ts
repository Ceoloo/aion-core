/**
 * Envelope crypto ports (AIO-169). Core holds no keys and picks no algorithm:
 * a KMS or key service implements these outside the repository.
 */
export interface EnvelopeSigner {
  /** The key this signer currently uses; recorded in the envelope. */
  readonly keyId: string;
  /** Returns the signature as base64url without padding. */
  sign(message: Uint8Array): Promise<string>;
}

export interface EnvelopeVerifier {
  /** Public facts about a key ({@link EnvelopeKeyRecord}); null when unknown. */
  lookupKey(key: { keyId: string }): Promise<unknown>;
  /**
   * Must use the algorithm fixed for this key and resolve to literal `true`
   * only for a valid signature. Anything else is refused.
   */
  verify(input: {
    keyId: string;
    message: Uint8Array;
    signature: string;
  }): Promise<boolean>;
}

/** Remembers used nonces. */
export interface EnvelopeNonceStore {
  /**
   * Atomically claim a nonce, unique per tenant and audience. Resolves to
   * `true` for the first claim only. Must be durable and shared by every
   * instance of the audience, and keep the claim at least until `expiresAt`.
   */
  claim(input: {
    tenantId: string;
    audience: string;
    nonce: string;
    expiresAt: string;
  }): Promise<boolean>;
}
