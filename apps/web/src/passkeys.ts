import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import type { PublicKeyCredentialRequestOptionsJSON, PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
import type { Client } from './client';
import type { StoredAuth } from './store';
import { browserProofKey } from './hubAuth';

export const canUsePasskeys = () => location.protocol === 'https:' && !!window.PublicKeyCredential;

export async function savePasskey(client: Client) {
  const optionsJSON = await client.passkey<PublicKeyCredentialCreationOptionsJSON>('register');
  const response = await startRegistration({ optionsJSON }).catch(() => {
    throw new Error('Helm did not save a passkey. Try again with your screen lock on.');
  });
  await client.passkey('save', { challenge: optionsJSON.challenge, response });
}

async function post<T>(action: string, body: object): Promise<T> {
  const res = await fetch('/api/passkey/' + action, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error('Helm could not verify your passkey. Try again or use a pairing link.');
  return res.json();
}

export async function signInWithPasskey(): Promise<StoredAuth> {
  const optionsJSON = await post<PublicKeyCredentialRequestOptionsJSON>('login', { proofKey: await browserProofKey() });
  const response = await startAuthentication({ optionsJSON }).catch(() => {
    throw new Error('No passkey selected. Try again or use a pairing link.');
  });
  const auth = await post<StoredAuth>('verify', { challenge: optionsJSON.challenge, response });
  return { ...auth, endpoints: [...new Set([location.origin, ...auth.endpoints])] };
}
