/**
 * The attestation check: what a phone must prove before its key may sign for
 * an app. Each refusal here is one way a hostile app, a modified device or a
 * replayed attestation could otherwise borrow another app's grants.
 */
import { X509Certificate, createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SecurityLevel, VerifiedBootState } from "@peculiar/asn1-android";
import {
  appForAttestedKey,
  normalizeSerial,
  verifyAttestation,
  type AttestationPolicy,
} from "../src/mobile-attestation.js";
import { genuinePhone } from "../src/genuine-phone.js";
import { PHONE_PROOFS } from "../src/phone-proofs.js";
import {
  TEST_CERT_DIGEST,
  TEST_PACKAGE,
  emulatorAuthority,
  testAuthority,
} from "./attestation-chain.js";
import {
  PHONE_PROOFS as EMULATOR_BUILD_PROOFS,
  androidEmulator,
} from "../../../../../e2e-aws/src/emulator-cloud/phone-proofs.js";

const authority = testAuthority();
const challenge = createHash("sha256").update("the id token").digest();
const policy: AttestationPolicy = {
  proofs: [genuinePhone([authority.rootPem])],
  isRevoked: () => false,
};

describe("verifyAttestation", () => {
  it("accepts a hardware key on a locked, verified device and reports the app", () => {
    const { chain, key } = authority.chain({ challenge });
    const result = verifyAttestation(chain, challenge, policy);
    expect(result).toMatchObject({
      ok: true,
      key: {
        packageName: TEST_PACKAGE,
        signingCertDigests: [TEST_CERT_DIGEST],
        securityLevel: "tee",
      },
    });
    const spki = key.publicKey.export({ type: "spki", format: "der" });
    expect(result.ok && result.key.keyId).toBe(createHash("sha256").update(spki).digest("hex"));
  });

  it("reports StrongBox keys as such", () => {
    const { chain } = authority.chain({ challenge, securityLevel: SecurityLevel.strongBox });
    const result = verifyAttestation(chain, challenge, policy);
    expect(result.ok && result.key.securityLevel).toBe("strongbox");
  });

  const refusals: Array<[string, Parameters<typeof authority.chain>[0], RegExp]> = [
    ["a software key", { challenge, securityLevel: SecurityLevel.software }, /secure hardware/],
    [
      "a software key that a hardware attestation describes",
      { challenge, keySecurityLevel: SecurityLevel.software },
      /secure hardware/,
    ],
    [
      "a hardware key that a software attestation describes",
      {
        challenge,
        securityLevel: SecurityLevel.software,
        keySecurityLevel: SecurityLevel.trustedEnvironment,
      },
      /secure hardware/,
    ],
    ["no boot state", { challenge, noRootOfTrust: true }, /no boot state/],
    [
      "a boot state that only the operating system vouches for",
      { challenge, enforcedBy: "software" },
      /no boot state/,
    ],
    ["an unlocked bootloader", { challenge, deviceLocked: false }, /unlocked/],
    ["an unverified OS", { challenge, bootState: VerifiedBootState.unverified }, /not verified/],
    ["an imported key", { challenge, origin: 2 }, /imported/],
    ["a key of another algorithm", { challenge, algorithm: 1 }, /not an EC key/],
    ["a key that may not sign", { challenge, purposes: [0] }, /may not sign/],
    [
      "a key on another curve",
      { challenge, key: generateKeyPairSync("ec", { namedCurve: "secp384r1" }) },
      /not on P-256/,
    ],
    ["a key made for another sign-in", { challenge: Buffer.alloc(32, 7) }, /another sign-in/],
    ["apps sharing a user id", { challenge, extraPackages: ["com.other"] }, /more than one/],
    ["an app without a signing certificate", { challenge, certDigests: [] }, /no signing/],
  ];
  it("refuses a chain that is wrong in one claim, and names the claim (ACCESS-088, ACCESS-090)", () => {
    for (const [label, claims, reason] of refusals) {
      const { chain } = authority.chain(claims);
      const result = verifyAttestation(chain, challenge, policy);
      expect(result.ok, label).toBe(false);
      expect(!result.ok && result.reason, label).toMatch(reason);
    }
  });

  it("refuses a chain from a root it does not pin, Google's included", () => {
    const { chain } = testAuthority("Another Root").chain({ challenge });
    expect(verifyAttestation(chain, challenge, policy).ok).toBe(false);
    expect(
      verifyAttestation(authority.chain({ challenge }).chain, challenge, {
        proofs: PHONE_PROOFS,
        isRevoked: () => false,
      }).ok,
    ).toBe(false);
  });

  it("refuses a chain with a link out of order", () => {
    const { chain } = authority.chain({ challenge });
    expect(verifyAttestation([chain[0]!, chain[2]!], challenge, policy).ok).toBe(false);
  });

  it("refuses a chain with a revoked certificate", () => {
    const { chain } = authority.chain({ challenge });
    const result = verifyAttestation(chain, challenge, {
      ...policy,
      isRevoked: (serial) => serial === "2",
    });
    expect(!result.ok && result.reason).toMatch(/revoked/);
  });

  it("refuses an intermediate out of date", () => {
    const { chain } = authority.chain({ challenge });
    for (const now of ["2019-01-01", "2050-01-01"]) {
      const result = verifyAttestation(chain, challenge, { ...policy, now: new Date(now) });
      expect(!result.ok && result.reason, now).toMatch(/out of date/);
    }
  });

  it("refuses a lone certificate and garbage", () => {
    const { chain } = authority.chain({ challenge });
    expect(verifyAttestation([chain[0]!], challenge, policy).ok).toBe(false);
    expect(verifyAttestation([Buffer.from("x"), chain[1]!], challenge, policy).ok).toBe(false);
  });
});

