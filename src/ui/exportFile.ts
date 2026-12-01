// Save or share a file the app made (guide STL, later the PDF). On the tablet
// this goes through our own Android plugin (FileExport: the system "save to"
// picker or the share sheet; no storage permission needed). In a browser it
// falls back to a download link.
interface NativeExport {
  save(o: { name: string; mime: string; data: string }): Promise<{ uri?: string }>;
  share(o: { name: string; mime: string; data: string }): Promise<void>;
}
type CapWindow = { Capacitor?: { isNativePlatform?(): boolean; registerPlugin?(n: string): unknown; Plugins?: Record<string, unknown> } };

function native(): NativeExport | null {
  const cap = (window as unknown as CapWindow).Capacitor;
  if (!cap?.isNativePlatform?.()) return null;
  return ((cap.Plugins?.FileExport as NativeExport | undefined) ?? (cap.registerPlugin?.('FileExport') as NativeExport | undefined)) ?? null;
}

function base64(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Returns a short line for the user about where the file went. */
export async function exportFile(name: string, mime: string, data: ArrayBuffer, how: 'save' | 'share'): Promise<string> {
  const n = native();
  if (n) {
    const payload = { name, mime, data: base64(data) };
    if (how === 'share') { await n.share(payload); return `${name} sent to the share menu.`; }
    await n.save(payload);
    return `${name} saved.`;
  }
  const url = URL.createObjectURL(new Blob([data], { type: mime }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.style.display = 'none';
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return `${name} downloaded.`;
}
