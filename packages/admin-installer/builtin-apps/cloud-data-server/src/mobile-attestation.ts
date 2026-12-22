/**
 * Android Key Attestation: which app on which phone holds a key.
 *
 * A mobile app signs in through a public Cognito client, so a token alone
 * cannot say which app holds it: any code with the user's password could have
 * signed in. The phone proves the app instead. The app generates a signing key
 * in the Android Keystore, and the Keystore returns a certificate chain for it.
 * The chain ends at Google's hardware attestation root, and the leaf carries
 * the key description extension: the app's package name and signing
 * certificates, the device's boot state, and the challenge the app asked for.
 * The Keystore fills those in, not the app, so on a locked, verified device
 * the app cannot claim to be another.
 *
 * This module checks a chain and reads what it attests. Which devices count as
 * genuine is the business of a {@link PhoneProof} (`genuine-phone.ts`); this
 * module runs every other check the same way for each. It decides nothing
 * about grants; the broker maps the attested identity to an app and stores the
 * key (`api-handler.ts`, the mobile key route).
 */
import { X509Certificate, createHash, createPublicKey } from "node:crypto";
import {
  NonStandardKeyDescription,
  AttestationApplicationId,
  SecurityLevel,
  id_ce_keyDescription,
} from "@peculiar/asn1-android";
import type { PhoneProof } from "./genuine-phone.js";
import { AsnConvert } from "@peculiar/asn1-schema";
import { Certificate } from "@peculiar/asn1-x509";

/** What an accepted chain attests about its key. */
export interface AttestedKey {
  /** SHA-256 of the key's SubjectPublicKeyInfo, as hex: the key's id. */
  readonly keyId: string;
  /** The key's SubjectPublicKeyInfo, DER, base64. */
  readonly publicKey: string;
  /** The calling app's package name, as the OS reported it. */
  readonly packageName: string;
  /** SHA-256 digests of the app's signing certificates, lowercase hex. */
  readonly signingCertDigests: readonly string[];
  readonly securityLevel: "software" | "tee" | "strongbox";
}

export type AttestationResult =
  | { readonly ok: true; readonly key: AttestedKey; readonly proof: PhoneProof }
  | { readonly ok: false; readonly reason: string };

export interface AttestationPolicy {
  /** The proofs of hardware to accept; the one whose anchor fits the chain applies. */
  readonly proofs: readonly PhoneProof[];
  /** Whether a certificate serial (lowercase hex, no leading zeros) is revoked or suspended. */
  readonly isRevoked: (serial: string) => boolean;
  readonly now?: Date;
}

/** KeyMint's `KeyPurpose.SIGN`. */
const PURPOSE_SIGN = 2;
/** KeyMint's `Algorithm.EC`. */
const ALGORITHM_EC = 3;
/** KeyMint's `KeyOrigin.GENERATED`: made inside the Keystore, never imported. */
const ORIGIN_GENERATED = 0;

/** A certificate serial as Google's revocation list keys it. */
export function normalizeSerial(serial: string): string {
  return serial.toLowerCase().replace(/^0+(?=.)/, "");
}

/**
 * The bytes of an ASN.1 OCTET STRING as the schemas hand it back: an
 * `OctetString` where a schema names the class, a bare `ArrayBuffer` where it
 * names the primitive type, as `AttestationApplicationId` does.
 */
function bytes(value: unknown): Buffer {
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value))
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  const inner = (value as { buffer?: unknown } | null)?.buffer;
  if (inner instanceof ArrayBuffer) return Buffer.from(inner);
  throw new Error("not an octet string");
}

function refuse(reason: string): AttestationResult {
  return { ok: false, reason };
}

/**
 * Check a chain, leaf first, against the policy's proofs and the expected
 * challenge, and return the attested key and the proof it passed.
 *
 * Refused: a chain whose last certificate no proof vouches for, a broken
 * signature, an expired or revoked certificate, security levels, a boot
 * state or a bootloader the proof refuses, a key imported rather than
 * generated, a key that is not EC P-256 for signing, a challenge other than
 * the expected one, and an attested application that names more or fewer
 * than one package.
 */
