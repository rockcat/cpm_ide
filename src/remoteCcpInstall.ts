import * as fs from 'fs';
import * as path from 'path';
import type { SerialTerminal } from './serialTerminal';
import { REMOTE_CCP_FILENAME } from './remoteCcpNames';
import { remoteCcpHomeDrive } from './deviceType';
import { toIntelHex } from './intelHex';
import { SerialSession, sendFiles } from './slide-ts';

/**
 * The five ways REMOTCCP.COM can be installed onto the device, each a
 * `canInstallXxx`/`installXxx` pair - see remoteCcpBootstrap.ts's
 * bootstrapRemoteCcp(), which tries them in order. Deliberately standalone
 * (no dependency on remoteCcpBootstrap.ts, which imports these instead) so
 * the two files don't end up importing each other.
 */

/** LOAD.COM and PIP.COM must both already be on A: for the Intel HEX install path. */
export async function canInstallRemoteCcpViaHex(terminal: SerialTerminal): Promise<boolean> {
	return await terminal.hasFileOnDrive('A', 'LOAD.COM') && await terminal.hasFileOnDrive('A', 'PIP.COM');
}

/**
 * Installs REMOTCCP.COM onto A: via Intel HEX instead of raw binary:
 * binary -> Intel HEX text -> PIP (text mode, checksummed per line) ->
 * LOAD -> .COM. Requires canInstallRemoteCcpViaHex() to have already
 * confirmed LOAD.COM/PIP.COM are present. Must be called from within
 * withExclusiveAccess.
 */
export async function installRemoteCcpViaHex(terminal: SerialTerminal): Promise<boolean> {
	const comPath = terminal.context.asAbsolutePath(path.join('remote', 'remotccp.com'));
	let fileContent: Buffer;
	try {
		fileContent = fs.readFileSync(comPath);
	} catch (error) {
		terminal.fireActivity(`Remote CCP install failed: couldn't read bundled ${REMOTE_CCP_FILENAME}`);
		return false;
	}

	const hexFileName = 'REMOTCCP.HEX';
	const hexLines = toIntelHex(fileContent).split('\r\n').filter(Boolean);
	const home = remoteCcpHomeDrive();

	// PIP.COM/LOAD.COM are looked up on A: (canInstallRemoteCcpViaHex) -
	// current drive stays A: throughout so the CCP can find them; the
	// destination drive (A: normally, C: for microBeast) is qualified
	// explicitly in each command below instead.
	await terminal.selectDrive('A');

	// One whole-file PIP transfer reliably ends with this hardware
	// replaying the entire thing back as fake keystrokes once PIP hands
	// control back to the CCP (garbled "?" unknown-command errors) -
	// seemingly some shared type-ahead buffer the BIOS's raw byte-input
	// routine feeds regardless of whether PIP or the CCP is the logical
	// reader. Sending one Intel HEX record (a single short line) per PIP
	// invocation keeps each RDR: session tiny: record 0 creates
	// hexFileName fresh, every record after that appends to it with
	// PIP's [A] parameter - no multi-source concatenation (tried first,
	// but this PIP silently produced an empty file instead of erroring,
	// so the presence-only check kept passing while every record was
	// quietly discarded - not caught until the very end).
	let bytesSoFar = 0;
	for (let i = 0; i < hexLines.length; i++) {
		const line = hexLines[i] + '\r\n';
		terminal.fireActivity(`Sending Intel HEX record ${i + 1}/${hexLines.length}${i > 0 ? ' (append)' : ''}…`);
		if (!await pipReceiveLine(terminal, home, hexFileName, line, i > 0)) {
			terminal.fireActivity(`Record ${i + 1}/${hexLines.length} transfer could not be verified - leaving ${hexFileName} in place for inspection`);
			return false;
		}

		bytesSoFar += line.length;
		// Verify at record 1 (confirms plain create works) and again at
		// record 3 (confirms [A] append is actually accumulating, not
		// silently overwriting) - three ~45-byte records is enough to
		// cross the 128-byte record boundary, so a broken append (each
		// call landing 1 record regardless) reads differently from a
		// working one (2 records by then). Checking only at record 1
		// wouldn't catch that: one or two small records both still fit
		// in a single 128-byte record, so a no-op append would look
		// identical to a working one until enough data piles up. Not
		// checked on every record - fast, just enough to fail within a
		// few seconds instead of after sending everything (as happened
		// with multi-source concatenation). The full transfer still
		// gets one thorough check below.
		if (i === 0 || i === 2) {
			const expectedSoFar = Math.ceil(bytesSoFar / 128);
			if (!await waitForExpectedFileSize(terminal, home, hexFileName, expectedSoFar, 3, 400)) {
				terminal.fireActivity(
					`${hexFileName} didn't grow as expected after record ${i + 1} - ` +
					`PIP's [A] append may not be supported on this device - leaving it in place for inspection`
				);
				return false;
			}
		}
	}

	// A DIR match right after the transfer's prompt reappears isn't solid
	// proof the file is genuinely done landing on disk (see LOAD's error
	// below, which this hardware has been seen to hit despite exactly
	// that check passing moments earlier) - confirm its actual size
	// against what was sent before trusting it enough to hand to LOAD.
	const expectedRecords = Math.ceil(bytesSoFar / 128);
	if (!await waitForExpectedFileSize(terminal, home, hexFileName, expectedRecords)) {
		terminal.fireActivity(`${hexFileName} transfer could not be verified - leaving it in place for inspection`);
		return false;
	}

	return await runLoadForRemoteCcp(terminal, hexFileName, 'via Intel HEX');
}

