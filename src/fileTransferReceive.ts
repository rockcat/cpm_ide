import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type { SerialTerminal } from './serialTerminal';
import { RemoteCcpFile } from './remoteCcp';
import { TransferCancelledError, ConnectionResetError } from './transferQueue';
import { parseDirResponse } from './cpmDirParser';
import { getDeviceType, remoteCcpHomeDrive } from './deviceType';
import { getTransferProtocol, remoteCcpProtocol, xmodemProtocol } from './transferProtocol';

/**
 * Checks for a single file with a targeted `DIR <name>`, instead of
 * pulling the drive's entire listing just to search it locally - a full
 * `DIR` on a drive with many files is slow and puts a lot of unrelated
 * traffic on the wire right before an XMODEM handshake.
 */
export async function hasFileOnDrive(terminal: SerialTerminal, drive: string, fileName: string): Promise<boolean> {
	const normalizedTarget = fileName.toUpperCase();
	const [namePart, extPart] = normalizedTarget.split('.');
	if (!namePart || !extPart) {
		return false;
	}

	await terminal.selectDrive(drive);
	const start = terminal.inputBuffer.length;
	terminal.writeRaw(`DIR ${normalizedTarget}\r`);
	// A DIR that has to seek can pause mid-listing for longer than a
	// short idle window - waiting for the prompt itself first (like
	// selectDrive() does, for the same reason) avoids mistaking that
	// pause for completion and moving on to the next write while the
	// device is still busy and not reading its console, which drops
	// whatever gets typed next.
	await terminal.waitForPrompt(start, 8000);
	await terminal.waitForIdle(500, 3000);
	const response = terminal.inputBuffer.slice(start);

	// Restrict the match to listing-like lines to avoid a false positive
	// from the echoed "DIR XMODEM.COM" command line itself.
	const escapedName = namePart.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const escapedExt = extPart.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const listingLinePattern = new RegExp(
		`(?:^|\\r?\\n)\\s*(?:[0-9]+:)?(?:[A-P]:\\s*)?${escapedName}\\s+${escapedExt}(?:\\s|$)`,
		'i'
	);

	return listingLinePattern.test(response);
}

export async function transferFileFromDevice(terminal: SerialTerminal, fileName: string, drive: string, expectedSizeBytes?: number, destDir?: string): Promise<boolean> {
	if (!terminal.isOpen) {
		vscode.window.showErrorMessage('Serial port not connected');
		return false;
	}

	const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
	if (!workspaceFolder) {
		vscode.window.showErrorMessage('Open a workspace folder to receive the file into');
		return false;
	}

	const protocol = getTransferProtocol(terminal.getTransferApplication());
	if (!protocol.supportsDownload) {
		// Slide's receive side (src/slide-ts/recv.ts) only supports
		// accepting whatever the device decides to push, not requesting
		// one specific named file the way Remote CCP's FG/XMODEM's /S do
		// - there's no device-side SLIDECPM.COM/SLIDE.COM protocol support
		// for that in this codebase.
		vscode.window.showErrorMessage(
			'Slide download not yet implemented - choose REMOTCCP.COM or XMODEM.COM as the transfer application to receive files.'
		);
		return false;
	}

	// CP/M filenames are uppercase; the CCP doesn't case-fold what we send it.
	const remoteFileName = fileName.toUpperCase();
	const savePath = path.join(destDir ?? workspaceFolder.uri.fsPath, fileName);
	if (fs.existsSync(savePath)) {
		const choice = await vscode.window.showWarningMessage(
			`${fileName} already exists in the workspace. Overwrite it?`,
			{ modal: true },
			'Overwrite'
		);
		if (choice !== 'Overwrite') {
			return false;
		}
	}

	try {
		await terminal.transferQueue.enqueue(fileName, 'receive', expectedSizeBytes ?? 0, (onProgress, isCancelled) =>
			terminal.withExclusiveAccess(`Receiving ${fileName} from device via ${protocol.displayName}…`, async () => {
				if (protocol === xmodemProtocol) {
					if (!await protocol.ensureOnDrive(terminal, drive)) {
						throw new Error(protocol.notFoundMessage(drive));
					}

					// ensureOnDrive() leaves `drive` selected as the CCP's
					// current drive. /X0 forces CON: instead of XMODEM.COM's
					// default RDR:/PUN: - see sendOneFileVia()'s XMODEM.COM
					// branch for why that default causes an instant "Sync
					// fail" on boards where those aren't mapped to this same
					// serial port.
					terminal.writeRaw(protocol.launchCommand('receive', remoteFileName));
					// No fixed delay before starting the receive handshake -
					// XModem.receive() sends the initial NAK itself, repeatedly,
					// for up to 60s (see its own comment), which already covers
					// however long the CCP takes to load and launch XMODEM.COM.
					// A delay here just means this side isn't sending that NAK
					// yet while the device-side XMODEM.COM (in send mode) is
					// already waiting for one and may give up first.

					// XModem.receive() already strips the trailing CTRL-Z padding
					// XMODEM uses to fill out the last block - no further trimming
					// needed (or correct: this used to search for NUL, the wrong
					// pad byte, with slice math that could zero out the whole
					// buffer whenever a stray 0x00 happened to appear near the end).
					const fileContent = await terminal.xmodem.receive(terminal.getSerialLink(), remoteFileName, onProgress, isCancelled);
					fs.writeFileSync(savePath, fileContent);
					return;
				}

				// REMOTCCP.COM (default) - launchRemoteCcp() already
				// checks/bootstraps REMOTCCP.COM's presence on `drive`.
				const received = await terminal.withRemoteCcp(drive, async (client) => {
					const fileContent = await client.getFile(remoteFileName, onProgress, isCancelled);
					fs.writeFileSync(savePath, fileContent);
					return true;
				});
				if (!received) {
					throw new Error(`Could not start a Remote CCP session on drive ${drive}:`);
				}
			})
		);
		terminal.fireActivity(`Received ${fileName}`);
		vscode.window.showInformationMessage(`File ${fileName} received from device`);
		return true;
	} catch (error) {
		if (error instanceof TransferCancelledError || error instanceof ConnectionResetError || !terminal.isOpen) {
			terminal.fireActivity(`Cancelled: ${fileName}`);
			return false;
		}
		terminal.fireActivity(`Failed to receive ${fileName}`);
		vscode.window.showErrorMessage(`Transfer failed: ${error}`);
		return false;
	}
}

