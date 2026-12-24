import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type { SerialTerminal } from './serialTerminal';
import { REMOTE_CCP_FILENAME, REMOTE_CCP_COMMAND } from './remoteCcpNames';
import { remoteCcpHomeDrive } from './deviceType';
import { RemoteCcpClient } from './remoteCcp';
import {
	canInstallRemoteCcpViaHex,
	installRemoteCcpViaHex,
	canInstallRemoteCcpViaSlide,
	installRemoteCcpViaSlide,
	canInstallRemoteCcpViaXmodem,
	installRemoteCcpViaXmodem,
	sendRemoteCcpPipReceiveCommand,
	streamRemoteCcpFileRaw
} from './remoteCcpInstall';
import { canInstallRemoteCcpViaEd, installRemoteCcpViaEd } from './remoteCcpInstallEd';

/**
 * Confirms REMOTCCP.COM is present on `drive`, bootstrapping it onto its
 * home drive (remoteCcpHomeDrive() - prompting the user first) and/or
 * copying it from there via PIP as needed - mirroring
 * ensureXModemOnDrive's pattern. Must be called from within
 * withExclusiveAccess.
 */
export async function ensureRemoteCcpOnDrive(terminal: SerialTerminal, drive: string): Promise<boolean> {
	if (await terminal.hasFileOnDrive(drive, REMOTE_CCP_FILENAME)) {
		return true;
	}
	const home = remoteCcpHomeDrive();
	if (drive !== home) {
		return await ensureRemoteCcpOnDrive(terminal, home) && await terminal.copyFileFromA(home, drive, REMOTE_CCP_FILENAME);
	}
	return await bootstrapRemoteCcp(terminal);
}

/**
 * Installs REMOTCCP.COM onto its home drive for the first time, after
 * asking the user. Tries up to five methods in order, each falling back
 * to the next on failure or missing prerequisites:
 *
 * 0. SLIDE (installRemoteCcpViaSlide) - microBeast only. SLIDE.COM is
 *    normally already on these devices' A:, and its windowed/CRC16
 *    transfer is just as resilient as XMODEM without going through
 *    RDR: at all - tried first specifically on this device type, ahead
 *    of even XMODEM.
 * 1. XMODEM (installRemoteCcpViaXmodem) - block checksums and ACK/NAK
 *    retries built into the protocol itself, rather than this code
 *    having to work around hardware quirks after the fact. Tried first
 *    on every other device type, for exactly that reason.
 * 2. ED (installRemoteCcpViaEd) - inserting text through ED.COM's line
 *    editor is driven entirely through the console, the same path
 *    DIR/STAT/LOAD/etc. already use reliably throughout this file, so it
 *    never touches RDR: (the reader device) at all - sidesteps RDR:'s
 *    hardware-specific quirks rather than working around any one of
 *    them.
 * 3. Intel HEX via PIP (installRemoteCcpViaHex) - text-mode PIP,
 *    checksummed per line, one record at a time. Still goes through
 *    RDR:, but text mode has proven more reliable than raw binary.
 * 4. Raw binary via PIP's object mode ("[O]") - the original approach;
 *    has proven the least reliable of all four on real hardware, kept
 *    only as a last resort for devices without any of XMODEM.COM,
 *    ED.COM+LOAD.COM, or LOAD.COM+PIP.COM available.
 */
