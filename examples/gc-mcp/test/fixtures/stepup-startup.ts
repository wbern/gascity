export { base32Encode, loadTotpSecret } from "../../src/stepup.js";
import { hashPassphrase } from "../../src/oauth.js";
export const hashPassphraseForTest = () => hashPassphrase("correct horse battery staple");
