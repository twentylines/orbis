export function isComposingInput(event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>) {
  // WebKit can dispatch the confirming key after compositionend.
  return event.isComposing || event.keyCode === 229;
}
