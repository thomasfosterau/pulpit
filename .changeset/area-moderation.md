---
"@thomasfosterau/pulpit": minor
"@thomasfosterau/pulpit-pg": minor
---

**An area's moderators can moderate it.** Give a leaf `areaModerators`, and someone who is a moderator of one forum category can read the unapproved posts there, approve or reject them, and edit or delete any post there that they can read. Nothing outside their area opens, and nor do private rows or drafts in it. `targetModerators` does the same for comments and member reports, by the area of the thing they name. Moving a post to another area sends it back for review. All of it is opt-in: `moderationHook`, `defineModeration`, `defineReports`, `defineComments`, `defineReplies` and `reviewQueueFilter` each take the moderators, and without them nothing changes.

In pulpit-pg, `makeReportStore` takes `relations`, which the report list needs for this.