/** Chains that Google recorded from real phones; see `real-phone-chains/README.md`. */
describe("real phones' chains, against the ordinary build's proofs", () => {
  const readChain = (file: string): Buffer[] =>
    readFileSync(new URL(`./real-phone-chains/${file}`, import.meta.url), "utf8")
      .match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g)!
      .map((pem) => new X509Certificate(pem).raw);
  const ordinary = (now: string): AttestationPolicy => ({
    proofs: PHONE_PROOFS,
    isRevoked: () => false,
    now: new Date(now),
  });

  // Each date lies inside the validity of every certificate above the leaf.
  const locked = [
    {
      phone: "a Sony phone with a factory certificate, at Google's older root",
      file: "sony-xperia10-iii-tee.pem",
      now: "2025-01-01",
      challenge: "Pq/k1d0AkN5aQrQytCSBr1zimWNlayWExZpJLeFtAMk=",
      packageName: "com.android.vending",
      signingCertDigest: "f0fd6c5b410f25cb25c3b53346c8972fae30f8ee7411df910480ad6b2d60db83",
      securityLevel: "tee",
    },
    {
      phone: "a Pixel's StrongBox, at Google's newer root",
      file: "pixel-tegu-strongbox.pem",
      now: "2026-03-01",
      challenge: "OTA1NzhlMWQtZjViZi00Y2NmLWEyN2YtYTRmNGQ4OWVlMjFm",
      packageName: "com.google.android.attestation",
      signingCertDigest: "103938ee4537e59e8ee792f654504fb8346fc6b346d0bbc4415fc339fcfc8ec1",
      securityLevel: "strongbox",
    },
    {
      phone: "a Pixel on Android 17, at Google's newer root",
      file: "pixel-frankel-tee.pem",
      now: "2026-11-14",
      challenge: "MTQ2YWFmMTYtNzgxNC00ZTQ0LWFjZGItZTVkNjUyYTdiNjAy",
      packageName: "com.google.android.attestation",
      signingCertDigest: "103938ee4537e59e8ee792f654504fb8346fc6b346d0bbc4415fc339fcfc8ec1",
      securityLevel: "tee",
    },
  ];
  for (const { phone, file, now, challenge: sent, signingCertDigest, ...attested } of locked) {
    it(`accepts ${phone}, for its own challenge alone`, () => {
      const chain = readChain(file);
      expect(verifyAttestation(chain, Buffer.from(sent, "base64"), ordinary(now))).toMatchObject({
        ok: true,
        key: { ...attested, signingCertDigests: [signingCertDigest] },
      });
      const replayed = verifyAttestation(chain, challenge, ordinary(now));
      expect(!replayed.ok && replayed.reason).toBe("The attestation was made for another sign-in");
    });
  }

  it("refuses a Pixel with an unlocked bootloader", () => {
    const result = verifyAttestation(
      readChain("pixel-akita-unlocked-tee.pem"),
      Buffer.from("challenge"),
      ordinary("2024-09-25"),
    );
    expect(!result.ok && result.reason).toBe("The device's operating system is not verified");
  });
});

