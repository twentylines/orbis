import { ToolError } from '../agent-access/agent-input';
import { AppDisk } from './assistant-disk-files';
import { collect } from './assistant-archive';
import { privateKey, unsafePath } from './assistant-safe-path';

const limit = 1024 * 1024;

export async function appFile(root: string, app: string, path: string, tool: string, signal: AbortSignal, text?: string) {
  const disk = new AppDisk(root, app, signal);
  try {
    if (tool === 'list_app_files') {
      const rows = await disk.list(path);
      return { files: rows.slice(0, 500).map(({ name, folder }) => ({ name, folder })), cut: rows.length > 500 };
    }
    if (tool === 'read_app_file') {
      const bytes = await collect(disk.read(path), limit);
      const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      if (bytes.includes(0) || privateKey.test(value)) throw unsafePath();
      return { path, text: value };
    }
    if (text === undefined || Buffer.byteLength(text) > limit || text.includes('\0')) throw new ToolError('Write up to 1 MiB of text.');
    const bytes = Buffer.from(text);
    return await disk.save(
      path,
      (async function* () {
        yield bytes;
      })(),
      true,
    );
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw unsafePath();
  }
}