export function verifyAttestation(
  chainDer: readonly Buffer[],
  expectedChallenge: Buffer,
  policy: AttestationPolicy,
): AttestationResult {
  if (chainDer.length < 2 || chainDer.length > 10) {
    return refuse("The attestation chain must hold between 2 and 10 certificates");
  }
  let chain: X509Certificate[];
  try {
    chain = chainDer.map((der) => new X509Certificate(der));
  } catch {
    return refuse("The attestation chain holds a certificate that does not parse");
  }
  const now = policy.now ?? new Date();

  // Each certificate is signed by the next one.
  for (let i = 0; i < chain.length - 1; i++) {
    if (!chain[i]!.verify(chain[i + 1]!.publicKey)) {
      return refuse(`Certificate ${i} of the chain is not signed by certificate ${i + 1}`);
    }
  }
  // The chain ends where a proof vouches for it. The last certificate picks
  // the proof, so each kind of device meets its own proof alone.
  const last = chain[chain.length - 1]!;
  const proof = policy.proofs.find((p) => p.anchors(last));
  if (!proof) return refuse("The attestation chain does not end at a Google root");

  // Every certificate above the leaf must be in date. The leaf's dates are
  // the key's own validity, which the app chose, and say nothing about trust.
  for (const cert of chain.slice(1)) {
    if (new Date(cert.validFrom) > now || new Date(cert.validTo) < now) {
      return refuse("A certificate in the attestation chain is out of date");
    }
  }
  for (const cert of chain) {
    if (policy.isRevoked(normalizeSerial(cert.serialNumber))) {
      return refuse("A certificate in the attestation chain is revoked");
    }
  }

  // The key description, from the leaf.
  let description: NonStandardKeyDescription;
  try {
    const leaf = AsnConvert.parse(chainDer[0]!, Certificate);
    const extension = leaf.tbsCertificate.extensions?.find(
      (e) => e.extnID === id_ce_keyDescription,
    );
    if (!extension) return refuse("The leaf certificate carries no key description");
    description = AsnConvert.parse(extension.extnValue.buffer, NonStandardKeyDescription);
  } catch {
    return refuse("The leaf certificate's key description does not parse");
  }

  const levels = proof.refuseLevels(description);
  if (levels) return refuse(levels);
  const challenge = bytes(description.attestationChallenge);
  if (!challenge.equals(expectedChallenge)) {
    return refuse("The attestation was made for another sign-in");
  }

  // The key's own properties, from the list whose word the proof takes.
  const hw = proof.properties(description);
  const device = proof.refuseDevice(hw);
  if (device) return refuse(device);
  if (hw.findProperty("origin") !== ORIGIN_GENERATED) {
    return refuse("The key was imported, not generated in secure hardware");
  }
  if (hw.findProperty("algorithm") !== ALGORITHM_EC) return refuse("The key is not an EC key");
  if (!(hw.findProperty("purpose") ?? []).includes(PURPOSE_SIGN)) {
    return refuse("The key may not sign");
  }
  const leafKey = chain[0]!.publicKey;
  if (
    leafKey.asymmetricKeyType !== "ec" ||
    leafKey.asymmetricKeyDetails?.namedCurve !== "prime256v1"
  ) {
    return refuse("The key is not on P-256");
  }

  // The calling app. The OS fills this in from the package manager, so it is
  // in the software list by design; the boot checks above are what make it
  // trustworthy.
  const appIdBytes = description.softwareEnforced.findProperty("attestationApplicationId");
  if (!appIdBytes) return refuse("The attestation names no application");
  let appId: AttestationApplicationId;
  try {
    appId = AsnConvert.parse(bytes(appIdBytes), AttestationApplicationId);
  } catch {
    return refuse("The attested application does not parse");
  }
  // Apps that share a user id share an attestation. Which of them asked is
  // then unknowable, so none of them is accepted.
  if (appId.packageInfos.length !== 1) {
    return refuse("The attestation names more than one package");
  }
  const packageName = bytes(appId.packageInfos[0]!.packageName).toString("utf8");
  // The schema leaves an empty set undefined.
  const signingCertDigests = (appId.signatureDigests ?? []).map((d) => bytes(d).toString("hex"));
  if (signingCertDigests.length === 0)
    return refuse("The attestation names no signing certificate");

  const spki = leafKey.export({ type: "spki", format: "der" });
  return {
    ok: true,
    proof,
    key: {
      keyId: createHash("sha256").update(spki).digest("hex"),
      publicKey: spki.toString("base64"),
      packageName,
      signingCertDigests,
      securityLevel:
        description.attestationSecurityLevel === SecurityLevel.strongBox
          ? "strongbox"
          : description.attestationSecurityLevel === SecurityLevel.trustedEnvironment
            ? "tee"
            : "software",
    },
  };
}

/** An installed app's Android build, as its manifest declared it. */
export interface MobileIdentity {
  readonly appId: string;
  readonly androidPackage: string;
  readonly certDigests: readonly string[];
}

/**
 * The one installed app an attested key speaks for, or null.
 *
 * The package must match, and every certificate the app is signed with must be
 * one the manifest lists. More than one match is refused: two installs
 * claiming one build would let either one's grants apply.
 */
export function appForAttestedKey(
  key: AttestedKey,
  identities: readonly MobileIdentity[],
): string | null {
  const matches = identities.filter(
    (id) =>
      id.androidPackage === key.packageName &&
      key.signingCertDigests.every((d) => id.certDigests.includes(d)),
  );
  return matches.length === 1 ? matches[0]!.appId : null;
}

/** A public key from its stored form, for verifying a request's signature. */
export function publicKeyFrom(stored: string) {
  return createPublicKey({ key: Buffer.from(stored, "base64"), format: "der", type: "spki" });
}