/**
 * Runs `LOAD REMOTCCP` to convert an already-verified REMOTCCP.HEX into
 * REMOTCCP.COM. Checks LOAD's own response for an error rather than
 * trusting a bare "DIR shows the name" check afterward - on at least one
 * BIOS, LOAD creates/truncates its output .COM before it even tries to
 * open the source .HEX, so a failed conversion still leaves an empty
 * REMOTCCP.COM behind that a presence-only check can't tell apart from a
 * real install (this is exactly what produced garbled Remote CCP output
 * and LOAD's own error resurfacing when REMOTCCP was run by hand
 * afterward - CCP jumping into a near-empty .COM ends up executing
 * whatever LOAD.COM itself left behind in memory). Not erasing
 * REMOTCCP.HEX here, even on success - temporary, so a device that
 * misbehaves can still be inspected by hand afterward; re-add cleanup
 * once this hardware's RDR: quirks are actually sorted out. Must be
 * called from within withExclusiveAccess. Shared by both the Intel HEX
 * (via PIP) and ED install paths below.
 */
export async function runLoadForRemoteCcp(terminal: SerialTerminal, hexFileName: string, via: string): Promise<boolean> {
	const home = remoteCcpHomeDrive();
	terminal.fireActivity(`Converting ${hexFileName} to ${REMOTE_CCP_FILENAME} with LOAD…`);
	const loadStart = terminal.inputBuffer.length;
	terminal.writeRaw(`LOAD ${home}:REMOTCCP\r`);
	await terminal.waitForPrompt(loadStart, 15000);
	await terminal.waitForIdle(500, 5000);

	const loadResponse = terminal.inputBuffer.slice(loadStart);
	if (/error/i.test(loadResponse)) {
		terminal.fireActivity(`LOAD reported an error converting ${hexFileName}: ${loadResponse.trim()} - leaving it in place for inspection`);
		return false;
	}

	const installed = await terminal.hasFileOnDrive(home, REMOTE_CCP_FILENAME);
	terminal.fireActivity(installed
		? `${REMOTE_CCP_FILENAME} installed on ${home}: ${via}`
		: `LOAD did not produce ${REMOTE_CCP_FILENAME}`);
	return installed;
}

/**
 * Receives `line` into `fileName` on `drive` via a single short PIP/RDR:
 * session - a fresh file (`append` false, PIP's F_DELETE+F_MAKE) or
 * appended onto an existing one (`append` true, PIP's `[A]` parameter).
 * Used one Intel HEX record at a time by installRemoteCcpViaHex rather
 * than one PIP call for the whole file - see that method's comment for
 * why. Must be called from within withExclusiveAccess.
 */
