---
"@thomasfosterau/pulpit": minor
"@thomasfosterau/pulpit-pg": minor
---

Breaking: a `ListFilter` is an expression of effect-ext's `Query`, a new dependency, instead of the kernel's own `kind`-tagged nodes. The constructors (`eq`, `anyOf`, `published`, `and`, …) keep their names and meaning; code that built or matched nodes by hand changes, and a renderer follows the new contract in the `./Filter` guide.

**Sets are data.** The `Following` type parameter is gone from `ListFilter`, `LeafStore`, `FollowerSeam`, `SocialStore`, `MembershipStore`, `EdgeStore`, `LiveView`, `SearchBranch` and the definitions over them. `following`, `groups`, `followingOf`, `silencedBy`, `groupsOf` and an edge store's `members` return a `MemberSet`: `memberValues(ids)`, or `membersWhere(relation, filter)`, the rows of a relation the store knows by name. effect-auth's `IsFollower.following` returns its own set, so give `following` as `membersWhere("follows", eq("followerId", id))`.

**`evaluate` takes one context**: `now`, and optionally the view's `columns` and its `relations`. `now` is also a comparand for the comparison constructors.

**pulpit-pg names its subqueries.** `makeLeafStores`, the publication store and the search branches take `relations`, and the social, membership and edge stores expose the ones their sets name: pass `{ ...social.relations, ...memberships.relations, ...edges.relations }`. A relation a store was not given admits no row, so a list silently hides `followers` and `group` rows without it. `tableRelation(table, key)` makes one from an application's table. `FilterSet` is gone.