async function bootstrapRemoteCcp(terminal: SerialTerminal): Promise<boolean> {
	const comPath = terminal.context.asAbsolutePath(path.join('remote', 'remotccp.com'));
	if (!fs.existsSync(comPath)) {
		terminal.fireActivity(`Remote CCP bootstrap failed: couldn't find bundled ${REMOTE_CCP_FILENAME}`);
		return false;
	}

	const home = remoteCcpHomeDrive();
	const choice = await vscode.window.showInformationMessage(
		`${REMOTE_CCP_FILENAME} isn't on ${home}: yet. It replaces the slower CCP-command-driven drive scans, ` +
		`file listings, and transfers with a small resident helper. Install it now over the serial link?`,
		{ modal: true },
		'Install'
	);
	if (choice !== 'Install') {
		return false;
	}

	let installed = false;

	// microBeast only: SLIDE.COM is normally already on A: there, and its
	// windowed/CRC16 transfer is at least as resilient as XMODEM's own
	// checksummed blocks while never touching RDR: at all - tried before
	// even XMODEM specifically on this device type.
	if (await canInstallRemoteCcpViaSlide(terminal)) {
		installed = await installRemoteCcpViaSlide(terminal);
		if (!installed) {
			terminal.fireActivity('SLIDE install failed - trying XMODEM…');
		}
	}

	// XMODEM's own block-level checksums and retries are specifically
	// designed to cope with an unreliable link, rather than this code
	// having to detect and route around hardware quirks after the fact
	// like every other method below - tried first for exactly that
	// reason.
	if (!installed && await canInstallRemoteCcpViaXmodem(terminal)) {
		installed = await installRemoteCcpViaXmodem(terminal);
		if (!installed) {
			terminal.fireActivity('XMODEM install failed - trying ED…');
		}
	}

	// ED never touches RDR: - inserting text is driven entirely through
	// the console, the same path DIR/STAT/LOAD/etc. already use
	// reliably throughout this file - so it sidesteps the hardware-
	// specific RDR: quirks (echoed transfers replaying as fake
	// keystrokes, PIP outright aborting) the other two methods below
	// have both hit, rather than working around any one of them.
	if (!installed && await canInstallRemoteCcpViaEd(terminal)) {
		installed = await installRemoteCcpViaEd(terminal);
		if (!installed) {
			terminal.fireActivity('ED install failed - trying Intel HEX via PIP…');
		}
	}

	// Raw binary through PIP's [O] mode has proven unreliable on real
	// hardware - prefer text-mode PIP + LOAD (Intel HEX, checksummed
	// per line) whenever both are available, and only fall back further
	// if they're missing or the hex install itself fails.
	if (!installed && await canInstallRemoteCcpViaHex(terminal)) {
		installed = await installRemoteCcpViaHex(terminal);
		if (!installed) {
			terminal.fireActivity('Intel HEX install via PIP failed - falling back to raw binary PIP transfer…');
		}
	}

	if (!installed) {
		await sendRemoteCcpPipReceiveCommand(terminal);
		// Give the CCP a moment to load and launch PIP before streaming.
		await new Promise(resolve => setTimeout(resolve, 300));
		installed = await streamRemoteCcpFileRaw(terminal);
	}

	if (installed) {
		await runTargetPostInstallHook(terminal);
	}
	return installed;
}

/**
 * Runs whatever extra step a non-Generic device type (cpmIde.deviceType)
 * needs right after REMOTCCP.COM has been confirmed installed. Currently
 * only microBeast needs this: it requires A:WRITE to be run afterward,
 * gated by cpmIde.autoWrite. Must be called from within
 * withExclusiveAccess.
 */
async function runTargetPostInstallHook(terminal: SerialTerminal): Promise<void> {
	const config = vscode.workspace.getConfiguration('cpmIde');
	const deviceType = config.get<string>('deviceType') ?? 'Generic';
	if (deviceType !== 'microBeast' || !(config.get<boolean>('autoWrite') ?? true)) {
		return;
	}

	terminal.fireActivity('microBeast device - running A:WRITE…');
	await terminal.selectDrive('A');
	const start = terminal.inputBuffer.length;
	terminal.writeRaw('A:WRITE\r');
	await terminal.waitForPrompt(start, 15000);
	await terminal.waitForIdle(500, 5000);

	const response = terminal.inputBuffer.slice(start);
	terminal.fireActivity(/error/i.test(response)
		? `A:WRITE reported an error: ${response.trim()}`
		: 'A:WRITE completed');
}

/**
 * Manually triggers a Remote CCP install attempt using whichever install
 * method matches the currently selected cpmIde.transferApplication
 * (XMODEM.COM -> installRemoteCcpViaXmodem, SLIDE.COM ->
 * installRemoteCcpViaSlide) - the terminal's "Send REMOTCCP" action tries
 * this first, falling back to the manual PIP-command dialog only if it
 * returns false (the selected application has no install path of its
 * own, its prerequisites aren't met, or the attempt itself failed).
 */
