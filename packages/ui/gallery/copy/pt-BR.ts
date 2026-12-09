import type { Copy } from "./types.ts";

export const ptBR: Copy = {
  chrome: {
    kitName: "Kit de interface",
    pageNames: {
      components: "Componentes",
      states: "Estados",
    },
    themePicker: {
      label: "Tema",
      sage: "Sálvia",
      obsidian: "Obsidiana",
      followOs: "Sistema",
    },
    accentPicker: {
      label: "Cor de destaque",
      options: { default: "Tinta", violet: "Violeta", amber: "Âmbar", sage: "Verde" },
    },
    depthPicker: {
      label: "Profundidade",
      options: { default: "Relevo suave", flat: "Sem relevo", rich: "Relevo forte" },
    },
    grainPicker: { label: "Textura", options: { on: "Com textura", off: "Lisa" } },
    languagePicker: "Idioma",
    pageIntro:
      "Todas as peças com que as telas do Vanr são montadas, nos dois temas. Nada aqui conversa com um servidor.",
  },
  sectionHeads: {
    type: {
      title: "Tipografia",
      note: "Uma sans para o trabalho e os títulos, mono para ids e logs.",
    },
    buttons: {
      title: "Botões",
      note: "Uma ação principal por tela. Perigo é para o que não tem volta.",
    },
    fields: {
      title: "Campos",
      note: "Rótulo, dica e erro ficam ligados ao controle.",
    },
    choices: {
      title: "Escolhas",
      note: "Caixa de seleção, interruptor e opção única, cada um com o rótulo ao lado.",
    },
    overlays: {
      title: "Camadas",
      note: "Diálogos, menus, dicas e listas de seleção abrem por cima da página.",
    },
    tabs: {
      title: "Abas",
      note: "As setas do teclado passam de uma aba para a outra.",
    },
    feedback: {
      title: "Avisos",
      note: "Os avisos fixos ficam na página; as notificações vêm e vão.",
    },
    identity: {
      title: "Pessoas e agentes",
      note: "Pessoas são redondas. Agentes têm um rosto; sem aparência conhecida, levam uma runa desenhada a partir do id.",
    },
    faces: {
      title: "Rostos dos agentes",
      note: "Cada opção de uma aparência, trocada num mesmo rosto, nos tamanhos que o app desenha: 20, 28, 36 e 64 px.",
    },
    status: {
      title: "Situação do trabalho",
      note: "Cada situação tem um símbolo próprio, então a cor nunca é a única pista.",
    },
    sectors: {
      title: "Setores e decisões",
      note: "Selos de setor, cobertura de conhecimento, a escala de efeito, cartões de decisão e a chave de parada.",
    },
    surfaces: {
      title: "Superfícies",
      note: "Os quatro planos, com textura só na mesa e no cromo, depois cartões, painéis e linhas de lista.",
    },
    blocks: {
      title: "Blocos",
      note: "A linguagem de blocos com que toda tela é feita: grupos de linhas, a linha de identidade, chaves, o medidor e as ações de um grupo, na folha clara e na escura.",
    },
    loading: {
      title: "Carregando",
      note: "Um indicador giratório para ações, esqueletos para o conteúdo que está chegando.",
    },
    empty: {
      title: "Estado vazio",
      note: "Uma tela vazia diz o que entra ali e como adicionar.",
    },
  },
  typeSpecimen: {
    headline: "Planejamento trimestral",
    paragraph:
      "O Scout redigiu as notas de versão a partir dos pull requests mesclados e está esperando a sua revisão.",
    logLine: "09:14:02  run_01JD8Q2W4X  saída 0 em 2,4 s",
  },
  buttonLabels: {
    sendMessage: "Enviar",
    saveEdits: "Salvar alterações",
    cancel: "Cancelar",
    archiveThread: "Arquivar",
    deleteRoutine: "Excluir rotina",
    retryRun: "Tentar de novo",
    approveRequest: "Aprovar",
    createTask: "Nova tarefa",
    overflowMenuName: "Mais ações",
    searchIconName: "Buscar",
  },
  agentForm: {
    nameLabel: "Nome do agente",
    nameExample: "ex.: Batedor de versões",
    nameShownInChat: "Aparece no chat ao lado do sigilo do agente.",
    promptLabel: "Instruções",
    promptExample: "O que este agente deve fazer?",
    promptMissing: "Adicione pelo menos uma instrução antes de salvar.",
    modelPickerLabel: "Modelo",
    modelPrompt: "Escolha um modelo",
    idLabel: "Id do agente",
    requiredMark: "obrigatório",
    digestChannelLabel: "Para onde deve ir o resumo semanal das tarefas concluídas pela equipe",
    digestChannelGone:
      "Este canal não existe mais ou você perdeu o acesso a ele. Escolha outro canal da lista ou peça acesso ao responsável.",
  },
  agentSettings: {
    notifyWhenDone: "Me avise quando terminar",
    notifyWhenDoneHelp: "Envia uma mensagem na conversa.",
    approveEditsAlone: "Aprovar edições de arquivo automaticamente",
    approveEditsAloneHelp: "Comandos de terminal continuam pedindo antes.",
    runCadence: "Agenda de execução",
    everyHourOption: "A cada hora",
    everyMorningOption: "Todo dia às 9h",
    byHandOption: "Só quando iniciada manualmente",
    shelvedRoutinesOption: "Rotinas arquivadas",
  },
  renameDialog: {
    trigger: "Renomear agente",
    heading: "Renomear agente",
    explanation: "O novo nome aparece em todo lugar onde o agente aparece.",
    closeButton: "Fechar",
  },
  deleteDialog: {
    trigger: "Excluir rotina",
    question: "Excluir a rotina “Resumo semanal”?",
    consequence: "O histórico de execuções vai junto. Não dá para desfazer.",
    confirmButton: "Excluir rotina",
  },
  threadMenu: {
    trigger: "Ações da conversa",
    groupName: "Conversa",
    renameThread: "Renomear",
    duplicateThread: "Duplicar",
    pinThread: "Fixar na barra lateral",
    deleteThread: "Excluir conversa",
    rightClickTarget: "Clique com o botão direito nesta mensagem para ver o menu",
    openEveryOverlay: "Abrir todas as camadas de uma vez",
  },
  copyIdTooltip: {
    buttonName: "Copiar id da execução",
    hint: "Copia run_01JD8Q2W4X",
  },
  workspaceTabs: {
    labels: {
      chat: "Chat",
      tasks: "Tarefas",
      schedules: "Rotinas",
      knowledgeBase: "Wiki",
    },
    panels: {
      chat: "Conversas com pessoas e agentes.",
      tasks: "Trabalho atribuído a você ou a um agente.",
      schedules: "Trabalhos que rodam numa agenda.",
      knowledgeBase: "Páginas que o espaço de trabalho inteiro pode editar.",
    },
  },
  notifications: {
    regionName: "Notificações",
    dismissButton: "Dispensar",
    showPrefix: "Mostrar",
    queueFour: "Enfileirar quatro",
    undoButton: "Desfazer",
    undoExplanation: "Desfazer o arquivamento da conversa",
    samples: {
      info: {
        title: "O Scout pegou a tarefa",
        description: "Costuma levar alguns minutos.",
      },
      success: {
        title: "Alterações salvas",
        description: "Todo mundo no espaço de trabalho já vê o novo nome.",
      },
      warning: {
        title: "O Ledger está esperando aprovação",
        description: "Ele quer rodar um comando no terminal.",
      },
      danger: {
        title: "A execução falhou",
        description: "O conector respondeu 401. Reconecte e tente de novo.",
      },
    },
  },
  noticeSamples: {
    info: {
      title: "Os agentes podem ler esta página",
      body: "Tudo o que for escrito aqui fica disponível para todos os agentes do espaço de trabalho.",
    },
    success: {
      title: "Conector pronto",
      body: "O GitHub está conectado. As issues novas aparecem em Tarefas.",
    },
    warning: {
      title: "O armazenamento está quase cheio",
      body: "Os arquivos ocupam 9,2 de 10 GB. Novos envios param quando o espaço acabar.",
    },
    decision: {
      title: "Precisa de aprovação",
      body: "O Ledger quer apagar 14 arquivos em /relatorios. Confira a lista antes.",
    },
    danger: {
      title: "Rotina interrompida",
      body: "Três execuções seguidas falharam. Corrija as credenciais e retome a rotina.",
    },
  },
  statusLabels: {
    running: "Rodando",
    "awaiting-approval": "Precisa de aprovação",
    "awaiting-reply": "Esperando resposta",
    failed: "Falhou",
    done: "Concluído",
    paused: "Pausado",
  },
  filterTags: {
    designTopic: "Design",
    highPriority: "Urgente",
    assignedToMe: "Atribuídas a mim",
    removeButtonName: (label) => `Remover ${label}`,
    longCustomerTopic: "Integração e migração de clientes corporativos",
  },
  surfaceSamples: {
    planeNames: { desk: "Mesa", chrome: "Coluna da lista", sheet: "Folha", float: "Painel flutuante" },
    digestName: "Resumo semanal",
    digestCadence: "Roda toda segunda às 9h e publica em #equipe.",
    runLogHeading: "Log da execução",
    taskTitles: [
      "Redigir notas de versão",
      "Fazer a triagem das issues novas",
      "Conciliar as faturas do mês",
    ],
  },
  emptyRoutines: {
    heading: "Nenhuma rotina ainda",
    explanation: "Rotinas rodam um agente numa agenda, como um resumo diário das tarefas em aberto.",
    createButton: "Nova rotina",
  },
  faceParts: {
    body: "Corpo",
    color: "Cor do fundo",
    eyes: "Olhos",
    ink: "Tinta",
  },
  followCaption: "Olhos que seguem o cursor.",
  initialsCaption: "Iniciais no lugar do corpo.",
  frameParts: {
    workingName: (agent) => `${agent}, trabalhando`,
    workingCaption: "Olhos em movimento ou quadro aceso: um agente no meio de uma execução.",
    failedHeading: "Não foi possível carregar os agentes",
    failedExplanation: "Não foi possível falar com o Vanr. Confira sua conexão e tente de novo.",
    retryButton: "Tentar de novo",
    bannerText: "Conexão perdida. Reconectando.",
    bannerButton: "Reconectar agora",
    drawerTrigger: "Abrir navegação",
    floatingDrawerTrigger: "Abrir painel flutuante",
    drawerName: "Navegação do espaço de trabalho",
    drawerLinks: ["Início", "Caixa de entrada", "Aprovações", "Conversas"],
    themeTrigger: "Tema",
    themeChoices: { system: "Igual ao do sistema", light: "Claro", dark: "Escuro" },
  },
  sectorSamples: {
    names: {
      teal: "Atendimento",
      cobalt: "Financeiro",
      amber: "Comercial",
      rose: "Marketing",
      violet: "Jurídico",
      moss: "Operações",
      clay: "Compras",
      ink: "Pessoas",
    },
    pausedLabel: "Pausado",
    coverageLabel: "Cobertura de conhecimento, últimos 7 dias",
    coverageLegend: {
      auto: "Resolvido sozinho",
      blocked: "Barrado por uma regra",
      gap: "Lacuna de conhecimento",
    },
    effectLabel: "Efeito",
    effectMeanings: {
      K0: "Só lê",
      K1: "Muda algo aqui, dá para desfazer",
      K2: "Age fora do espaço de trabalho",
      K3: "Não dá para desfazer",
    },
    decision: {
      kind: "Lacuna de conhecimento",
      title: "Um cliente pode receber reembolso depois de 30 dias?",
      body: "Nenhuma regra da wiki do Financeiro cobre reembolso fora do prazo. Decida só este caso ou salve a sua resposta como regra.",
      decideButton: "Decidir",
      deferButton: "Perguntar ao Financeiro",
      approvalKind: "Aprovação",
      approvalTitle: "Enviar o pagamento de março a 14 fornecedores",
      approveButton: "Aprovar",
    },
    killSwitch: {
      label: "Financeiro",
      running: "Rodando",
      paused: "Pausado: nada roda até você retomar",
      lockedLabel: "Compras",
    },
  },
  blockSamples: {
    sheetNames: { light: "Folha clara", dark: "Folha escura" },
    sector: {
      name: "Financeiro",
      mandate: "Contas a pagar, faturamento e fechamento do mês.",
      running: "Em operação",
      budgetTitle: "Orçamento de dezembro",
      budgetSpent: "US$ 38",
      budgetOf: "de US$ 120",
      budgetSpoken: "US$ 38 de US$ 120",
      peopleTitle: "Pessoas",
    },
    processes: {
      label: "Processos",
      rows: [
        { title: "Fechamento mensal", detail: "Todo dia 1º", status: "rodou ontem" },
        {
          title: "Envio de faturas",
          detail: "Quando uma fatura é aprovada",
          status: "espera você",
          waits: true,
        },
        { title: "Conciliação bancária", detail: "Toda segunda-feira", status: "rodou há 2 dias" },
        { title: "Reembolso de despesas", detail: "Ainda não publicado", status: "rascunho" },
      ],
    },
    decision: {
      title: "Pagar R$ 4.280,00 à Gráfica Aurora",
      context: "Financeiro, no processo Envio de faturas",
      due: "vence hoje",
      facts: [
        { key: "Fatura", value: "Nº 1182, de 2 de dezembro" },
        { key: "Por que parou", value: "Acima do limite de R$ 3.000 do processo" },
      ],
      decline: "Recusar",
      approve: "Aprovar pagamento",
    },
    agent: {
      name: "Scout",
      description: "Agente principal. Conversa com você, monta os setores e despacha o trabalho.",
      facts: [
        { key: "Modelo", value: "Claude Opus 5.5" },
        { key: "Instruções", value: "Editadas há 3 dias" },
      ],
    },
    settings: {
      label: "O Scout pode, sem pedir sua decisão",
      rows: [
        { title: "Criar e reorganizar setores", on: true },
        { title: "Publicar processos novos", on: false },
        { title: "Passar do orçamento de um setor", on: false },
      ],
    },
    composer: { label: "Responder ao Scout", placeholder: "Responder ao Scout" },
  },
  loadingSample: {
    threadsLoading: "Carregando conversas",
  },
  stateMatrix: {
    columnNames: {
      default: "Padrão",
      hover: "Sob o cursor",
      focus: "Foco",
      active: "Pressionado",
      disabled: "Desabilitado",
      loading: "Carregando",
      error: "Erro",
    },
    notApplicable: "n/a",
    longTextHeading: "Texto longo",
    longSampleText:
      "Responsabilidades, configurações e acompanhamento das notificações automáticas de reconciliação intercompanhias",
  },
};
