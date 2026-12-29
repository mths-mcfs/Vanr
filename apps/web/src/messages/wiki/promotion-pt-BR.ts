export default {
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