async function pipReceiveLine(terminal: SerialTerminal, drive: string, fileName: string, line: string, append: boolean): Promise<boolean> {
	terminal.writeRaw(`PIP ${drive}:${fileName}=RDR:${append ? '[A]' : ''}\r`);
	// Give the CCP a moment to load and launch PIP before streaming.
	await new Promise(resolve => setTimeout(resolve, 300));

	const start = terminal.inputBuffer.length;
	terminal.writeRaw(line);
	terminal.writeRaw(Buffer.from([0x1a]));

	const sent = await terminal.waitForPrompt(start, 10000);
	// Even a single small record has shown some trailing echo/replay on
	// this hardware - settle before trusting it's actually done, just
	// with a far smaller budget than the whole-file transfer needed
	// (see installRemoteCcpViaHex), since there's far less to replay.
	await terminal.waitForIdle(500, 8000);
	return sent && await terminal.hasFileOnDrive(drive, fileName);
}

/**
 * Confirms `fileName` on `drive` has actually reached `expectedRecords`
 * 128-byte records, retrying for a few seconds rather than trusting a
 * single check right after the transfer's prompt reappears (see the
 * caller for why that alone isn't solid proof on this hardware).
 *
 * Uses STAT.COM's exact "Recs" column when it's present - the CP/M 2.2
 * standard STAT report format ("Recs  Bytes  Ext Acc" with Recs as the
 * leftmost, exact-count field) is stable enough across DR-derived
 * implementations to parse safely. Without STAT.COM, falls back to
 * requiring the plain DIR-based presence check (hasFileOnDrive) to
 * succeed twice in a row - not an exact size, but still meaningfully
 * more than a single point-in-time check.
 */
async function waitForExpectedFileSize(
	terminal: SerialTerminal, drive: string, fileName: string, expectedRecords: number, attempts = 6, delayMs = 500
): Promise<boolean> {
	const haveStat = await terminal.hasFileOnDrive(drive, 'STAT.COM');
	let lastSeen = false;

	for (let i = 0; i < attempts; i++) {
		if (haveStat) {
			await terminal.selectDrive(drive);
			const start = terminal.inputBuffer.length;
			terminal.writeRaw(`STAT ${drive}:${fileName}\r`);
			await terminal.waitForPrompt(start, 8000);
			await terminal.waitForIdle(300, 3000);
			const response = terminal.inputBuffer.slice(start);
			const line = response.split(/\r?\n/).find(l => new RegExp(fileName.replace('.', '\\.'), 'i').test(l));
			const recs = line?.match(/(\d+)/)?.[1];
			if (recs !== undefined && parseInt(recs, 10) === expectedRecords) {
				return true;
			}
		} else {
			const seen = await terminal.hasFileOnDrive(drive, fileName);
			if (seen && lastSeen) {
				return true;
			}
			lastSeen = seen;
		}
		await new Promise(resolve => setTimeout(resolve, delayMs));
	}
	return false;
}

/**
 * SLIDE.COM must already be on A:, and the device/connection must
 * actually support it (microBeast, 19,200 baud - see
 * slideComUnavailableReason()), for the Slide-based install path.
 */
export async function canInstallRemoteCcpViaSlide(terminal: SerialTerminal): Promise<boolean> {
	if (terminal.slideComUnavailableReason()) {
		return false;
	}
	return await terminal.hasFileOnDrive('A', 'SLIDE.COM');
}

/**
 * Installs REMOTCCP.COM onto its home drive via SLIDE.COM's
 * windowed/CRC16 transfer protocol - see bootstrapRemoteCcp's comment for
 * why this is tried first on microBeast. Requires
 * canInstallRemoteCcpViaSlide() to have already confirmed SLIDE.COM's
 * prerequisites. Must be called from within withExclusiveAccess.
 */
