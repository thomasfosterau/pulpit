---
"@thomasfosterau/pulpit": minor
---

**Breaking: `LocaleWire` is just the leaf's `level` and `defaultLocale`.** `subtypeResourceHandlers`' localised handlers now negotiate the locale from the request effect-jsonapi serves them in: they read `Accept-Language` and `Content-Language` from the `HttpServerRequest` its `HttpApiBuilder` provides, and set the response's `Content-Language` and `Vary: Accept-Language` themselves via `HttpEffect.appendPreResponseHandler`. The `acceptLanguage`, `contentLanguage`, `served` and `varied` members are gone, and `LocaleWire` is no longer generic; the fallback order (`localePreferences`) is unchanged. The handlers the factory returns now require `HttpServerRequest` in their environment, which an `HttpApi` server always provides. `docs/read-model.md` → "On the wire" shows the new two-field wire.
