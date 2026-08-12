import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type { SerialTerminal } from './serialTerminal';
import { SerialSession, sendFiles } from './slide-ts';
import { TransferCancelledError, ConnectionResetError } from './transferQueue';
import {
	TransferProtocol,
	getTransferProtocol,
	remoteCcpProtocol,
	xmodemProtocol,
	slideCpmProtocol,
	slideComProtocol
} from './transferProtocol';

export async function transferFileToDevice(terminal: SerialTerminal, localFilePath: string, drive: string): Promise<boolean> {
	if (!terminal.isOpen) {
		vscode.window.showErrorMessage('Serial port not connected');
		return false;
	}

	if (!drive) {
		vscode.window.showErrorMessage('No target CP/M drive selected');
		return false;
	}

	const fileName = path.basename(localFilePath);
	// CP/M filenames are uppercase; the CCP doesn't case-fold what we send it.
	const remoteFileName = fileName.toUpperCase();
	const fileContent = fs.readFileSync(localFilePath);
	const protocol = getTransferProtocol(terminal.getTransferApplication());

	try {
		await terminal.transferQueue.enqueue(fileName, 'send', fileContent.length, (onProgress, isCancelled) =>
			terminal.withExclusiveAccess(`Sending ${fileName} to ${drive}: via ${protocol.displayName}…`, () =>
				sendOneFileVia(terminal, protocol, drive, localFilePath, remoteFileName, fileContent, onProgress, isCancelled)
			)
		);
		terminal.fireActivity(`Sent ${fileName}`);
		vscode.window.showInformationMessage(`File ${fileName} transferred to device`);
		return true;
	} catch (error) {
		if (error instanceof TransferCancelledError || error instanceof ConnectionResetError || !terminal.isOpen) {
			terminal.fireActivity(`Cancelled: ${fileName}`);
			return false;
		}
		terminal.fireActivity(`Failed to send ${fileName}`);
		vscode.window.showErrorMessage(`Transfer failed: ${error}`);
		return false;
	}
}

/**
 * Sends `fileContent` (already read from `localFilePath`) to `drive` as
 * `remoteFileName`, using `protocol` - existence-checked on `drive`
 * first, no silent fallback to a different protocol if that check or the
 * transfer itself fails. Must be called from within withExclusiveAccess.
 */
async function sendOneFileVia(
	terminal: SerialTerminal,
	protocol: TransferProtocol,
	drive: string,
	localFilePath: string,
	remoteFileName: string,
	fileContent: Buffer,
	onProgress: (bytesTransferred: number) => void,
	isCancelled: () => boolean
): Promise<void> {
	if (protocol === xmodemProtocol) {
		if (!await protocol.ensureOnDrive(terminal, drive)) {
			throw new Error(protocol.notFoundMessage(drive));
		}
		// ensureOnDrive() leaves `drive` selected as the current drive.
		// /F skips XMODEM.COM's "Overwrite (Y/N)?" prompt, which would
		// otherwise hang forever waiting for a keypress we never send.
		// /X0 forces the transfer through CON: (the same serial
		// connection everything else here uses) instead of XMODEM.COM's
		// default of RDR:/PUN: - on boards where those logical devices
		// aren't mapped to this same port, the console side (us) can
		// send all day and the receiver (listening on RDR:) never sees
		// any of it, aborting almost immediately with "ABORT: Sync
		// fail" - a device-side device-mapping mismatch, not a timing
		// issue, and no amount of getting our own timing right fixes it.
		// terminal.writeRaw(`XMODEM ${remoteFileName} /F /R /X0\r`);

		// update remove /F for better compatibility and also becasue we know file isn't ther or we woudln't need to send
		terminal.writeRaw(protocol.launchCommand('send', remoteFileName));

		// No fixed delay here before starting to listen - XModem.send()'s
		// own sync wait (waitForIsolatedByte(), a generous 60s budget)
		// already accounts for however long the CCP takes to load and
		// launch XMODEM.COM. A delay here instead risks the device's own
		// sync byte and timeout landing inside the delay window, before
		// the onData subscription terminal.getSerialLink() feeds even exists
		// to catch it.
		await terminal.xmodem.send(terminal.getSerialLink(), fileContent, remoteFileName, onProgress, isCancelled);
		return;
	}

	if (protocol === slideCpmProtocol || protocol === slideComProtocol) {
		const reason = protocol.unavailableReason(terminal);
		if (reason) {
			throw new Error(reason);
		}
		if (!await protocol.ensureOnDrive(terminal, drive)) {
			throw new Error(protocol.notFoundMessage(drive));
		}
		// SLIDE.COM only ever runs from A: on microBeast - launchCommand()
		// hardcodes "A:SLIDE" so the CCP finds it there regardless of which
		// drive is current, while `drive` stays selected as current so the
		// files it receives land on the actual target drive.
		await terminal.selectDrive(drive);
		terminal.writeRaw(protocol.launchCommand('send'));
		// Give the CCP a moment to load and launch SLIDE(CPM).COM, and wait
		// for whatever it prints in response, before starting Slide's own
		// RDY/RDY handshake.
		await terminal.waitForIdle(300, 3000);
		const session = new SerialSession(terminal.getSerialLink());
		await sendFiles(session, [localFilePath], terminal.traceEnabled(), false, onProgress, isCancelled);
		return;
	}

	// REMOTCCP.COM (default) - launchRemoteCcp() already checks/bootstraps
	// REMOTCCP.COM's presence on `drive` internally, so there's no
	// separate ensure-step needed here.
	const sent = await terminal.withRemoteCcp(drive, async (client) => {
		await client.putFile(remoteFileName, fileContent, onProgress, isCancelled);
		return true;
	});
	if (!sent) {
		throw new Error(`Could not start a Remote CCP session on drive ${drive}:`);
	}
}