describe("the emulator's proof, in the build of a test cloud prepared for emulators", () => {
  const emulator = emulatorAuthority();
  /** The emulator build's list, with the test root in place of Google's for the genuine phone. */
  const prepared: AttestationPolicy = {
    proofs: [genuinePhone([authority.rootPem]), androidEmulator],
    isRevoked: () => false,
  };

  it("accepts an emulator's chain, keeps its keys apart, and reports a software key", () => {
    const result = verifyAttestation(emulator.chain({ challenge }).chain, challenge, prepared);
    expect(result).toMatchObject({
      ok: true,
      key: { packageName: TEST_PACKAGE, securityLevel: "software" },
    });
    expect(result.ok && result.proof.keyFolder).toBe("emulator");
  });

  it("is refused by the ordinary build's list, which holds the genuine phone's proof alone", () => {
    expect(PHONE_PROOFS.map((p) => p.name)).toEqual(["genuine-phone"]);
    const result = verifyAttestation(emulator.chain({ challenge }).chain, challenge, {
      proofs: PHONE_PROOFS,
      isRevoked: () => false,
    });
    expect(!result.ok && result.reason).toBe("The attestation chain does not end at a Google root");
  });

  it("is the emulator build's second proof, after the genuine phone at Google's roots", () => {
    expect(EMULATOR_BUILD_PROOFS.map((p) => p.name)).toEqual(["genuine-phone", "android-emulator"]);
  });

  const refusals: Array<[string, Parameters<typeof emulator.chain>[0], RegExp]> = [
    [
      "a genuine phone's security levels",
      { challenge, securityLevel: SecurityLevel.trustedEnvironment },
      /software Keystore/,
    ],
    ["an imported key", { challenge, origin: 2 }, /imported/],
    ["a key that may not sign", { challenge, purposes: [0] }, /may not sign/],
    ["a key made for another sign-in", { challenge: Buffer.alloc(32, 7) }, /another sign-in/],
    ["apps sharing a user id", { challenge, extraPackages: ["com.other"] }, /more than one/],
  ];
  for (const [label, claims, reason] of refusals) {
    it(`refuses an emulator's chain with ${label}`, () => {
      const result = verifyAttestation(emulator.chain(claims).chain, challenge, prepared);
      expect(!result.ok && result.reason).toMatch(reason);
    });
  }

  it("refuses a root with the emulator's name but no valid signature of its own", () => {
    const forged = emulatorAuthority({ forgedRoot: true }).chain({ challenge }).chain;
    const result = verifyAttestation(forged, challenge, prepared);
    expect(!result.ok && result.reason).toBe("The attestation chain does not end at a Google root");
  });

  it("refuses a root with another name", () => {
    const other = emulatorAuthority({
      rootName: { cn: "Droid Unregistered Device CA", o: "Other" },
    });
    const result = verifyAttestation(other.chain({ challenge }).chain, challenge, prepared);
    expect(!result.ok && result.reason).toBe("The attestation chain does not end at a Google root");
  });

  it("leaves a genuine phone with an unlocked bootloader refused", () => {
    const { chain } = authority.chain({ challenge, deviceLocked: false });
    const result = verifyAttestation(chain, challenge, prepared);
    expect(!result.ok && result.reason).toBe("The device's bootloader is unlocked");
  });
});

describe("appForAttestedKey", () => {
  const key = {
    keyId: "k",
    publicKey: "p",
    packageName: TEST_PACKAGE,
    signingCertDigests: [TEST_CERT_DIGEST],
    securityLevel: "tee" as const,
  };
  const photos = { appId: "photos", androidPackage: TEST_PACKAGE, certDigests: [TEST_CERT_DIGEST] };

  it("maps a package and certificate to the one app that declared them", () => {
    expect(appForAttestedKey(key, [photos])).toBe("photos");
  });

  it("refuses an unknown package or a certificate the manifest does not list", () => {
    expect(appForAttestedKey({ ...key, packageName: "com.evil" }, [photos])).toBeNull();
    expect(
      appForAttestedKey({ ...key, signingCertDigests: ["ab".repeat(32)] }, [photos]),
    ).toBeNull();
  });

  it("refuses when two apps claim the same build", () => {
    expect(appForAttestedKey(key, [photos, { ...photos, appId: "photos-copy" }])).toBeNull();
  });
});

describe("normalizeSerial", () => {
  it("matches the revocation list's spelling", () => {
    expect(normalizeSerial("00E8FA19")).toBe("e8fa19");
    expect(normalizeSerial("0")).toBe("0");
  });
});
