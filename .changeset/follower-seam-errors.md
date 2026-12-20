---
"@thomasfosterau/pulpit": minor
---

Break the follower and membership seams' infallible types: `FollowerSeam`, `AudienceSeam`, `SocialStore.isFollowing` and `MembershipStore.isMember` now carry their store error into reads. PostgreSQL no longer turns relationship database failures into `false`; use `followersOrNobody` to opt into a logged fail-closed fallback.