export async function installRemoteCcpViaSlide(terminal: SerialTerminal): Promise<boolean> {
	const comPath = terminal.context.asAbsolutePath(path.join('remote', 'remotccp.com'));
	if (!fs.existsSync(comPath)) {
		terminal.fireActivity(`Remote CCP install failed: couldn't find bundled ${REMOTE_CCP_FILENAME}`);
		return false;
	}

	const home = remoteCcpHomeDrive();
	// SLIDE.COM only ever runs from A: - launched via an explicit
	// "A:SLIDE" so the CCP finds it there regardless of which drive is
	// current, while `home` stays selected as current so the file it
	// receives lands there.
	await terminal.selectDrive(home);
	terminal.fireActivity(`Sending ${REMOTE_CCP_FILENAME} via SLIDE…`);
	terminal.writeRaw('A:SLIDE\r');
	// Give the CCP a moment to load and launch SLIDE.COM, and wait for
	// whatever it prints in response, before starting Slide's own
	// RDY/RDY handshake - same as sendOneFileVia's SLIDE.COM branch.
	await terminal.waitForIdle(300, 3000);

	try {
		const session = new SerialSession(terminal.getSerialLink());
		await sendFiles(session, [comPath], terminal.traceEnabled(), false);
	} catch (error) {
		terminal.fireActivity(`SLIDE send failed: ${error instanceof Error ? error.message : error} - leaving any partial ${REMOTE_CCP_FILENAME} in place for inspection`);
		return false;
	}

	const installed = await terminal.hasFileOnDrive(home, REMOTE_CCP_FILENAME);
	terminal.fireActivity(installed
		? `${REMOTE_CCP_FILENAME} installed on ${home}: via SLIDE`
		: `SLIDE send completed but ${REMOTE_CCP_FILENAME} could not be verified`);
	return installed;
}

/** XMODEM.COM must already be on A: for the XMODEM-based install path. */
export async function canInstallRemoteCcpViaXmodem(terminal: SerialTerminal): Promise<boolean> {
	return await terminal.hasFileOnDrive('A', 'XMODEM.COM');
}

/**
 * Installs REMOTCCP.COM onto A: via XMODEM instead of PIP or ED. Unlike
 * every other install path in this file, XMODEM's own block-level
 * checksums and ACK/NAK retries are specifically designed to cope with
 * an unreliable link, rather than this code having to work around
 * hardware quirks after the fact - tried first for exactly that reason.
 * Requires canInstallRemoteCcpViaXmodem() to have already confirmed
 * XMODEM.COM is present. Must be called from within withExclusiveAccess.
 */
export async function installRemoteCcpViaXmodem(terminal: SerialTerminal): Promise<boolean> {
	const comPath = terminal.context.asAbsolutePath(path.join('remote', 'remotccp.com'));
	let fileContent: Buffer;
	try {
		fileContent = fs.readFileSync(comPath);
	} catch (error) {
		terminal.fireActivity(`Remote CCP install failed: couldn't read bundled ${REMOTE_CCP_FILENAME}`);
		return false;
	}

	// Unlike the PIP/ED paths below, this project's XMODEM.COM has no
	// drive-qualified destination argument - it always writes to
	// whichever drive is current. So when the home drive isn't A: (only
	// microBeast), XMODEM.COM itself has to be staged there first (via
	// the same ensure/copy-from-A pattern regular transfers use) before
	// selecting it as current and running the receive.
	const home = remoteCcpHomeDrive();
	if (home !== 'A' && !await terminal.ensureXModemOnDrive(home)) {
		terminal.fireActivity(`Could not stage XMODEM.COM on ${home}: for the Remote CCP install`);
		return false;
	}

	await terminal.selectDrive(home);
	terminal.fireActivity(`Sending ${REMOTE_CCP_FILENAME} via XMODEM…`);
	// No /F here (unlike the regular file-transfer path) - this only
	// ever runs when REMOTCCP.COM is confirmed missing (see
	// ensureRemoteCcpOnDrive), so there's nothing to overwrite and no
	// "Overwrite (Y/N)?" prompt to skip. /X0 forces CON: instead of
	// XMODEM.COM's default RDR:/PUN: - see sendOneFileVia()'s XMODEM.COM
	// branch for why that default causes an instant "Sync fail" on
	// boards where those aren't mapped to this same serial port.
	terminal.writeRaw(`XMODEM ${REMOTE_CCP_FILENAME} /R /X0\r`);
	// No fixed delay before listening either - same reasoning as
	// sendOneFileVia(): the device's own sync byte and abort timeout
	// would otherwise race whenever this side starts listening.

	try {
		await terminal.xmodem.send(terminal.getSerialLink(), fileContent, REMOTE_CCP_FILENAME);
	} catch (error) {
		terminal.fireActivity(`XMODEM send failed: ${error instanceof Error ? error.message : error} - leaving any partial ${REMOTE_CCP_FILENAME} in place for inspection`);
		return false;
	}

	const installed = await terminal.hasFileOnDrive(home, REMOTE_CCP_FILENAME);
	terminal.fireActivity(installed
		? `${REMOTE_CCP_FILENAME} installed on ${home}: via XMODEM`
		: `XMODEM send completed but ${REMOTE_CCP_FILENAME} could not be verified`);
	return installed;
}

