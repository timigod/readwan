/** Bytes as an address, which a browser reads without asking anything else for them. */
export function dataURL(bytes: ArrayBuffer, type: string): string {
  const all = new Uint8Array(bytes);
  let text = '';
  for (let i = 0; i < all.length; i += 0x8000) text += String.fromCharCode(...all.subarray(i, i + 0x8000));
  return `data:${type};base64,${btoa(text)}`;
}
