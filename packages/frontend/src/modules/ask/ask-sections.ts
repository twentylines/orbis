/** The parts of the assistant in a window, which a theme can place one by one. */
export const askSections = [
  { id: 'conversation', label: 'Conversation' },
  { id: 'question', label: 'Question' },
  { id: 'model', label: 'Model' },
  { id: 'effort', label: 'Effort' },
  { id: 'history', label: 'Earlier questions' },
] as const;
/** The parts of the search in a window. */
export const searchSections = [
  { id: 'question', label: 'Words' },
  { id: 'results', label: 'Results' },
] as const;
