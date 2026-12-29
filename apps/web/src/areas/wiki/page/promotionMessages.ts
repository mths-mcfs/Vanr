export const promotionEn = {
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

export const promotionPt = {
  "promotion.title": "Tornar {title} oficial",
  "promotion.checking": "Conferindo a página com as páginas oficiais…",
  "promotion.checkFailed": "Não foi possível fazer a checagem",
  "promotion.checked": {
    one: "Versão {version} conferida com {count} página oficial.",
    other: "Versão {version} conferida com {count} páginas oficiais.",
  },
  "promotion.checkedSimulated": {
    one: "Checagem simulada da versão {version} ({count} página oficial próxima encontrada; contradições não avaliadas por modelo real).",
    other:
      "Checagem simulada da versão {version} ({count} páginas oficiais próximas encontradas; contradições não avaliadas por modelo real).",
  },
  "promotion.simulatedTitle": "Checagem simulada",
  "promotion.simulatedBody":
    "Os links e verificações determinísticas foram conferidos, mas as contradições não foram avaliadas por um modelo real porque nenhuma chave de modelo está configurada. Revise a página manualmente antes de torná-la oficial.",
  "promotion.simulatedBlockedBody":
    "Os links e verificações determinísticas foram conferidos, mas as contradições não foram avaliadas por um modelo real. Resolva os achados abaixo antes de prosseguir.",
  "promotion.confirmSimulated": "Confirmar revisão e tornar oficial",
  "promotion.testModel":
    "Não há chave de modelo: as contradições foram conferidas por um modelo de teste, não um de verdade.",
  "promotion.outOfBudget":
    "O espaço de trabalho estourou o orçamento: algumas páginas não puderam ser conferidas.",
  "promotion.staleTitle": "A página mudou",
  "promotion.stale":
    "Alguém salvou uma versão mais nova, ou as páginas oficiais mudaram. Confira como a página está agora.",
  "promotion.checkAgain": "Conferir de novo",
  "promotion.unpublishedTitle": "A página tem alterações não publicadas",
  "promotion.unpublished":
    "Só a versão publicada fica oficial, e as alterações do rascunho compartilhado se perderiam. Publique ou descarte essas alterações e confira de novo.",
  "promotion.approved": "O que fica oficial",
  "promotion.limits": "Limites que o Business CI aplica",
  "promotion.noLimits": "Nenhum: o Business CI lê só o texto.",
  "promotion.clear": "Nada impede",
  "promotion.clearBody": "Nenhuma página oficial a contradiz e os links dela levam a algum lugar.",
  "promotion.resolve": "O que fazer",
  "promotion.cancel": "Cancelar",
  "promotion.cancelHint": "Deixar a página como está. Nada é gravado.",
  "promotion.override": "Tornar oficial mesmo assim",
  "promotion.overrideHint": "Ela vira oficial com uma exceção, e o seu motivo fica no histórico dela.",
  "promotion.propose": "Propor correções às páginas em conflito",
  "promotion.proposeHint":
    "Cada página recebe uma proposta que quem a edita aceita ou recusa. Esta página continua rascunho.",
  "promotion.reason": "Por que ela é oficial apesar dos conflitos",
  "promotion.reasonHint": "Quem ler o histórico da página vai ver.",
  "promotion.fixFor": "Mudança em {title}",
  "promotion.oldStr": "Trecho a substituir ({n})",
  "promotion.oldStrHint": "Copiado exatamente daquela página.",
  "promotion.newStr": "Substituir por ({n})",
  "promotion.removeEdit": "Remover esta mudança",
  "promotion.addEdit": "Adicionar outra mudança",
  "promotion.note": "Nota para quem a edita",
  "promotion.confirm": "Tornar oficial",
  "promotion.confirmCancel": "Cancelar a promoção",
  "promotion.confirmOverride": "Tornar oficial com exceção",
  "promotion.comparedVersion": "Oficial v{version}",
  "promotion.divergedConflict":
    "O conflito veio da versão oficial v{version}; propostas são aplicadas à versão atual v{currentVersion}.",
  "promotion.openCurrentVersion": "Abrir versão atual v{version}",
  "promotion.confirmPropose": {
    one: "Propor mudanças a {count} página",
    other: "Propor mudanças a {count} páginas",
  },
  "promotion.promoted": "{title} é oficial",
  "promotion.promotedException": "{title} é oficial, com uma exceção",
  "promotion.proposed": {
    one: "Mudanças propostas a {count} página",
    other: "Mudanças propostas a {count} páginas",
  },
  "promotion.cancelled": "Promoção cancelada. Nada mudou.",
  "promotion.newFindings": "A checagem achou algo novo desde então. Olhe de novo antes de escolher.",
  "promotion.contradictions": "Páginas que ela contradiz",
  "promotion.contradictionsCount": {
    one: "Contradiz {count} página oficial",
    other: "Contradiz {count} páginas oficiais",
  },
  "promotion.brokenLinks": "Links quebrados",
  "promotion.brokenLinksCount": {
    one: "{count} link não leva a lugar nenhum",
    other: "{count} links não levam a lugar nenhum",
  },
  "promotion.link.missing": "página inexistente",
  "promotion.link.trashed": "na lixeira",
  "promotion.unchecked": {
    one: "{count} página oficial próxima não pôde ser conferida.",
    other: "{count} páginas oficiais próximas não puderam ser conferidas.",
  },
  "promotion.faqBudgetOver":
    "O pacote de FAQ externa ultrapassa o limite de prefixo do atendimento ({tokens} / {limit} tokens).",
  "promotion.faqBudgetOverSectors":
    "O pacote de FAQ externa ultrapassa o limite de prefixo do atendimento ({tokens} / {limit} tokens; setores: {sectors}).",
  "promotion.faqBudgetWarn":
    "O pacote de FAQ externa está perto do limite de prefixo do atendimento ({tokens} / {limit} tokens).",
  "promotion.faqBudgetWarnSectors":
    "O pacote de FAQ externa está perto do limite de prefixo do atendimento ({tokens} / {limit} tokens; setores: {sectors}).",
  "promotion.impact": "O que lê esta página",
  "promotion.impactProcess": "O processo {name}",
  "promotion.impactBase": "A Base {name}",
} as const;
