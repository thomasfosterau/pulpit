---
"@thomasfosterau/pulpit": minor
---

**Any content type can be a reply.** The new `./Replies` module gives a leaf a place in a thread, so a forum reply under a topic and a social post that answers another post share the rules comments already had. `defineReplies` takes your leaf and what it may answer; `startsThreads` lets a node answer nothing and begin a thread. Callers pass only the node being answered, and the kernel works out the thread's root, the parent and the depth.

`defineComments` is now a preset of it. Its API and its stored columns don't change.

**Fixed:** commenting on, or listing, a target type such as `constructor` now fails `NodeNotFound`. It was looked up on the object's prototype and crashed.
