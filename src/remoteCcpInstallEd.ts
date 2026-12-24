import * as fs from 'fs';
import * as path from 'path';
import type { SerialTerminal } from './serialTerminal';
import { REMOTE_CCP_FILENAME } from './remoteCcpNames';
import { remoteCcpHomeDrive } from './deviceType';
import { toIntelHex } from './intelHex';
import { runLoadForRemoteCcp } from './remoteCcpInstall';

/** ED.COM and LOAD.COM must both already be on A: for the ED-based install path. */
export async function canInstallRemoteCcpViaEd(terminal: SerialTerminal): Promise<boolean> {
	return await terminal.hasFileOnDrive('A', 'ED.COM') && await terminal.hasFileOnDrive('A', 'LOAD.COM');
}

/**
 * Installs REMOTCCP.COM onto A: by typing the Intel HEX text straight
 * into ED.COM's line editor and saving, instead of transferring it via
 * PIP. Requires canInstallRemoteCcpViaEd() to have already confirmed
 * ED.COM is present. Must be called from within withExclusiveAccess.
 *
 * ED never touches RDR: - inserting text goes through the console, the
 * same path DIR/STAT/LOAD/etc. use reliably throughout this file - so
 * this sidesteps the whole class of RDR:-specific problems the PIP-based
 * paths have hit, rather than working around any one of them. Untested
 * against real hardware; ED's command syntax below follows the standard
 * DR CP/M 2.2 ED specification (`I` to insert, a line starting with
 * Ctrl-Z to end insert mode, `E` to save and exit) - a third-party ED
 * clone could differ.
 */