/**
 * Sends `filePaths` to `drive` honoring the currently selected transfer
 * application. A single file just goes through transferFileToDevice().
 * For multiple files, REMOTCCP.COM and SLIDECPM.COM both support one
 * session/handshake serving any number of files, so those are batched
 * (one launch, one queue row) rather than relaunching per file - that
 * relaunch-per-file was a real regression (very slow) from initially
 * always looping transferFileToDevice() here. XMODEM.COM has no session
 * to share - it's a fresh CP/M program invocation per file by protocol
 * design - so it still sends one at a time.
 */
export async function sendFilesToDevice(terminal: SerialTerminal, filePaths: string[], drive: string): Promise<boolean> {
	if (!terminal.isOpen) {
		vscode.window.showErrorMessage('Serial port not connected');
		return false;
	}

	if (!drive) {
		vscode.window.showErrorMessage('No target CP/M drive selected');
		return false;
	}

	if (filePaths.length === 0) {
		return false;
	}

	if (filePaths.length === 1) {
		return transferFileToDevice(terminal, filePaths[0], drive);
	}

	const protocol = getTransferProtocol(terminal.getTransferApplication());
	if (protocol === slideCpmProtocol || protocol === slideComProtocol) {
		return sendFileBatchViaSlide(terminal, protocol, filePaths, drive);
	}
	if (protocol === remoteCcpProtocol) {
		return sendFileBatchViaRemoteCcp(terminal, filePaths, drive);
	}

	let allOk = true;
	for (const filePath of filePaths) {
		if (!await transferFileToDevice(terminal, filePath, drive)) {
			allOk = false;
		}
	}
	return allOk;
}

/**
 * Sends multiple files to `drive` through one shared Remote CCP session
 * (one launch/quit, one queue row with aggregate progress) instead of
 * relaunching REMOTCCP.COM per file - it's a resident session that can
 * serve any number of FP (put file) requests without restarting.
 */
async function sendFileBatchViaRemoteCcp(terminal: SerialTerminal, filePaths: string[], drive: string): Promise<boolean> {
	const queueName = `${filePaths.length} files`;
	const files = filePaths.map(p => ({
		name: path.basename(p).toUpperCase(),
		content: fs.readFileSync(p),
	}));
	const totalBytes = files.reduce((sum, f) => sum + f.content.length, 0);

	try {
		await terminal.transferQueue.enqueue(queueName, 'send', totalBytes, (onProgress, isCancelled) =>
			terminal.withExclusiveAccess(`Sending ${queueName} to ${drive}: via REMOTCCP.COM…`, async () => {
				const sent = await terminal.withRemoteCcp(drive, async (client) => {
					let bytesDoneInEarlierFiles = 0;
					for (const file of files) {
						await client.putFile(
							file.name,
							file.content,
							(bytesInFile) => onProgress(bytesDoneInEarlierFiles + bytesInFile),
							isCancelled
						);
						bytesDoneInEarlierFiles += file.content.length;
					}
					return true;
				});
				if (!sent) {
					throw new Error(`Could not start a Remote CCP session on drive ${drive}:`);
				}
			})
		);
		terminal.fireActivity(`Sent ${filePaths.length} file(s) to ${drive}:`);
		vscode.window.showInformationMessage(`Sent ${filePaths.length} file(s) to ${drive}:`);
		return true;
	} catch (error) {
		if (error instanceof TransferCancelledError || error instanceof ConnectionResetError || !terminal.isOpen) {
			terminal.fireActivity(`Cancelled: ${queueName}`);
			return false;
		}
		terminal.fireActivity('Send failed');
		vscode.window.showErrorMessage(`Send failed: ${error}`);
		return false;
	}
}

