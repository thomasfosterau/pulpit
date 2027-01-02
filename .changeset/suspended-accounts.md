---
"@thomasfosterau/pulpit": minor
---

A viewer's account can be marked `suspended`. Every write it makes then fails `Forbidden`, whatever its role and whatever it owns, and it still reads as before.

**Breaking:** operations that failed only `Unauthorized` at their gate now name `Forbidden` too, so code that handles each error by name has one more to handle. They are `react` and `unreact`; `follow`, `unfollow`, `approveFollow`, `rejectFollow`, `mute`, `unmute`, `block` and `unblock`; a group's `leave`, `accept` and `decline`; an area role's `resign`; a report's `file`; a share link's `revoke`; and the notifications' `markRead` and `setPreferences`.

`SubtypeOps.authorize` takes `{ reading: true }` for a surface that only reads behind the write gate, which a suspended account still passes.
