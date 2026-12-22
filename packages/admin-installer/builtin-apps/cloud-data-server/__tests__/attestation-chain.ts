/**
 * Android Key Attestation chains for tests: a test root, an intermediate and a
 * leaf whose key description says what the case needs it to say.
 *
 * Built with the same ASN.1 schemas the verifier parses with, and signed with
 * real ECDSA, so a chain the verifier accepts here differs from a phone's only
 * in which root it ends at.
 */
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import {
  AttestationApplicationId,
  AttestationPackageInfo,
  AuthorizationList,
  IntegerSet,
  KeyDescription,
  RootOfTrust,
  SecurityLevel,
  VerifiedBootState,
  id_ce_keyDescription,
} from "@peculiar/asn1-android";
import { AsnConvert, OctetString } from "@peculiar/asn1-schema";
import {
  AlgorithmIdentifier,
  AttributeTypeAndValue,
  AttributeValue,
  Certificate,
  Extension,
  Extensions,
  Name,
  RelativeDistinguishedName,
  SubjectPublicKeyInfo,
  TBSCertificate,
  Validity,
  Version,
} from "@peculiar/asn1-x509";

const ECDSA_WITH_SHA256 = "1.2.840.10045.4.3.2";
const COMMON_NAME = "2.5.4.3";
const ORGANIZATION = "2.5.4.10";

export interface KeyPair {
  publicKey: KeyObject;
  privateKey: KeyObject;
}

/** A name of a common name and, when given, an organization, in that order. */
function name(cn: string, organization?: string): Name {
  const rdn = (type: string, value: string) =>
    new RelativeDistinguishedName([
      new AttributeTypeAndValue({ type, value: new AttributeValue({ utf8String: value }) }),
    ]);
  return new Name([
    rdn(COMMON_NAME, cn),
    ...(organization === undefined ? [] : [rdn(ORGANIZATION, organization)]),
  ]);
}

function certificate(args: {
  subject: string | Name;
  issuer: string | Name;
  subjectKey: KeyObject;
  issuerKey: KeyObject;
  serial: number;
  notBefore?: Date;
  notAfter?: Date;
  extensions?: Extension[];
}): Buffer {
  const signatureAlgorithm = new AlgorithmIdentifier({ algorithm: ECDSA_WITH_SHA256 });
  const tbs = new TBSCertificate({
    version: Version.v3,
    serialNumber: new Uint8Array([args.serial]).buffer,
    signature: signatureAlgorithm,
    issuer: typeof args.issuer === "string" ? name(args.issuer) : args.issuer,
    validity: new Validity({
      notBefore: args.notBefore ?? new Date("2020-01-01T00:00:00Z"),
      notAfter: args.notAfter ?? new Date("2045-01-01T00:00:00Z"),
    }),
    subject: typeof args.subject === "string" ? name(args.subject) : args.subject,
    subjectPublicKeyInfo: AsnConvert.parse(
      args.subjectKey.export({ type: "spki", format: "der" }),
      SubjectPublicKeyInfo,
    ),
    ...(args.extensions ? { extensions: new Extensions(args.extensions) } : {}),
  });
  const tbsDer = Buffer.from(AsnConvert.serialize(tbs));
  const signature = sign("sha256", tbsDer, args.issuerKey);
  const cert = new Certificate({
    tbsCertificate: tbs,
    signatureAlgorithm,
    signatureValue: new Uint8Array(signature).buffer,
  });
  return Buffer.from(AsnConvert.serialize(cert));
}

export function ecKeyPair(curve = "prime256v1"): KeyPair {
  return generateKeyPairSync("ec", { namedCurve: curve });
}

/** What the leaf's key description attests. Every field defaults to an acceptable value. */
export interface LeafClaims {
  challenge: Buffer;
  packageName?: string;
  /** The app's signing-certificate digests, hex. */
  certDigests?: string[];
  /** Extra packages sharing the app's user id. */
  extraPackages?: string[];
  securityLevel?: SecurityLevel;
  /** The key's own level, where it differs from the attestation's. */
  keySecurityLevel?: SecurityLevel;
  /** Leave out the boot state and the bootloader's lock. */
  noRootOfTrust?: boolean;
  bootState?: VerifiedBootState;
  deviceLocked?: boolean;
  origin?: number;
  purposes?: number[];
  algorithm?: number;
  /** Which list names the key's properties and the device's state. */
  enforcedBy?: "hardware" | "software";
  /** The key the leaf certifies. Defaults to a fresh P-256 key. */
  key?: KeyPair;
}

export const TEST_PACKAGE = "app.starkeep.photos";
export const TEST_CERT_DIGEST = createHash("sha256").update("test signing cert").digest("hex");

export interface TestAuthority {
  /** The root's certificate, PEM: what a policy pins. */
  rootPem: string;
  /** A chain, leaf first, for the claims given. */
  chain(claims: LeafClaims): { chain: Buffer[]; key: KeyPair; serials: string[] };
}

