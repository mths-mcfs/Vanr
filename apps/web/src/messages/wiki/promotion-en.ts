export default {
  "promotion.title": "Make {title} official",
  "promotion.checking": "Checking the page against the official pages…",
  "promotion.checkFailed": "The check could not run",
  "promotion.checked": {
    one: "Version {version} checked against {count} official page.",
    other: "Version {version} checked against {count} official pages.",
  },
  "promotion.checkedSimulated": {
    one: "Simulated check of version {version} ({count} nearby official page found; contradictions not evaluated by a real model).",
    other:
      "Simulated check of version {version} ({count} nearby official pages found; contradictions not evaluated by a real model).",
  },
  "promotion.simulatedTitle": "Simulated check",
  "promotion.simulatedBody":
    "Links and deterministic checks ran, but contradictions were not evaluated by a real model because no model key is set. Review the page manually before making it official.",
  "promotion.simulatedBlockedBody":
    "Links and deterministic checks ran, but contradictions were not evaluated by a real model. Resolve the findings below before proceeding.",
  "promotion.confirmSimulated": "Confirm review and make official",
  "promotion.testModel": "No model key is set: contradictions were checked by a test model, not a real one.",
  "promotion.outOfBudget": "The workspace is out of budget: some pages could not be checked.",
  "promotion.staleTitle": "The page changed",
  "promotion.stale":
    "Someone saved a newer version, or the official pages changed. Check what the page is now.",
  "promotion.checkAgain": "Check again",
  "promotion.unpublishedTitle": "The page has unpublished changes",
  "promotion.unpublished":
    "Only the published version is made official, and the changes in the shared draft would be lost. Publish or discard them, then check again.",
  "promotion.approved": "What becomes official",
  "promotion.limits": "Limits Business CI enforces",
  "promotion.noLimits": "None: Business CI reads only its text.",
  "promotion.clear": "Nothing blocks it",
  "promotion.clearBody": "No official page contradicts it and its links lead somewhere.",
  "promotion.resolve": "What to do",
  "promotion.cancel": "Cancel",
  "promotion.cancelHint": "Leave the page as it is. Nothing is written.",
  "promotion.override": "Make it official anyway",
  "promotion.overrideHint": "It becomes official with an exception, and your reason stays in its history.",
  "promotion.propose": "Propose fixes to the pages in conflict",
  "promotion.proposeHint": "Each page gets a proposal its editors accept or reject. This page stays a draft.",
  "promotion.reason": "Why it is official over the conflicts",
  "promotion.reasonHint": "Whoever reads the page's history sees it.",
  "promotion.fixFor": "Change to {title}",
  "promotion.oldStr": "Passage to replace ({n})",
  "promotion.oldStrHint": "Copied exactly from that page.",
  "promotion.newStr": "Replace with ({n})",
  "promotion.removeEdit": "Remove this change",
  "promotion.addEdit": "Add another change",
  "promotion.note": "Note for its editors",
  "promotion.confirm": "Make official",
  "promotion.confirmCancel": "Cancel the promotion",
  "promotion.confirmOverride": "Make official with an exception",
  "promotion.comparedVersion": "Official v{version}",
  "promotion.divergedConflict":
    "Conflict comes from official v{version}; proposals apply to current v{currentVersion}.",
  "promotion.openCurrentVersion": "Open current v{version}",
  "promotion.confirmPropose": {
    one: "Propose changes to {count} page",
    other: "Propose changes to {count} pages",
  },
  "promotion.promoted": "{title} is official",
  "promotion.promotedException": "{title} is official, with an exception",
  "promotion.proposed": {
    one: "Changes proposed to {count} page",
    other: "Changes proposed to {count} pages",
  },
  "promotion.cancelled": "Promotion cancelled. Nothing changed.",
  "promotion.newFindings": "The check found something new since. Look again before you choose.",
  "promotion.contradictions": "Pages it contradicts",
  "promotion.contradictionsCount": {
    one: "Contradicts {count} official page",
    other: "Contradicts {count} official pages",
  },
  "promotion.brokenLinks": "Broken links",
  "promotion.brokenLinksCount": {
    one: "{count} link leads nowhere",
    other: "{count} links lead nowhere",
  },
  "promotion.link.missing": "no such page",
  "promotion.link.trashed": "in the trash",
  "promotion.unchecked": {
    one: "{count} official page nearby could not be checked.",
    other: "{count} official pages nearby could not be checked.",
  },
  "promotion.faqBudgetOver":
    "The external FAQ package exceeds the desk prefix budget ({tokens} / {limit} tokens).",
  "promotion.faqBudgetOverSectors":
    "The external FAQ package exceeds the desk prefix budget ({tokens} / {limit} tokens; sectors: {sectors}).",
  "promotion.faqBudgetWarn":
    "The external FAQ package is close to the desk prefix budget ({tokens} / {limit} tokens).",
  "promotion.faqBudgetWarnSectors":
    "The external FAQ package is close to the desk prefix budget ({tokens} / {limit} tokens; sectors: {sectors}).",
  "promotion.impact": "What reads this page",
  "promotion.impactProcess": "The process {name}",
  "promotion.impactBase": "The Base {name}",
} as const;