/**
 * Sends the raw PIP command that puts A: into "receive REMOTCCP.COM over
 * the serial line" mode - the first half of the install handshake. Split
 * out from bootstrapRemoteCcp so the terminal's manual "Send REMOTCCP"
 * dialog can trigger each half independently (e.g. to retry after a
 * declined/failed auto-install, or to watch the handshake step by step).
 * Must be called from within withExclusiveAccess.
 */
export async function sendRemoteCcpPipReceiveCommand(terminal: SerialTerminal): Promise<void> {
	const home = remoteCcpHomeDrive();
	terminal.fireActivity(`Sending PIP command to receive ${REMOTE_CCP_FILENAME} on ${home}:…`);
	await terminal.selectDrive('A');
	terminal.writeRaw(`PIP ${home}:${REMOTE_CCP_FILENAME}=CON:[O]\r`);
}

/**
 * Streams the bundled REMOTCCP.COM's bytes raw over the serial line, for
 * a PIP receive already started (see sendRemoteCcpPipReceiveCommand) to
 * pick up. Second half of the install handshake, split out for the same
 * reason. Must be called from within withExclusiveAccess.
 */
export async function streamRemoteCcpFileRaw(terminal: SerialTerminal): Promise<boolean> {
	const comPath = terminal.context.asAbsolutePath(path.join('remote', 'remotccp.com'));
	let fileContent: Buffer;
	try {
		fileContent = fs.readFileSync(comPath);
	} catch (error) {
		terminal.fireActivity(`Remote CCP send failed: couldn't read bundled ${REMOTE_CCP_FILENAME}`);
		return false;
	}

	terminal.fireActivity(`Sending ${REMOTE_CCP_FILENAME} (${fileContent.length} bytes) raw…`);
	const start = terminal.inputBuffer.length;
	// Paced byte-by-byte (writeRawPaced's defaults: 3ms/char, 50ms after
	// each line) rather than one unbroken write - this raw-PIP path is
	// already the least reliable of Remote CCP's install methods (see
	// bootstrapRemoteCcp), and giving PIP time to actually keep up with
	// each byte (and extra time at each line boundary) has proven more
	// likely to land intact than blasting the whole file at once.
	await terminal.writeRawPaced(fileContent);
	// Trailing sentinel: harmless whether or not [O] mode needs it, and
	// the only signal available if it turns out RDR: has no EOF of its
	// own for PIP to detect completion from.
	terminal.writeRaw(Buffer.from([0x1a]));

	const finished = await terminal.waitForPrompt(start, 30000);
	// See installRemoteCcpViaHex's matching comment: the prompt
	// reappearing doesn't mean the line is free yet - this hardware
	// replays the whole transfer back as fake keystrokes afterward, and
	// that can run well past 10s, so this budget needs real margin.
	await terminal.waitForIdle(1500, 45000);
	if (!finished) {
		terminal.fireActivity('Remote CCP send timed out waiting for PIP to finish');
		return false;
	}

	const home = remoteCcpHomeDrive();
	const installed = await terminal.hasFileOnDrive(home, REMOTE_CCP_FILENAME);
	terminal.fireActivity(installed
		? `${REMOTE_CCP_FILENAME} installed on ${home}:`
		: `${REMOTE_CCP_FILENAME} install could not be verified`);
	return installed;
}