/**
 * Downloads multiple files, grouped by drive (a multi-select in the
 * CP/M Files tree can span drives - each folder there is one drive).
 * REMOTCCP.COM shares one session per drive-group (one launch, one queue
 * row with aggregate progress) instead of relaunching per file; XMODEM.COM
 * and a lone file in a group fall back to transferFileFromDevice() one at
 * a time.
 */
export async function receiveFilesFromDevice(terminal: SerialTerminal, files: { fileName: string; drive: string; sizeBytes?: number }[], destDir?: string): Promise<boolean> {
	if (!terminal.isOpen) {
		vscode.window.showErrorMessage('Serial port not connected');
		return false;
	}
	if (files.length === 0) {
		return false;
	}
	if (files.length === 1) {
		return transferFileFromDevice(terminal, files[0].fileName, files[0].drive, files[0].sizeBytes, destDir);
	}

	const protocol = getTransferProtocol(terminal.getTransferApplication());
	if (!protocol.supportsDownload) {
		vscode.window.showErrorMessage(
			'Slide download not yet implemented - choose REMOTCCP.COM or XMODEM.COM as the transfer application to receive files.'
		);
		return false;
	}

	const byDrive = new Map<string, typeof files>();
	for (const f of files) {
		const group = byDrive.get(f.drive) ?? [];
		group.push(f);
		byDrive.set(f.drive, group);
	}

	let allOk = true;
	for (const [drive, group] of byDrive) {
		if (protocol === remoteCcpProtocol && group.length > 1) {
			if (!await receiveFileBatchViaRemoteCcp(terminal, group, drive, destDir)) {
				allOk = false;
			}
			continue;
		}
		for (const f of group) {
			if (!await transferFileFromDevice(terminal, f.fileName, f.drive, f.sizeBytes, destDir)) {
				allOk = false;
			}
		}
	}
	return allOk;
}

/**
 * Downloads multiple files from `drive` through one shared Remote CCP
 * session (one launch/quit, one queue row with aggregate progress)
 * instead of relaunching REMOTCCP.COM per file.
 */