export async function sendRemoteCcpViaSelectedTransferApplication(terminal: SerialTerminal): Promise<boolean> {
	if (!terminal.isOpen) {
		throw new Error('Serial port not connected');
	}
	return await terminal.withExclusiveAccess('Trying Remote CCP install via the selected transfer application…', async () => {
		const app = terminal.getTransferApplication();
		if (app === 'XMODEM.COM' && await canInstallRemoteCcpViaXmodem(terminal)) {
			return await installRemoteCcpViaXmodem(terminal);
		}
		if (app === 'SLIDE.COM' && await canInstallRemoteCcpViaSlide(terminal)) {
			return await installRemoteCcpViaSlide(terminal);
		}
		return false;
	});
}

/** Manually sends just the PIP receive command - the terminal's "Send PIP command" action. */
export async function sendRemoteCcpPipCommand(terminal: SerialTerminal): Promise<void> {
	if (!terminal.isOpen) {
		throw new Error('Serial port not connected');
	}
	await terminal.withExclusiveAccess('Sending PIP command for Remote CCP…', async () => {
		await sendRemoteCcpPipReceiveCommand(terminal);
	});
}

/**
 * Manually streams REMOTCCP.COM's bytes raw - the terminal's "SEND
 * RemotCCP" action, for a PIP receive already started (typically via
 * sendRemoteCcpPipCommand).
 */
export async function sendRemoteCcpRaw(terminal: SerialTerminal): Promise<boolean> {
	if (!terminal.isOpen) {
		throw new Error('Serial port not connected');
	}
	return await terminal.withExclusiveAccess('Sending REMOTCCP.COM raw…', async () => {
		return await streamRemoteCcpFileRaw(terminal);
	});
}

const REMOTE_CCP_NEW_FILENAME = 'REMOTCCP.NEW';

/**
 * Updates an out-of-date REMOTCCP.COM on `drive` using the already-running
 * `client` itself rather than any of bootstrapRemoteCcp's install paths -
 * Remote CCP's own FP command is a far more reliable transfer than XMODEM/
 * ED/PIP fallbacks ever needed to be, since there's no CCP-driven RDR:
 * handshake to desync.
 *
 * The new binary can't simply overwrite REMOTCCP.COM in place: `client` is
 * the old version still resident and executing out of memory on the
 * device, and FP's own delete-then-create (see putFile's spec) would be
 * deleting/recreating the very file that's currently running. So the new
 * version is written under a temporary name first, then swapped in after
 * quitting back to the CCP:
 *
 * 1. FP the new binary as REMOTCCP.NEW (old REMOTCCP.COM keeps running -
 *    untouched)
 * 2. Q back to the CCP (old REMOTCCP.COM is no longer resident/running)
 * 3. ERA REMOTCCP.COM
 * 4. REN REMOTCCP.COM=REMOTCCP.NEW
 *
 * Must be called from within withExclusiveAccess. Leaves whatever partial
 * state a failed step produced in place for inspection, same as every
 * other install/update path in this file - the caller's next
 * ensureRemoteCcpOnDrive will see REMOTCCP.COM missing and fall back to a
 * fresh bootstrap if this didn't fully complete.
 */
async function updateRemoteCcp(terminal: SerialTerminal, client: RemoteCcpClient, drive: string): Promise<boolean> {
	const comPath = terminal.context.asAbsolutePath(path.join('remote', 'remotccp.com'));
	let fileContent: Buffer;
	try {
		fileContent = fs.readFileSync(comPath);
	} catch (error) {
		terminal.fireActivity(`Remote CCP update failed: couldn't read bundled ${REMOTE_CCP_FILENAME}`);
		return false;
	}

	terminal.fireActivity(`Sending updated ${REMOTE_CCP_FILENAME} as ${REMOTE_CCP_NEW_FILENAME} on ${drive}:…`);
	try {
		await client.putFile(REMOTE_CCP_NEW_FILENAME, fileContent);
	} catch (error) {
		terminal.fireActivity(`Remote CCP update failed sending ${REMOTE_CCP_NEW_FILENAME}: ${error instanceof Error ? error.message : error}`);
		return false;
	}

	await client.quit();

	terminal.fireActivity(`Erasing old ${REMOTE_CCP_FILENAME} on ${drive}:…`);
	const eraStart = terminal.inputBuffer.length;
	terminal.writeRaw(`ERA ${drive}:${REMOTE_CCP_FILENAME}\r`);
	await terminal.waitForPrompt(eraStart, 8000);
	await terminal.waitForIdle(300, 3000);
	if (await terminal.hasFileOnDrive(drive, REMOTE_CCP_FILENAME)) {
		terminal.fireActivity(`ERA didn't remove the old ${REMOTE_CCP_FILENAME} - leaving ${REMOTE_CCP_NEW_FILENAME} in place for inspection`);
		return false;
	}

	terminal.fireActivity(`Renaming ${REMOTE_CCP_NEW_FILENAME} to ${REMOTE_CCP_FILENAME} on ${drive}:…`);
	const renStart = terminal.inputBuffer.length;
	terminal.writeRaw(`REN ${drive}:${REMOTE_CCP_FILENAME}=${drive}:${REMOTE_CCP_NEW_FILENAME}\r`);
	await terminal.waitForPrompt(renStart, 8000);
	await terminal.waitForIdle(300, 3000);

	const updated = await terminal.hasFileOnDrive(drive, REMOTE_CCP_FILENAME);
	terminal.fireActivity(updated
		? `${REMOTE_CCP_FILENAME} updated on ${drive}:`
		: `REN didn't produce ${REMOTE_CCP_FILENAME} - ${REMOTE_CCP_NEW_FILENAME} left in place for inspection`);
	return updated;
}

