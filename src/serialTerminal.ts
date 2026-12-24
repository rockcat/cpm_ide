import * as vscode from 'vscode';
import { XModem } from './xmodem';
import { RemoteCcpClient, RemoteCcpFile } from './remoteCcp';
import { TransferQueue } from './transferQueue';
import { SerialConnection } from './serialConnection';
import {
	ensureXModemOnDrive,
	copyFileFromA,
	ensureSlideCpmOnDrive,
	ensureSlideComOnDrive,
	slideComUnavailableReason
} from './transferAvailability';
import {
	ensureRemoteCcpOnDrive,
	sendRemoteCcpViaSelectedTransferApplication,
	sendRemoteCcpPipCommand,
	sendRemoteCcpRaw,
	launchRemoteCcp
} from './remoteCcpBootstrap';
import { transferFileToDevice, sendFilesToDevice, sendFileManualXmodem } from './fileTransferSend';
import { deleteFileOnDevice } from './fileDelete';
import {
	hasFileOnDrive,
	transferFileFromDevice,
	receiveFilesFromDevice,
	receiveFileManualXmodem,
	scanDrives,
	getDirListing,
	scanDrivesAndFilesViaRemoteCcp,
	listFilesViaRemoteCcp
} from './fileTransferReceive';
import {
	endDdtSession,
	restartDdt,
	stepDdt,
	goDdt,
	debugAssemblyFile,
	debugRemoteFile
} from './ddtSession';

/** The connected CP/M device: file transfers, Remote CCP, drive scans and DDT, on top of the raw serial connection. */
export class SerialTerminal extends SerialConnection {
	readonly transferQueue = new TransferQueue();
	readonly xmodem = new XModem();

	async showConfiguration() {
		vscode.commands.executeCommand('cpmIde.serialTerminal.focus');
	}

	/** The CP/M program to use for auto transfers, captured once per transfer request rather than re-read when a queued item's turn comes - a later dropdown change can't retroactively alter an already-queued item's protocol. */
	getTransferApplication(): string {
		return vscode.workspace.getConfiguration('cpmIde').get<string>('transferApplication') || 'REMOTCCP.COM';
	}

	/** Uploads `localFilePath` to `drive` via the selected transfer application - see fileTransferSend.ts. */
	async transferFileToDevice(localFilePath: string, drive: string): Promise<boolean> {
		return transferFileToDevice(this, localFilePath, drive);
	}

	/** Uploads `filePaths` to `drive`, batching where the selected protocol supports it - see fileTransferSend.ts. */
	async sendFilesToDevice(filePaths: string[], drive: string): Promise<boolean> {
		return sendFilesToDevice(this, filePaths, drive);
	}

	/** Sends `localFilePath` over XMODEM without driving the CCP - see fileTransferSend.ts. */
	async sendFileManualXmodem(localFilePath: string): Promise<void> {
		return sendFileManualXmodem(this, localFilePath);
	}

	/** Manual escape hatch for ending a DDT session - see ddtSession.ts. */
	endDdtSession(): void {
		endDdtSession(this);
	}

	/** The DEBUG panel's Restart button - see ddtSession.ts. */
	async restartDdt(): Promise<boolean> {
		return restartDdt(this);
	}

	/** Sends DDT's `T` (single-step) command - see ddtSession.ts. */
	stepDdt(): void {
		stepDdt(this);
	}

	/** Sends DDT's `G` (go) command - see ddtSession.ts. */
	goDdt(bp1?: string, bp2?: string): void {
		goDdt(this, bp1, bp2);
	}

	/** "Debug Assembly" - see ddtSession.ts. */
	async debugAssemblyFile(comFilePath: string): Promise<boolean> {
		return debugAssemblyFile(this, comFilePath);
	}

	/** Debugs a file already on the device - see ddtSession.ts. */
	async debugRemoteFile(fileName: string, drive: string): Promise<boolean> {
		return debugRemoteFile(this, fileName, drive);
	}

