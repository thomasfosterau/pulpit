/**
 * **Node id minting**, shared by `./VersionChain` (a hooked create that
 * names no id) and `./ReferenceImport` (the id an external id is linked to
 * before its create).
 *
 * Internal: not a package entry point (absent from `package.json`
 * `exports`) and excluded from the generated API docs (`docgen.json`).
 *
 * @internal
 */
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";

/**
 * A fresh version-4 UUID node id, for a hooked create that names none:
 * the hook is shown the id the version will carry, so it is minted before
 * the append rather than by the port; and for `./ReferenceImport`, which
 * links an external id to the node id before the create. The bytes come from
 * Web Crypto, provided here so no operation's `R` names the source.
 *
 * @internal
 */
export const mintNodeId: Effect.Effect<string> = SecureRandom.SecureRandom.use((random) =>
  random.uuidV4(),
).pipe(Effect.provide(SecureRandom.layerWebCrypto));
