// The deployer binds a public verification key from outside the checkout.
// A caller cannot select a policy, upload a key or set a trusted flag.
import { ed25519 } from '@noble/curves/ed25519.js';
import deployment from './review-key.json' with { type: 'json' };
import { canonicalJson, type JsonValue } from '../canonical-json.js';
import type { HubCommandV1 } from '../contracts.js';

function bytes(hex: string) {
  if (!/^(?:[a-f0-9]{2})+$/.test(hex)) throw new Error('Invalid encoding');
  return Uint8Array.from(hex.match(/../g)!, pair => parseInt(pair, 16));
}

export async function verifyCompletion(command: HubCommandV1): Promise<boolean | string> {
  if (command.operation !== 'update_problem' && command.operation !== 'acknowledge_impact') return false;
  const { completion, ...update } = command.payload;
  if (!completion || typeof completion !== 'object' || Array.isArray(completion)) return false;
  const { signed, signature } = completion;
  if (typeof signed !== 'string' || typeof signature !== 'string' || signature.length !== 128 || signed.length > 131072) return false;
  try {
    // The cell runtime supports digest but cannot import the host SPKI.
    // Accept only the canonical DER header for an Ed25519 public key.
    const principals = [deployment.verifierUid, deployment.clientUid, deployment.guestUid];
    if (deployment.version !== 'uc.verifier/4' || typeof deployment.managed !== 'boolean' ||
        deployment.signerUid !== deployment.clientUid ||
        deployment.signerUid === deployment.verifierUid || deployment.profile !== 'review' || new Set(principals).size !== 3 ||
        !principals.every(id => Number.isSafeInteger(id) && id > 0)) return 'independent verifier required';
    const key = /^302a300506032b6570032100([a-f0-9]{64})$/.exec(deployment.publicKey)?.[1];
    if (!key) return 'missing deployment key';
    if (!ed25519.verify(bytes(signature), new TextEncoder().encode(signed), bytes(key), { zip215: false })) {
      return 'invalid signature';
    }
    const claim = JSON.parse(signed);
    if (canonicalJson(claim.update as JsonValue) !== canonicalJson(update as JsonValue)) return 'update differs';
    if (!Number.isSafeInteger(claim.reviewedAt) || !Number.isSafeInteger(claim.expires) ||
        claim.reviewedAt > Date.now() || Date.now() >= claim.expires ||
        claim.expires - claim.reviewedAt > 60_000) return 'review outside validity window';
    if (claim.workspaceId !== command.workspaceId || claim.agentId !== command.actor.agentId ||
        !claim.teamRunId || claim.teamRunId !== command.context.teamRunId) return 'review identity mismatch';
    if (command.operation === 'acknowledge_impact') {
      const action = (claim.version === 'uc.operator-clearance/2' && update.disposition === 'cleared' &&
        typeof update.respondedAt === 'string') ||
        (claim.version === 'uc.operator-withdrawal/1' && update.disposition === 'withdrawn' &&
          typeof update.detectedAt === 'string' && update.respondedAt === undefined);
      return action && claim.commandId === command.commandId && typeof update.note === 'string' && !!update.note.trim();
    }
    const output = claim.update?.output;
    if (!output) return 'missing reviewed output';
    if (deployment.managed ? !claim.supervisor || !output.worker || !output.pin || output.kind !== undefined
      : claim.supervisor || !['commit', 'report'].includes(output.kind)) return 'wrong deployment mode';
    return claim.version === 'uc.review/2' && claim.verifierUid === deployment.verifierUid &&
      claim.signerUid === deployment.signerUid &&
      claim.reviewId === output.reviewId && typeof claim.reviewId === 'string' && !!claim.reviewId &&
      Array.isArray(claim.providers) && claim.providers.includes(claim.reviewer) &&
      (claim.familyPinned === true || (claim.providers.includes('claude') && claim.providers.includes('codex'))) &&
      claim.approved === true && claim.directUse === true &&
      ((claim.implementer === 'claude' && claim.reviewer === 'codex') ||
       (claim.implementer === 'codex' && claim.reviewer === 'claude')) &&
      /^[a-f0-9]{64}$/.test(claim.reviewDigest) && /^[a-f0-9]{64}$/.test(claim.evidenceDigest) &&
      /^[a-f0-9]{40}$/.test(output.revision) && /^[a-f0-9]{40}$/.test(output.tree) &&
      typeof output.attempt === 'string' && !!output.attempt || 'review identity or evidence mismatch';
  } catch {
    return 'invalid envelope or unsupported deployment key';
  }
}