/**
 * Launches an already-present REMOTCCP.COM on `drive` and waits for its
 * startup version byte. Returns undefined if it can't be confirmed
 * running (missing/declined install, or no response) rather than
 * throwing, so callers fall back to their CCP-command/XMODEM path.
 */
export async function launchRemoteCcp(terminal: SerialTerminal, drive: string, skipUpdateCheck = false): Promise<RemoteCcpClient | undefined> {
	if (!await ensureRemoteCcpOnDrive(terminal, drive)) {
		return undefined;
	}

	await terminal.selectDrive(drive);
	// Constructed - and its onData subscription attached - before the
	// launch command is even sent, so it's listening from the very
	// first byte back (the echo itself). An earlier version of this
	// code sent the command first and only started listening once a
	// separate wait-for-idle gate saw 300ms of quiet, on the theory
	// that echo/CRLF chatter needed time to settle before the version
	// byte could safely be told apart from it. In practice that gate
	// ran on SerialTerminal's own inputBuffer/lastDataTime tracking,
	// completely independent of this client's onData - so whenever the
	// real version byte happened to arrive while that gate was still
	// mid-wait (well within its 300ms window, e.g. right after a fast
	// disk load), it was consumed by SerialTerminal's general handling
	// and never reached this client at all: waitForStartup() below then
	// waited out its full budget for a byte that had already come and
	// gone, and this fell back to the legacy CCP-command path even
	// though Remote CCP was running fine.
	const client = new RemoteCcpClient(terminal.getSerialLink());
	// No ".COM" here - the CCP appends that itself when it searches for
	// a command, and typing it explicitly makes most CCPs fail to find
	// the match at all (reported as "REMOTCCP.COM?", CP/M's unknown-
	// command error) rather than just being harmlessly redundant.
	const command = `${REMOTE_CCP_COMMAND}\r`;
	terminal.writeRaw(command);

	try {
		// The character-echo of `command` itself is entirely predictable
		// (it's listening from before the command was even sent, so
		// none of it can be missed) - everything after that up to the
		// version byte (the CCP's own trailing CR/LF before the .COM
		// actually starts running) is skipped dynamically by
		// waitForStartup() instead of assuming a fixed count, since not
		// every CCP prints the same number of bytes there.
		const versionByte = await client.waitForStartup(command.length, 40000);
		terminal.recordCpmVersion(versionByte);

		// skipUpdateCheck guards the recursive relaunch below against
		// looping forever if an update "succeeds" but the freshly
		// relaunched .COM still reports itself as out of date.
		if (!skipUpdateCheck && await client.needsUpdate()) {
			terminal.fireActivity(`${REMOTE_CCP_FILENAME} on ${drive}: is out of date - updating…`);
			const updated = await updateRemoteCcp(terminal, client, drive);
			client.dispose();
			if (!updated) {
				terminal.fireActivity(`Remote CCP update failed - falling back to legacy method`);
				return undefined;
			}
			return await launchRemoteCcp(terminal, drive, true);
		}

		return client;
	} catch (error) {
		terminal.fireActivity(`Remote CCP didn't respond on ${drive}: (${error instanceof Error ? error.message : error}) - falling back to legacy method`);
		client.dispose();
		return undefined;
	}
}