	/** Confirms XMODEM.COM is present on `drive`, copying it from A: if needed - see transferAvailability.ts. Must be called from within `withExclusiveAccess`. */
	async ensureXModemOnDrive(drive: string): Promise<boolean> {
		return ensureXModemOnDrive(this, drive);
	}

	async copyFileFromA(source: string, drive: string, fileName: string): Promise<boolean> {
		return copyFileFromA(this, source, drive, fileName);
	}

	/** Confirms SLIDECPM.COM is present on `drive`, copying it from A: if needed - see transferAvailability.ts. */
	async ensureSlideCpmOnDrive(drive: string): Promise<boolean> {
		return ensureSlideCpmOnDrive(this, drive);
	}

	/** Confirms SLIDE.COM is present on A: - see transferAvailability.ts. */
	async ensureSlideComOnDrive(): Promise<boolean> {
		return ensureSlideComOnDrive(this);
	}

	/** Whether SLIDE.COM can be used right now (device type, baud rate) - see transferAvailability.ts. */
	slideComUnavailableReason(): string | undefined {
		return slideComUnavailableReason(this);
	}

	/** Confirms REMOTCCP.COM is present on `drive`, bootstrapping/copying it as needed - see remoteCcpBootstrap.ts. Must be called from within withExclusiveAccess. */
	async ensureRemoteCcpOnDrive(drive: string): Promise<boolean> {
		return ensureRemoteCcpOnDrive(this, drive);
	}

	/** The terminal's "Send REMOTCCP" action - see remoteCcpBootstrap.ts. */
	async sendRemoteCcpViaSelectedTransferApplication(): Promise<boolean> {
		return sendRemoteCcpViaSelectedTransferApplication(this);
	}

	/** The terminal's "Send PIP command" action - see remoteCcpBootstrap.ts. */
	async sendRemoteCcpPipCommand(): Promise<void> {
		return sendRemoteCcpPipCommand(this);
	}

	/** The terminal's "SEND RemotCCP" (raw) action - see remoteCcpBootstrap.ts. */
	async sendRemoteCcpRaw(): Promise<boolean> {
		return sendRemoteCcpRaw(this);
	}

	private async launchRemoteCcp(drive: string): Promise<RemoteCcpClient | undefined> {
		return launchRemoteCcp(this, drive);
	}

	/**
	 * Runs `work` against a live Remote CCP session on `drive`: launches it
	 * (bootstrapping/propagating REMOTCCP.COM as needed), runs `work`, then
	 * quits back to the CCP. Returns undefined - instead of throwing - if
	 * Remote CCP isn't available at all (REMOTCCP.COM couldn't be
	 * found/installed on `drive`); callers that reach this because the user
	 * explicitly chose REMOTCCP.COM as their transfer application surface
	 * that as an error rather than silently trying something else. Every
	 * call re-checks REMOTCCP.COM's presence fresh (no "already known
	 * unavailable" caching) - now that transfer protocol is an explicit
	 * per-transfer choice rather than an implicit try-then-fall-back chain,
	 * a stale negative from some earlier attempt (e.g. while a different
	 * protocol was selected) must not keep blocking this one; a failure
	 * partway through `work` itself still throws normally. Must be called
	 * from within withExclusiveAccess.
	 */
	async withRemoteCcp<T>(drive: string, work: (client: RemoteCcpClient) => Promise<T>): Promise<T | undefined> {
		const client = await this.launchRemoteCcp(drive);
		if (!client) {
			return undefined;
		}

		try {
			return await work(client);
		} finally {
			try {
				await client.quit();
			} catch (error) {
				// best-effort - withExclusiveAccess's drive-restore step
				// still gets the CCP back to a known prompt regardless.
			} finally {
				client.dispose();
			}
		}
	}