/** A root and an intermediate that every chain from this authority shares. */
export function testAuthority(rootName = "Test Attestation Root"): TestAuthority {
  return authority({ root: name(rootName), emulator: false });
}

/**
 * An Android emulator's authority, as the emulator's Keystore shows it: a
 * self-signed root named `CN=Droid Unregistered Device CA, O=Google Test LLC`,
 * a key made in software, an unverified system, an unlocked bootloader, and
 * every property of the key in the software-enforced list, the
 * hardware-enforced one being empty. Anyone can make a root with this name;
 * this one lives in the test's memory.
 */
export function emulatorAuthority(
  opts: {
    rootName?: { cn: string; o: string };
    /** Sign the root with another key, so the root carries the name but no valid signature of its own. */
    forgedRoot?: boolean;
  } = {},
): TestAuthority {
  const rootName = opts.rootName ?? { cn: "Droid Unregistered Device CA", o: "Google Test LLC" };
  return authority({
    root: name(rootName.cn, rootName.o),
    emulator: true,
    forgedRoot: opts.forgedRoot ?? false,
  });
}

function authority(opts: { root: Name; emulator: boolean; forgedRoot?: boolean }): TestAuthority {
  const rootName = opts.root;
  const root = ecKeyPair("secp384r1");
  const intermediate = ecKeyPair();
  const rootDer = certificate({
    subject: rootName,
    issuer: rootName,
    subjectKey: root.publicKey,
    issuerKey: opts.forgedRoot ? ecKeyPair("secp384r1").privateKey : root.privateKey,
    serial: 1,
  });
  const intermediateDer = certificate({
    subject: "Test Attestation Intermediate",
    issuer: rootName,
    subjectKey: intermediate.publicKey,
    issuerKey: root.privateKey,
    serial: 2,
  });
  const rootPem = `-----BEGIN CERTIFICATE-----\n${rootDer
    .toString("base64")
    .replace(/(.{64})/g, "$1\n")
    .trim()}\n-----END CERTIFICATE-----\n`;

  return {
    rootPem,
    chain(claims) {
      const key = claims.key ?? ecKeyPair();
      const appId = new AttestationApplicationId({
        packageInfos: [claims.packageName ?? TEST_PACKAGE, ...(claims.extraPackages ?? [])].map(
          (p) =>
            new AttestationPackageInfo({
              packageName: new OctetString(Buffer.from(p, "utf8")),
              version: 1,
            }),
        ),
        signatureDigests: (claims.certDigests ?? [TEST_CERT_DIGEST]).map(
          (d) => new OctetString(Buffer.from(d, "hex")),
        ),
      });
      const level =
        claims.securityLevel ??
        (opts.emulator ? SecurityLevel.software : SecurityLevel.trustedEnvironment);
      const properties = {
        purpose: new IntegerSet(claims.purposes ?? [2]),
        algorithm: claims.algorithm ?? 3,
        keySize: 256,
        ecCurve: 1,
        origin: claims.origin ?? 0,
        ...(claims.noRootOfTrust
          ? {}
          : {
              rootOfTrust: new RootOfTrust({
                verifiedBootKey: new OctetString(Buffer.alloc(32, opts.emulator ? 0 : 1)),
                deviceLocked: claims.deviceLocked ?? !opts.emulator,
                verifiedBootState:
                  claims.bootState ??
                  (opts.emulator ? VerifiedBootState.unverified : VerifiedBootState.verified),
              }),
            }),
      };
      const inSoftware =
        (claims.enforcedBy ?? (opts.emulator ? "software" : "hardware")) === "software";
      const attestationApplicationId = new OctetString(AsnConvert.serialize(appId));
      const description = new KeyDescription({
        attestationVersion: 200,
        attestationSecurityLevel: level,
        keymasterVersion: 200,
        keymasterSecurityLevel: claims.keySecurityLevel ?? level,
        attestationChallenge: new OctetString(claims.challenge),
        uniqueId: new OctetString(Buffer.alloc(0)),
        // An emulator's hardware list is empty, and its software list holds
        // the key's properties beside the attested app.
        softwareEnforced: new AuthorizationList(
          inSoftware ? { ...properties, attestationApplicationId } : { attestationApplicationId },
        ),
        teeEnforced: new AuthorizationList(inSoftware ? {} : properties),
      });
      const leaf = certificate({
        subject: "Android Keystore Key",
        issuer: "Test Attestation Intermediate",
        subjectKey: key.publicKey,
        issuerKey: intermediate.privateKey,
        serial: 3,
        extensions: [
          new Extension({
            extnID: id_ce_keyDescription,
            critical: false,
            extnValue: new OctetString(AsnConvert.serialize(description)),
          }),
        ],
      });
      return { chain: [leaf, intermediateDer, rootDer], key, serials: ["3", "2", "1"] };
    },
  };
}
