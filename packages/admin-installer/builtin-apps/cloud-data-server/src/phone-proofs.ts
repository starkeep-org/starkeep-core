/**
 * The proofs of hardware this build of the cloud data server trusts.
 *
 * One line of meaning: a genuine phone, anchored at Google's pinned roots. The
 * cloud reads the list from here alone, and no setting, parameter or function
 * changes it. A disposable test cloud prepared for emulators runs another
 * build, in which `e2e-aws/src/emulator-cloud/phone-proofs.ts` replaces this
 * module; the ordinary build never contains that file.
 */
import { GOOGLE_ATTESTATION_ROOTS } from "./attestation-roots.js";
import { genuinePhone, type PhoneProof } from "./genuine-phone.js";

export const PHONE_PROOFS: readonly PhoneProof[] = [genuinePhone(GOOGLE_ATTESTATION_ROOTS)];
