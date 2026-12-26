import { saveFile } from '@/lib/save-file';

export function downloadLog(filename: string, text: string) {
  if (text) saveFile(filename, new Blob([text], { type: 'text/plain;charset=utf-8' }));
}
