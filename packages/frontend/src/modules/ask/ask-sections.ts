/** The parts of Ask Orbis in a window, which a theme can place one by one. */
export const askSections = [
  { id: 'conversation', label: 'Conversation' },
  { id: 'question', label: 'Question' },
  { id: 'model', label: 'Model' },
  { id: 'effort', label: 'Effort' },
  { id: 'history', label: 'Earlier questions' },
] as const;
