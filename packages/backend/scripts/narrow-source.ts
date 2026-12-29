/** Node keeps the server source in memory. One character above U+00FF makes it store all of them in two bytes. */
export function narrowSource(source: string) {
  if (/\\[\u0100-\uffff]|raw`[^`]*[\u0100-\uffff]/.test(source)) throw new Error('The server source cannot be narrowed safely');
  return source.replace(/[\u0100-\uffff]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
