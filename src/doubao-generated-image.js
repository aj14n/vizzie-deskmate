export const doubaoGeneratedImageOrigin = 'https://p5-flow-imagex-sign.byteimg.com';

export function doubaoGeneratedImageLinks(text) {
  const links = new Set();
  const lines = text.split('\n');
  let fence = '', offset = 0;
  for (const [index, line] of lines.entries()) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})([^\r]*)\r?$/);
    if (fence) {
      if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = '';
    } else if (marker) {
      fence = marker[1];
    } else if (!lines[index - 1]?.trim() && !lines[index + 1]?.trim()) {
      const image = line.match(/^( {0,3})\[Image\]\(([^\s()<>\\\x00-\x1f\x7f]+)\)[ \t]*\r?$/);
      // Require the literal HTTPS origin followed by a slash so the signed URL
      // can be used as issued without URL normalization or host matching rules.
      if (image?.[2].startsWith(doubaoGeneratedImageOrigin + '/')) links.add(offset + image[1].length);
    }
    offset += line.length + 1;
  }
  return links;
}