async function receiveFileBatchViaRemoteCcp(
	terminal: SerialTerminal,
	files: { fileName: string; drive: string; sizeBytes?: number }[],
	drive: string,
	destDir?: string
): Promise<boolean> {
	const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
	if (!workspaceFolder) {
		vscode.window.showErrorMessage('Open a workspace folder to receive files into');
		return false;
	}
	const targetDir = destDir ?? workspaceFolder.uri.fsPath;

	// Ask about each overwrite up front, rather than partway through a
	// shared session.
	const toFetch: typeof files = [];
	for (const f of files) {
		const savePath = path.join(targetDir, f.fileName);
		if (fs.existsSync(savePath)) {
			const choice = await vscode.window.showWarningMessage(
				`${f.fileName} already exists in the workspace. Overwrite it?`,
				{ modal: true },
				'Overwrite'
			);
			if (choice !== 'Overwrite') {
				continue;
			}
		}
		toFetch.push(f);
	}
	if (toFetch.length === 0) {
		return false;
	}

	const queueName = `${toFetch.length} files`;
	const totalBytes = toFetch.reduce((sum, f) => sum + (f.sizeBytes ?? 0), 0);

	try {
		await terminal.transferQueue.enqueue(queueName, 'receive', totalBytes, (onProgress, isCancelled) =>
			terminal.withExclusiveAccess(`Receiving ${queueName} from ${drive}: via REMOTCCP.COM…`, async () => {
				const received = await terminal.withRemoteCcp(drive, async (client) => {
					let bytesDoneInEarlierFiles = 0;
					for (const f of toFetch) {
						const remoteFileName = f.fileName.toUpperCase();
						const savePath = path.join(targetDir, f.fileName);
						const fileContent = await client.getFile(
							remoteFileName,
							(bytesInFile) => onProgress(bytesDoneInEarlierFiles + bytesInFile),
							isCancelled
						);
						fs.writeFileSync(savePath, fileContent);
						bytesDoneInEarlierFiles += f.sizeBytes ?? fileContent.length;
					}
					return true;
				});
				if (!received) {
					throw new Error(`Could not start a Remote CCP session on drive ${drive}:`);
				}
			})
		);
		terminal.fireActivity(`Received ${toFetch.length} file(s) from ${drive}:`);
		vscode.window.showInformationMessage(`Received ${toFetch.length} file(s) from ${drive}:`);
		return true;
	} catch (error) {
		if (error instanceof TransferCancelledError || error instanceof ConnectionResetError || !terminal.isOpen) {
			terminal.fireActivity(`Cancelled: ${queueName}`);
			return false;
		}
		terminal.fireActivity('Receive failed');
		vscode.window.showErrorMessage(`Receive failed: ${error}`);
		return false;
	}
}

export async function receiveFileManualXmodem(terminal: SerialTerminal, savePath: string): Promise<boolean> {
	if (!terminal.isOpen) {
		vscode.window.showErrorMessage('Serial port not connected');
		return false;
	}

	const targetName = path.basename(savePath);

	try {
		await terminal.withExclusiveAccess(`Waiting for manual XMODEM send into ${targetName}…`, async () => {
			const fileContent = await terminal.xmodem.receive(terminal.getSerialLink(), targetName);
			fs.writeFileSync(savePath, fileContent);
		});

		terminal.fireActivity(`Received ${targetName} (manual)`);
		vscode.window.showInformationMessage(`Manual XMODEM receive complete: ${targetName}`);
		return true;
	} catch (error) {
		terminal.fireActivity(`Manual receive failed for ${targetName}`);
		vscode.window.showErrorMessage(`Manual XMODEM receive failed: ${error}`);
		return false;
	}
}

/**
 * Probes drives A-P by selecting each one and checking for a prompt in
 * response. Must be called from within `withExclusiveAccess` so these
 * probe commands don't interleave with interactive typing.
 */
