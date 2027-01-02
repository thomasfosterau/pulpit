---
"@thomasfosterau/pulpit": minor
"@thomasfosterau/pulpit-pg": minor
---

**Roles for one part of a site.** The new `./AreaRoles` module stores who holds which role in an area, such as a forum category's moderators, and gates who may change that. The role names are yours, an area's manager can change only roles below their own, and `holds` and `areasWhere` answer who holds what, for one area and for a list. pulpit-pg's `./AreaRoles` is the table and the store. Account erasure deletes the roles an account holds when you pass `areaRoles`.

The kernel's own write and moderation gates don't read these roles yet.
