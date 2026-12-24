// Example copy for the gallery, grouped by the gallery section that shows it. Keys name what the
// text illustrates. The pt-BR strings run longer on purpose: they are the stress test for
// wrapping and truncation.
import type { EffectClass } from "@vanr/contract";
import type { CalloutTone, CoverageKind, SectorTone, Tone, WorkStatus } from "@vanr/ui";

export type Locale = "en" | "pt-BR";

export type SectionId =
  | "type"
  | "buttons"
  | "fields"
  | "choices"
  | "overlays"
  | "tabs"
  | "feedback"
  | "identity"
  | "faces"
  | "status"
  | "sectors"
  | "surfaces"
  | "glass"
  | "blocks"
  | "loading"
  | "empty";

export type WorkspaceTab = "chat" | "tasks" | "schedules" | "knowledgeBase";

export type MatrixColumn = "default" | "hover" | "focus" | "active" | "disabled" | "loading" | "error";

/** A sample notice: the toast samples are passed straight to useToast().push. */
type Sample = { title: string; description: string };

export type Copy = {
  /** The gallery's own header and page names. */
  chrome: {
    kitName: string;
    pageNames: { components: string; states: string };
    themePicker: { label: string; sage: string; obsidian: string; followOs: string };
    accentPicker: { label: string; options: Record<"default" | "violet" | "amber" | "sage", string> };
    depthPicker: { label: string; options: Record<"default" | "flat" | "rich", string> };
    grainPicker: { label: string; options: Record<"on" | "off", string> };
    languagePicker: string;
    pageIntro: string;
  };
  sectionHeads: Record<SectionId, { title: string; note: string }>;
  /** Type section. */
  typeSpecimen: { headline: string; paragraph: string; logLine: string };
  /** Buttons section, also reused as dialog and state-matrix actions. */
  buttonLabels: {
    sendMessage: string;
    saveEdits: string;
    cancel: string;
    archiveThread: string;
    deleteRoutine: string;
    retryRun: string;
    approveRequest: string;
    createTask: string;
    overflowMenuName: string;
    searchIconName: string;
  };
  /** Fields section: an agent's settings form. */
  agentForm: {
    nameLabel: string;
    nameExample: string;
    nameShownInChat: string;
    promptLabel: string;
    promptExample: string;
    promptMissing: string;
    modelPickerLabel: string;
    modelPrompt: string;
    idLabel: string;
    requiredMark: string;
    digestChannelLabel: string;
    digestChannelGone: string;
  };
  /** Choices section: toggles and the run cadence of an agent. */
  agentSettings: {
    notifyWhenDone: string;
    notifyWhenDoneHelp: string;
    approveEditsAlone: string;
    approveEditsAloneHelp: string;
    runCadence: string;
    everyHourOption: string;
    everyMorningOption: string;
    byHandOption: string;
    shelvedRoutinesOption: string;
  };
  /** Overlays section. */
  renameDialog: { trigger: string; heading: string; explanation: string; closeButton: string };
  deleteDialog: { trigger: string; question: string; consequence: string; confirmButton: string };
  threadMenu: {
    trigger: string;
    groupName: string;
    renameThread: string;
    duplicateThread: string;
    pinThread: string;
    deleteThread: string;
    rightClickTarget: string;
    openEveryOverlay: string;
  };
  copyIdTooltip: { buttonName: string; hint: string };
  popoverSample: { trigger: string; heading: string; body: string; closeButton: string };
  floatingPanelSample: { trigger: string; label: string; heading: string; body: string; closeButton: string };
  /** Tabs section. */
  workspaceTabs: { labels: Record<WorkspaceTab, string>; panels: Record<WorkspaceTab, string> };
  /** Feedback section. */
  notifications: {
    regionName: string;
    dismissButton: string;
    showPrefix: string;
    queueFour: string;
    undoButton: string;
    undoExplanation: string;
    samples: Record<Tone, Sample>;
  };
  noticeSamples: Record<CalloutTone, { title: string; body: string }>;
  /** Work status section. */
  statusLabels: Record<WorkStatus, string>;
  filterTags: {
    designTopic: string;
    highPriority: string;
    assignedToMe: string;
    removeButtonName: (tag: string) => string;
    longCustomerTopic: string;
  };
  /** Sectors section: what the sector hub and the decision queue are built from. */
  sectorSamples: {
    names: Record<SectorTone, string>;
    pausedLabel: string;
    coverageLabel: string;
    coverageLegend: Record<CoverageKind, string>;
    coverageKindsHeading: string;
    effectLabel: string;
    effectMeanings: Record<EffectClass, string>;
    decision: {
      kind: string;
      title: string;
      body: string;
      decideButton: string;
      deferButton: string;
      approvalKind: string;
      approvalTitle: string;
      approveButton: string;
    };
    killSwitch: { label: string; running: string; paused: string; lockedLabel: string };
  };
  /** Surfaces section. */
  surfaceSamples: {
    planeNames: Record<"desk" | "chrome" | "sheet" | "float", string>;
    digestName: string;
    digestCadence: string;
    runLogHeading: string;
    taskTitles: string[];
  };
  /** Empty state section. */
  emptyRoutines: { heading: string; explanation: string; createButton: string };
  /** Faces section: the name of each part of a look, and what the rows under them show. */
  faceParts: Record<"body" | "color" | "eyes" | "ink", string>;
  providerCaption: string;
  followCaption: string;
  initialsCaption: string;
  /** The parts the app frame is built from: working sigil, failed view, banner, drawer, choice menu. */
  frameParts: {
    workingName: (agent: string) => string;
    workingCaption: string;
    failedHeading: string;
    failedExplanation: string;
    retryButton: string;
    bannerText: string;
    bannerButton: string;
    drawerTrigger: string;
    floatingDrawerTrigger: string;
    drawerName: string;
    drawerCloseButton: string;
    drawerLinks: string[];
    themeTrigger: string;
    themeChoices: { system: string; light: string; dark: string };
  };
  /** Blocks section: the main blocks of the approved screens, on the light and the dark sheet. */
  blockSamples: {
    sheetNames: { light: string; dark: string };
    sector: {
      name: string;
      mandate: string;
      running: string;
      budgetTitle: string;
      budgetSpent: string;
      budgetOf: string;
      budgetSpoken: string;
      peopleTitle: string;
    };
    processes: {
      label: string;
      rows: Array<{ title: string; detail: string; status: string; waits?: boolean }>;
    };
    decision: {
      title: string;
      context: string;
      due: string;
      facts: Array<{ key: string; value: string }>;
      decline: string;
      approve: string;
    };
    agent: { name: string; description: string; facts: Array<{ key: string; value: string }> };
    settings: { label: string; rows: Array<{ title: string; on: boolean }> };
    composer: { heading: string; label: string; placeholder: string };
  };
  /** Loading section. */
  loadingSample: { threadsLoading: string; tickerLine: string };
  /** Glass section: WebGL2 surfaces and sliding lens with CSS fallback. */
  glassSamples: {
    clearLabel: string;
    tintedLabel: string;
    fallbackNote: string;
    lensLabel: string;
    lensOptions: Record<"day" | "week" | "month", string>;
  };
  /** States page. */
  stateMatrix: {
    columnNames: Record<MatrixColumn, string>;
    notApplicable: string;
    longTextHeading: string;
    longSampleText: string;
  };
};