export async function scanDrives(terminal: SerialTerminal): Promise<string[]> {
	const drives: string[] = [];

	if (!terminal.isOpen) {
		return drives;
	}

	const deviceType = getDeviceType();
	if (deviceType === 'microBeast') {
		return ['A', 'B'];
	}

	terminal.fireActivity('Resyncing console…');
	await terminal.resyncConsole();

	// Test the drive we're already sitting on before hopping around A-P -
	// it's the one the user actually cares about, and confirming it up
	// front means we know it's genuinely still good when we return to it
	// afterward, rather than just assuming 16 drive switches didn't
	// leave the CCP somewhere unexpected.
	const startingDrive = terminal.activeDrive;
	if (startingDrive) {
		terminal.fireActivity(`Testing current drive ${startingDrive}:…`);
		if (await terminal.selectDrive(startingDrive)) {
			drives.push(startingDrive);
			terminal.fireActivity(`Found drive ${startingDrive}:`);
		}
	}

	terminal.fireActivity('Scanning drives A-P…');
	for (let i = 0; i < 16; i++) {
		const driveLetter = String.fromCharCode(65 + i); // A-P
		if (driveLetter === startingDrive) {
			continue; // already tested above
		}
		try {
			// selectDrive() waits for the actual "X>" prompt rather than
			// a quiet gap - some hardware takes seconds to mount/seek a
			// drive, and a quiet-gap heuristic mistakes the near-instant
			// echo of the typed command for completion, moving on to the
			// next drive while this one's real response is still pending
			// (which then arrives late and gets misattributed, making
			// drives appear to be skipped).
			if (await terminal.selectDrive(driveLetter)) {
				drives.push(driveLetter);
				terminal.fireActivity(`Found drive ${driveLetter}:`);
			}
		} catch (error) {
			// The connection was reset out from under this scan - stop
			// entirely rather than ploughing through the remaining
			// drives against a connection that's gone (or, worse, a
			// freshly-reopened one this scan was never meant to touch).
			if (error instanceof ConnectionResetError || !terminal.isOpen) {
				throw error;
			}
			// Any other error just means this one drive doesn't exist
			// or didn't respond - skip it and keep scanning the rest.
		}
	}

	if (startingDrive) {
		await terminal.selectDrive(startingDrive);
		terminal.fireActivity(`Restored current drive to ${startingDrive}:`);
	}

	terminal.fireActivity(`Drive scan complete: ${drives.length} drive(s) found`);

	return drives;
}

/**
 * Must be called from within `withExclusiveAccess` - see scanDrives().
 */
export async function getDirListing(terminal: SerialTerminal, drive: string): Promise<string[]> {
	if (!terminal.isOpen) {
		return [];
	}

	terminal.fireActivity(`Listing files on ${drive}:`);
	// See selectDrive() for why this waits for the prompt itself rather
	// than a quiet gap.
	await terminal.selectDrive(drive);

	const start = terminal.inputBuffer.length;
	terminal.writeRaw('DIR\r');
	await terminal.waitForIdle();
	const response = terminal.inputBuffer.slice(start);

	const files = parseDirResponse(response);
	terminal.fireActivity(`${drive}: ${files.length} file(s) found`);

	return files;
}

/**
 * Scans drives and lists each one's files through a single Remote CCP
 * session (one launch/quit for the whole refresh, rather than the
 * launch-per-operation cost of calling scanDrives()/getDirListing() once
 * Remote CCP were wired in per-call). Returns undefined if Remote CCP
 * isn't available, so callers fall back to scanDrives()+getDirListing().
 * Must be called from within `withExclusiveAccess`.
 */
export async function scanDrivesAndFilesViaRemoteCcp(terminal: SerialTerminal): Promise<Map<string, RemoteCcpFile[]> | undefined> {
	if (!terminal.isOpen) {
		return undefined;
	}

	return terminal.withRemoteCcp(remoteCcpHomeDrive(), async (client) => {
		const result = new Map<string, RemoteCcpFile[]>();
		terminal.fireActivity('Remote CCP: scanning drives…');
		const drives = await client.driveList((letter) => {
			terminal.fireActivity(`Found drive ${letter}:`);
		});
		terminal.fireActivity(`Remote CCP: found ${drives.length} drive(s)`);

		for (const drive of drives) {
			await client.setDrive(drive);
			const files = await client.listFiles();
			result.set(drive, files);
			terminal.fireActivity(`${drive}: ${files.length} file(s) found`);
		}

		return result;
	});
}

/**
 * Lists just `drive` through a single Remote CCP session. Returns
 * undefined if Remote CCP isn't available, so callers fall back to
 * getDirListing(). Must be called from within `withExclusiveAccess`.
 */
export async function listFilesViaRemoteCcp(terminal: SerialTerminal, drive: string): Promise<RemoteCcpFile[] | undefined> {
	if (!terminal.isOpen) {
		return undefined;
	}

	return terminal.withRemoteCcp(drive, async (client) => {
		return client.listFiles();
	});
}