	/** Checks for a single file with a targeted `DIR <name>` - see fileTransferReceive.ts. */
	async hasFileOnDrive(drive: string, fileName: string): Promise<boolean> {
		return hasFileOnDrive(this, drive, fileName);
	}

	/** Deletes `fileName` on `drive` via the CCP's `ERA` command - see fileDelete.ts. */
	async deleteFileOnDevice(fileName: string, drive: string): Promise<boolean> {
		return deleteFileOnDevice(this, fileName, drive);
	}

	/** Downloads `fileName` from `drive` via the selected transfer application - see fileTransferReceive.ts. */
	async transferFileFromDevice(fileName: string, drive: string, expectedSizeBytes?: number, destDir?: string): Promise<boolean> {
		return transferFileFromDevice(this, fileName, drive, expectedSizeBytes, destDir);
	}

	/** Downloads multiple files, grouped/batched by drive - see fileTransferReceive.ts. */
	async receiveFilesFromDevice(files: { fileName: string; drive: string; sizeBytes?: number }[], destDir?: string): Promise<boolean> {
		return receiveFilesFromDevice(this, files, destDir);
	}

	/** Receives a file over XMODEM without driving the CCP - see fileTransferReceive.ts. */
	async receiveFileManualXmodem(savePath: string): Promise<boolean> {
		return receiveFileManualXmodem(this, savePath);
	}

	/** Probes drives A-P - see fileTransferReceive.ts. Must be called from within `withExclusiveAccess`. */
	async scanDrives(): Promise<string[]> {
		return scanDrives(this);
	}

	/** Must be called from within `withExclusiveAccess` - see scanDrives(). */
	async getDirListing(drive: string): Promise<string[]> {
		return getDirListing(this, drive);
	}

	/** Scans drives and lists each one's files through a single Remote CCP session - see fileTransferReceive.ts. */
	async scanDrivesAndFilesViaRemoteCcp(): Promise<Map<string, RemoteCcpFile[]> | undefined> {
		return scanDrivesAndFilesViaRemoteCcp(this);
	}

	/** Lists just `drive` through a single Remote CCP session - see fileTransferReceive.ts. */
	async listFilesViaRemoteCcp(drive: string): Promise<RemoteCcpFile[] | undefined> {
		return listFilesViaRemoteCcp(this, drive);
	}

	/**
	 * Sends a command and captures the complete raw response into the
	 * "CP/M IDE: Serial Trace" output channel as a hex dump, so a real
	 * exchange can be compared byte-for-byte against a known-good capture
	 * (e.g. from TeraTerm) instead of guessing at what was lost or altered.
	 */
	async runCommsTest(command = 'DIR\r'): Promise<{ receivedBytes: number; elapsedMs: number; response: string }> {
		if (!this.port?.isOpen) {
			throw new Error('Serial port not connected');
		}

		this.log.show(true);
		this.forceTrace = true;
		try {
			return await this.withExclusiveAccess(`Running comms test: ${JSON.stringify(command)}…`, async () => {
				this.log.appendLine('');
				this.log.appendLine(`===== COMMS TEST: sending ${JSON.stringify(command)} =====`);
				const start = this.inputBuffer.length;
				const startTime = Date.now();
				this.writeRaw(command);
				// Generous idle window: if the device has natural gaps between
				// lines (e.g. per-entry disk I/O) that are longer than a short
				// timeout, a tight window would misread "still working" as "done".
				await this.waitForIdle(3000, 20000);
				const response = this.inputBuffer.slice(start);
				const elapsedMs = Date.now() - startTime;
				this.log.appendLine(
					`===== COMMS TEST: received ${response.length} chars in ${elapsedMs}ms, ` +
					`idle-terminated (no new data for 3000ms) =====`
				);
				this._onActivity.fire(`Comms test: ${response.length} char(s) received in ${elapsedMs}ms`);
				return { receivedBytes: response.length, elapsedMs, response };
			});
		} finally {
			this.forceTrace = false;
		}
	}
}
