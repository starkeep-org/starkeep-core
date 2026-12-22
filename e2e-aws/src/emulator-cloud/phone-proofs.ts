/**
 * The proofs of hardware of the build that a disposable test cloud runs when a
 * contributor prepared it for Android emulators.
 *
 * `bundle.ts` builds the cloud data server with this module in place of the
 * cloud's own `phone-proofs.ts`, and only `install.ts` deploys that build, to a
 * disposable test cloud alone. The ordinary build never contains this file, so
 * no live cloud can run the emulator's proof, whatever its settings, its name
 * or the shell of the person who updates it.
 *
 * A genuine phone meets the same proof as on a live cloud, because the last
 * certificate of a chain picks the proof.
 *
 * Who can reach the path on a prepared test cloud: any person with a sign-in of
 * that cloud's pool in the data group can register a key as any phone app
 * registered there, from any computer and without an emulator. The root goes
 * by name, and anyone can make a root with this name. The key acts for that
 * account's library alone, and the cloud's next ordinary update ends it, because
 * the ordinary build never reads the folder that holds the emulator's keys.
 */
import { GOOGLE_ATTESTATION_ROOTS } from "../../../packages/admin-installer/builtin-apps/cloud-data-server/src/attestation-roots.js";
import {
  SecurityLevel,
  genuinePhone,
  type PhoneProof,
} from "../../../packages/admin-installer/builtin-apps/cloud-data-server/src/genuine-phone.js";

/** The subject and issuer of the emulator's root, as Node prints a certificate's name. */
export const EMULATOR_ROOT_NAME = "CN=Droid Unregistered Device CA\nO=Google Test LLC";

/**
 * An Android emulator. Its chain ends at a self-signed root with the name of
 * Google's test authority, its keys come from a software Keystore, its system
 * is unverified behind an unlocked bootloader, and its hardware-enforced list
 * is empty, so the key's origin, algorithm and purpose come from the software
 * list. Every other check of the cloud still applies.
 *
 * The root goes by name, not by key: the emulator's root lasts about ten weeks,
 * and a pinned copy would protect little, because the emulator's keys live in
 * software on the contributor's computer anyway.
 */
export const androidEmulator: PhoneProof = {
  name: "android-emulator",
  anchors: (last) =>
    last.subject === EMULATOR_ROOT_NAME &&
    last.issuer === EMULATOR_ROOT_NAME &&
    last.verify(last.publicKey),
  refuseLevels: (description) =>
    description.attestationSecurityLevel === SecurityLevel.software &&
    description.keymasterSecurityLevel === SecurityLevel.software
      ? null
      : "An emulator's key must come from the emulator's software Keystore",
  properties: (description) => description.softwareEnforced,
  refuseDevice: () => null,
  keyFolder: "emulator",
};

export const PHONE_PROOFS: readonly PhoneProof[] = [
  genuinePhone(GOOGLE_ATTESTATION_ROOTS),
  androidEmulator,
];