export async function installRemoteCcpViaEd(terminal: SerialTerminal): Promise<boolean> {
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

	// ED.COM/LOAD.COM are looked up on A: (canInstallRemoteCcpViaEd) -
	// current drive stays A: throughout so the CCP can find them; the
	// destination drive (A: normally, C: for microBeast) is qualified
	// explicitly in ED's own filename arguments below instead.
	await terminal.selectDrive('A');

	// Clear any stale REMOTCCP.HEX left by an earlier failed attempt
	// first, so ED opens it as a genuinely NEW FILE rather than editing
	// whatever's already there - unlike leaving a failed attempt's own
	// files in place for inspection, this is just making sure a new
	// attempt starts from a clean slate.
	terminal.writeRaw(`ERA ${home}:${hexFileName}\r`);
	await terminal.waitForIdle(300, 3000);

	terminal.fireActivity(`Starting ED to insert ${hexFileName}…`);
	const edStart = terminal.inputBuffer.length;
	terminal.writeRaw(`ED ${home}:${hexFileName}\r`);
	// ED doesn't print the CCP's "X>" drive prompt while it's running,
	// so there's no pattern to wait for here - settle instead. Loading
	// ED.COM itself is real disk I/O, which this hardware has shown can
	// take a good while (see selectDrive's own comment on the same
	// point), hence the generous cap.
	await terminal.waitForIdle(500, 8000);

	terminal.fireActivity(`Inserting ${hexLines.length} Intel HEX records…`);
	terminal.writeRaw('I\r');
	await terminal.waitForIdle(300, 3000);

	// Writing the whole file in one blast overruns the CCP's console
	// input buffer well before ED can keep up echoing each line back -
	// past a certain point (observed as early as record 6 of ~70) bytes
	// get silently dropped, splicing fragments of later lines into
	// earlier ones and corrupting everything from there on (LOAD then
	// fails with "INVALID HEX DIGIT" on the resulting .HEX). Pacing one
	// record at a time, waiting for its echo to go quiet before sending
	// the next, keeps this never more than a line ahead of what the
	// device has actually consumed - the record count here means
	// hundreds of these waits, so the idle window is kept short.
	//
	// Pacing alone turned out not to be sufficient proof against the
	// overrun on its own (still observed corrupting records this way),
	// so each record's echo is now actually checked rather than trusted:
	// ED echoes back what it received prefixed with a line number
	// ("   6:  :100150…"), so the sent record's exact text must appear
	// somewhere in the response since the last write. If it doesn't,
	// this record - or an earlier byte feeding into it - was dropped or
	// scrambled on the wire, and every record after it in the file the
	// old blind-pacing version would have gone on to insert would have
	// been corrupted right along with it, just like the whole-file
	// blast. There's no safe way to retry in place: ED's insert-mode
	// buffering has already diverged from what this code thinks it
	// sent, so resending the same line risks appending it after
	// whatever garbage is already mid-line rather than replacing it.
	// Bailing out immediately - same as the "E never returned" failure
	// below - and leaving it to the caller's fallback to the next
	// install method is the only response that doesn't risk quietly
	// shipping a corrupted REMOTCCP.COM.
	for (let i = 0; i < hexLines.length; i++) {
		const line = hexLines[i];
		const start = terminal.inputBuffer.length;
		terminal.writeRaw(line + '\r');
		await terminal.waitForIdle(300, 3000);
		const echoed = terminal.inputBuffer.slice(start);
		if (!echoed.includes(line)) {
			terminal.fireActivity(
				`Remote CCP install via ED failed: record ${i + 1}/${hexLines.length} wasn't echoed back correctly (console input overrun) - leaving ${hexFileName} in place for inspection`
			);
			// Best-effort: get ED out of insert mode so it stops treating
			// whatever the next install method sends as more text to
			// insert - not a full recovery, just reducing collateral
			// damage from the corrupted session this leaves behind.
			terminal.writeRaw(Buffer.from([0x1a]));
			await terminal.waitForIdle(500, 3000);
			return false;
		}
	}
	// A line starting with Ctrl-Z ends ED's insert mode.
	terminal.writeRaw(Buffer.from([0x1a]));
	// Still inside ED (Ctrl-Z returns to its own "*" command mode, not
	// the CCP) so there's no prompt to wait for yet either - this has
	// been observed taking several seconds just to finish echoing back
	// what was inserted, well before whatever real work ED itself still
	// has left to do with it, hence the large cap. The gap BETWEEN
	// individual echoed lines has also been observed exceeding 1.5s
	// even mid-transfer (not just at the very end) - too short an idle
	// threshold here declares "done" after 3-4 of ~70 lines, sending E
	// while ED is still in insert mode, where it lands as bogus
	// inserted text instead of the exit command and everything after
	// hangs waiting for a prompt that's never coming. 5s comfortably
	// clears the observed gap.
	await terminal.waitForIdle(5000, 60000);

	terminal.fireActivity(`Saving ${hexFileName} and exiting ED…`);
	const saveStart = terminal.inputBuffer.length;
	terminal.writeRaw('E\r');
	// Unlike the steps above, E ends the ED session and returns control
	// to the CCP - which does print its "X>" prompt, so this is the one
	// place in this whole method a real prompt-wait applies. Writing
	// the file out is real disk I/O (rewriting the whole thing, not an
	// incremental append), and every other disk-I/O step on this
	// hardware has needed a generous budget to avoid moving on to LOAD
	// before the save has actually finished - so this one gets the
	// largest budget in the method.
	const saved = await terminal.waitForPrompt(saveStart, 60000);
	await terminal.waitForIdle(500, 10000);
	if (!saved) {
		// E never actually returned to the CCP - most likely it landed as
		// bogus inserted text instead of the exit command (e.g. sent
		// while ED was still mid-insert-echo), leaving ED still running.
		// Failing here immediately matters: falling through anyway would
		// still attempt LOAD next, which would also hang and eventually
		// time out on its own - needlessly doubling the time before this
		// method reports failure and the caller can fall back to the
		// next install method.
		terminal.fireActivity(`ED never returned to the CCP after E - leaving ${hexFileName} in place for inspection`);
		return false;
	}

	const edResponse = terminal.inputBuffer.slice(edStart);
	if (/error/i.test(edResponse)) {
		terminal.fireActivity(`ED reported an error: ${edResponse.trim()} - leaving ${hexFileName} in place for inspection`);
		return false;
	}

	// No pre-LOAD size check here (unlike the PIP-based hex path) - a
	// manual test confirmed ED's save is trustworthy once E's own
	// prompt has returned (TYPE showed the file byte-for-byte correct),
	// while the STAT-based size check was the one thing that produced a
	// false failure on that same run: it never even got to LOAD despite
	// the file already being fine, almost certainly the same echo-lag
	// timing fragility seen everywhere else on this hardware, just
	// tripping up the verification instead of the transfer this time.
	// LOAD's own response is a clean enough success/failure signal on
	// its own (see runLoadForRemoteCcp).
	return await runLoadForRemoteCcp(terminal, hexFileName, 'via ED');
}
