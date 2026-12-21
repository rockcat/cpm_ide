/**
 * Nibble-oriented LZ77-style compression for Remote CCP's 128-byte (256
 * hex-char) block transfers, used by RemoteCcpClient's putFile()/getFile()
 * once the device has negotiated support for it (V >= COMPRESSION_MIN_VERSION)
 * via the CP/CG commands - see remote/remotccp.asm's DO_CP/DO_CG for the
 * device-side counterpart, which works on the same nibble values directly
 * (no ASCII hex round trip needed there).
 *
 * Every output byte fits in 7 bits (matches use bit 6 as a marker, values
 * 0x44-0x7E; literals are bare nibble values 0-15) - deliberately, so a
 * compressed block's payload bytes can be sent raw over the wire without
 * needing their own hex encoding. Framing (telling a block's compressed
 * bytes apart from the link's own ACK/NAK/ETX/EOT) never depends on
 * scanning the payload itself for particular values - see remoteCcp.ts's
 * length-prefixed CP/CG framing instead. 0x7F itself never occurs (see
 * MAX_MATCH_LENGTH's comment) - remoteCcp.ts's wire framing uses that
 * spare value to stand in for a real 0x00 byte, which the device's
 * console-input polling can't otherwise tell apart from "nothing arrived
 * yet".
 */

// 62, not the 63 that would otherwise fit in the marker byte's low 6 bits -
// deliberately gives up the single length value (63) that would produce
// output byte 0x7F (MATCH_MARKER|63), so 0x7F never occurs anywhere in a
// compressed stream. remoteCcp.ts's wire framing needs exactly one spare
// value for that: true byte 0 can't be sent as-is (see its own comment on
// why), so it borrows the now-unused 0x7F instead of shifting the whole
// 0-127 range up to 1-128, which would just move the problem to whichever
// value became 128 (RunCPM's console input masks off bit 7, corrupting
// any wire byte >= 0x80).
const MAX_MATCH_LENGTH = 62;
const MAX_OFFSET = 255;      // fits in a match's 8 offset bits (6 low + 2 high)
const MIN_MATCH_LENGTH = 4;  // a shorter match wouldn't save space over the 3 bytes it costs
const MATCH_MARKER = 0x40;

/** Remote CCP version (from the V command) at which CP/CG become available. */
export const COMPRESSION_MIN_VERSION = 1.2;

/**
 * Compresses a block's uppercase hex-char representation (e.g.
 * `block.toString('hex').toUpperCase()`) into a byte stream, every byte
 * < 0x80. Never produces more bytes than the input had chars - a block
 * with no matches at all just comes out as one literal byte per input
 * char.
 */
export function compressBlock(hex: string): number[] {
	const stream: number[] = [];
	let cursor = 0;
	const length = hex.length;

	while (cursor < length) {
		let bestOffset = 0;
		let bestLength = 0;
		const startSearch = Math.max(0, cursor - MAX_OFFSET);

		for (let i = startSearch; i < cursor; i++) {
			let matchLength = 0;
			while (
				cursor + matchLength < length &&
				hex[i + matchLength] === hex[cursor + matchLength] &&
				matchLength < MAX_MATCH_LENGTH
			) {
				matchLength++;
			}
			if (matchLength > bestLength) {
				bestLength = matchLength;
				bestOffset = cursor - i;
			}
		}

		if (bestLength >= MIN_MATCH_LENGTH) {
			stream.push(MATCH_MARKER | bestLength);
			stream.push(bestOffset & 0x3f);
			stream.push((bestOffset >> 6) & 0x03);
			cursor += bestLength;
		} else {
			stream.push(parseInt(hex[cursor], 16));
			cursor++;
		}
	}
	return stream;
}

/**
 * Inverse of compressBlock() - reconstructs the original uppercase hex
 * string. Bounds-checked against a malformed stream (a match referencing
 * before the start of the block, or overrunning the 256-char block size)
 * rather than trusting it structurally - the caller's checksum only
 * proves the compressed bytes themselves arrived intact, not that they
 * decode to something sane (a device-side bug, not just line noise, could
 * still get this far). Returns '' on any such failure - the caller treats
 * a result whose length isn't exactly 256 as invalid.
 */
export function decompressBlock(stream: number[]): string {
	let hex = '';
	let i = 0;
	while (i < stream.length) {
		const b = stream[i];
		if (b & MATCH_MARKER) {
			if (i + 2 >= stream.length) {
				return '';
			}
			const matchLength = b & 0x3f;
			const offset = (stream[i + 1] & 0x3f) | ((stream[i + 2] & 0x03) << 6);
			const start = hex.length - offset;
			if (start < 0 || hex.length + matchLength > 256) {
				return '';
			}
			for (let k = 0; k < matchLength; k++) {
				hex += hex[start + k];
			}
			i += 3;
		} else {
			if (hex.length >= 256) {
				return '';
			}
			hex += b.toString(16).toUpperCase();
			i++;
		}
	}
	return hex;
}
