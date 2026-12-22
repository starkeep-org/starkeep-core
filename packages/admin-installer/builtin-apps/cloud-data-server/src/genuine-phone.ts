/**
 * The proof of genuine hardware: what a chain must show, beyond the checks
 * that every phone key passes, before the cloud believes that a real phone's
 * secure hardware made the key.
 *
 * `mobile-attestation.ts` checks every chain the same way: the signatures,
 * the dates, the revocation list, the challenge, the key's origin, algorithm
 * and purpose, the curve, and the one attested app. A {@link PhoneProof}
 * decides the rest: which last certificate it vouches for, which list of the
 * key description it takes the key's properties from, and which security
 * levels, boot states and bootloader states it accepts.
 *
 * The cloud's own build trusts one proof, this module's {@link genuinePhone},
 * through the list in `phone-proofs.ts`. Nothing in the cloud's code adds
 * another proof: no setting, no parameter and no function.
 */
import { X509Certificate, type KeyObject } from "node:crypto";
import {
  SecurityLevel,
  VerifiedBootState,
  type NonStandardAuthorizationList,
  type NonStandardKeyDescription,
} from "@peculiar/asn1-android";

export { SecurityLevel, VerifiedBootState };
export type { NonStandardAuthorizationList, NonStandardKeyDescription };

/** One kind of device whose keys the cloud may accept, and what it must prove. */
export interface PhoneProof {
  /** A short name that tells one proof from another. */
  readonly name: string;
  /** Whether this proof vouches for a chain that ends at `last`. */
  anchors(last: X509Certificate): boolean;
  /** Why the key's security levels are refused, or null when they pass. */
  refuseLevels(description: NonStandardKeyDescription): string | null;
  /** The list of the key description whose word counts for the key's own properties. */
  properties(description: NonStandardKeyDescription): NonStandardAuthorizationList;
  /** Why the device's boot state or bootloader is refused, or null when they pass. */
  refuseDevice(properties: NonStandardAuthorizationList): string | null;
  /**
   * The folder under the stack's `platform/mobile-keys/` that holds the keys
   * this proof accepted, or null for the folder itself.
   */
  readonly keyFolder: string | null;
}

/**
 * A genuine Android phone: a chain that ends at one of `roots`, a key made in
 * a TEE or StrongBox, and a verified system behind a locked bootloader.
 */
export function genuinePhone(roots: readonly string[]): PhoneProof {
  // Parsed on first use, so a bad root fails the registration, not the load.
  let keys: KeyObject[] | null = null;
  return {
    name: "genuine-phone",
    anchors(last) {
      keys ??= parseRoots(roots);
      // Either the root itself, or a certificate a pinned root signed.
      return keys.some((key) => last.verify(key));
    },
    refuseLevels(description) {
      const levels = [description.attestationSecurityLevel, description.keymasterSecurityLevel];
      return levels.some(
        (l) => l !== SecurityLevel.trustedEnvironment && l !== SecurityLevel.strongBox,
      )
        ? "The key was not made in secure hardware"
        : null;
    },
    // Hardware-enforced properties only: the software list is the OS's word,
    // which an unlocked device can make say anything.
    properties: (description) => description.teeEnforced,
    refuseDevice(properties) {
      const rootOfTrust = properties.findProperty("rootOfTrust");
      if (!rootOfTrust) return "The attestation reports no boot state";
      if (
        rootOfTrust.verifiedBootState !== VerifiedBootState.verified &&
        rootOfTrust.verifiedBootState !== VerifiedBootState.selfSigned
      ) {
        return "The device's operating system is not verified";
      }
      if (!rootOfTrust.deviceLocked) return "The device's bootloader is unlocked";
      return null;
    },
    keyFolder: null,
  };
}

function parseRoots(roots: readonly string[]): KeyObject[] {
  return roots.map((pem) => new X509Certificate(pem).publicKey);
}
