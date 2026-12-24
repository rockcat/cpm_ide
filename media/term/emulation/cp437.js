// Code page 437, the IBM PC character set: what CP/M-86 and other 8-bit
// software means by bytes 80h-FFh (accents, box drawing, blocks).
const HIGH_HALF =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒ' +
  'áíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀' +
  'αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

/** Maps a received byte (as a character 00h-FFh) to the character to display. */
export function toGlyph(ch) {
  const code = ch.charCodeAt(0);
  return code >= 0x80 && code <= 0xFF ? HIGH_HALF[code - 0x80] : ch;
}
