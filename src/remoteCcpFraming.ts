import { compressBlock } from './remoteCcpCompression';

/** FP-style block frame: 256 hex chars of data plus a 2-hex-char checksum. */
export function buildPlainFrame(block: Buffer): Buffer {
	const hex = block.toString('hex').toUpperCase() + toHex2(checksum(block));
	return Buffer.from(hex, 'ascii');
}

/**
 * CP-style block frame: a 4-hex-char length (the device reads its high
 * byte then low byte, matching putFile's length field ordering with
 * CG_SEND on the device), that many raw compressed bytes, then a
 * 2-hex-char checksum of the *unshifted* compressed bytes - checksummed
 * separately from (and before) decompression on the receiving end, same
 * reasoning as readCompressedBlock's.
 *
 * The payload bytes themselves substitute 127 for any real 0x00 byte
 * (compressBlock's own comment explains why 0x7F - the only true value
 * that would otherwise clash with 127 - never occurs, freeing it up for
 * this) rather than sending 0x00 as-is: RDBYT on the device
 * (remotccp.asm) reads a byte via BDOS function 6's polling convention,
 * where a genuine 0x00 is indistinguishable from "nothing received
 * yet" and gets silently treated as the latter, hanging forever on the
 * first real NUL byte in the stream (compressBlock's literal encoding
 * legitimately produces 0x00 for a '0' hex digit). A flat +1 shift
 * would dodge that but push 0x7F up to 0x80 - RunCPM's own console
 * input masks incoming bytes to 7 bits, corrupting anything with the
 * top bit set, so the fix has to stay within 1-127 rather than shift
 * the whole range up. The length and checksum fields stay ASCII hex,
 * which was already safe from both problems (hex digits are always in
 * 0x30-0x46).
 */
export function buildCompressedFrame(block: Buffer): Buffer {
	const hex = block.toString('hex').toUpperCase();
	const compressed = Buffer.from(compressBlock(hex));
	const lengthHex = compressed.length.toString(16).toUpperCase().padStart(4, '0');
	const checksumHex = toHex2(checksum(compressed));
	const wireBytes = Buffer.from(compressed.map(b => b === 0 ? 127 : b));
	return Buffer.concat([Buffer.from(lengthHex, 'ascii'), wireBytes, Buffer.from(checksumHex, 'ascii')]);
}

export function checksum(data: Buffer): number {
	let sum = 0;
	for (const byte of data) {
		sum = (sum + byte) & 0xff;
	}
	return sum;
}

function toHex2(byte: number): string {
	return byte.toString(16).toUpperCase().padStart(2, '0');
}

export function padTo128(data: Buffer): Buffer {
	const remainder = data.length % 128;
	if (remainder === 0) {
		return data;
	}
	const out = Buffer.alloc(data.length + (128 - remainder), 0x1a);
	data.copy(out, 0);
	return out;
}

/** Same trailing-padding strip as XModem.receive() - see getFile()'s comment. */
export function stripTrailingCtrlZ(data: Buffer): Buffer {
	let endIdx = data.length - 1;
	while (endIdx >= 0 && data[endIdx] === 0x1a) {
		endIdx--;
	}
	return data.subarray(0, endIdx + 1);
}
