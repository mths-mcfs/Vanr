// Re-exports the shared Excalidraw parser, security sanitizer, serializer, and element reconciler
// from `@vanr/engine/wiki/whiteboard` so client and server enforce identical bounds and merge semantics.
export {
  createEmptyExcalidraw,
  EXCALIDRAW_MAX_BYTES,
  EXCALIDRAW_MAX_DEPTH,
  EXCALIDRAW_MAX_ELEMENTS,
  EXCALIDRAW_MAX_FILES,
  ExcalidrawAppStateSchema,
  ExcalidrawDocumentSchema,
  ExcalidrawElementSchema,
  ExcalidrawFileEntrySchema,
  type ExcalidrawParseResult,
  parseExcalidraw,
  reconcileExcalidrawDocuments,
  type SafeExcalidrawAppState,
  type SafeExcalidrawDocument,
  type SafeExcalidrawElement,
  type SafeExcalidrawFile,
  sanitizeWhiteboardUrl,
  serializeExcalidraw,
} from "@vanr/engine/wiki/whiteboard";