/**
 * Sends multiple files to `drive` through one shared Slide handshake
 * (one launch, one queue row with aggregate progress) - restores the
 * batching Slide always had before transfer-application selection was
 * introduced, rather than relaunching SLIDE(CPM).COM per file. `protocol`
 * is slideCpmProtocol or slideComProtocol - see sendOneFileVia's matching
 * branch for how the two differ (install support, device/baud
 * restrictions).
 */
async function sendFileBatchViaSlide(terminal: SerialTerminal, protocol: TransferProtocol, filePaths: string[], drive: string): Promise<boolean> {
	const queueName = `${filePaths.length} files`;
	const totalBytes = filePaths.reduce((sum, p) => {
		try {
			return sum + fs.statSync(p).size;
		} catch (error) {
			return sum;
		}
	}, 0);

	try {
		await terminal.transferQueue.enqueue(queueName, 'send', totalBytes, (onProgress, isCancelled) =>
			terminal.withExclusiveAccess(`Sending ${queueName} to ${drive}: via ${protocol.displayName}…`, async () => {
				const reason = protocol.unavailableReason(terminal);
				if (reason) {
					throw new Error(reason);
				}
				if (!await protocol.ensureOnDrive(terminal, drive)) {
					throw new Error(protocol.notFoundMessage(drive));
				}
				// SLIDE.COM only ever runs from A: on microBeast -
				// launchCommand() hardcodes "A:SLIDE" so the CCP finds it
				// there regardless of which drive is current, while `drive`
				// stays selected as current so the files it receives land
				// on the actual target drive.
				await terminal.selectDrive(drive);
				terminal.writeRaw(protocol.launchCommand('send'));
				await terminal.waitForIdle(300, 3000);
				const session = new SerialSession(terminal.getSerialLink());
				await sendFiles(session, filePaths, terminal.traceEnabled(), false, onProgress, isCancelled);
			})
		);
		terminal.fireActivity(`Sent ${filePaths.length} file(s) to ${drive}:`);
		vscode.window.showInformationMessage(`Sent ${filePaths.length} file(s) to ${drive}:`);
		return true;
	} catch (error) {
		if (error instanceof TransferCancelledError || error instanceof ConnectionResetError || !terminal.isOpen) {
			terminal.fireActivity(`Cancelled: ${queueName}`);
			return false;
		}
		terminal.fireActivity('Slide send failed');
		vscode.window.showErrorMessage(`Slide send failed: ${error}`);
		return false;
	}
}

/**
 * Sends `localFilePath` over XMODEM without driving the CCP at all - no
 * drive select, no XMODEM.COM lookup/copy, no launch command. Assumes the
 * user has already started `XMODEM <file> /R /X0` themselves at the CP/M
 * console, sidestepping the automated flow's drive-select/launch traffic
 * (see transferFileToDevice) for devices where that traffic is unreliable.
 */
export async function sendFileManualXmodem(terminal: SerialTerminal, localFilePath: string): Promise<void> {
	if (!terminal.isOpen) {
		vscode.window.showErrorMessage('Serial port not connected');
		return;
	}

	const fileName = path.basename(localFilePath);
	// CP/M filenames are uppercase; the CCP doesn't case-fold what we send it.
	const remoteFileName = fileName.toUpperCase();
	const fileContent = fs.readFileSync(localFilePath);

	try {
		await terminal.withExclusiveAccess(`Waiting to send ${fileName} (manual XMODEM)…`, async () => {
			await terminal.xmodem.send(terminal.getSerialLink(), fileContent, remoteFileName);
		});

		terminal.fireActivity(`Sent ${fileName} (manual)`);
		vscode.window.showInformationMessage(`Manual XMODEM send complete: ${fileName}`);
	} catch (error) {
		terminal.fireActivity(`Manual send failed for ${fileName}`);
		vscode.window.showErrorMessage(`Manual XMODEM send failed: ${error}`);
	}
}
