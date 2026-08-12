import * as vscode from 'vscode';
import type { SerialTerminal } from './serialTerminal';

/**
 * Deletes `fileName` on `drive` via the CCP's own `ERA` command. Confirms
 * afterward with a targeted `hasFileOnDrive` check (rather than trusting a
 * bare "no error text" result) - CCPs vary in what, if anything, ERA prints
 * for a name that didn't actually match a file, so an explicit re-check is
 * the only reliable signal that the file is actually gone.
 */
export async function deleteFileOnDevice(terminal: SerialTerminal, fileName: string, drive: string): Promise<boolean> {
	if (!terminal.isOpen) {
		vscode.window.showErrorMessage('Serial port not connected');
		return false;
	}

	return terminal.withExclusiveAccess(`Deleting ${fileName} from ${drive}:…`, async () => {
		await terminal.selectDrive(drive);
		const start = terminal.inputBuffer.length;
		terminal.writeRaw(`ERA ${drive}:${fileName}\r`);
		await terminal.waitForPrompt(start, 8000);
		await terminal.waitForIdle(300, 3000);

		const response = terminal.inputBuffer.slice(start);
		if (/error/i.test(response)) {
			vscode.window.showErrorMessage(`ERA reported an error deleting ${fileName}: ${response.trim()}`);
			return false;
		}

		const stillThere = await terminal.hasFileOnDrive(drive, fileName);
		if (stillThere) {
			vscode.window.showErrorMessage(`${fileName} still shows up on ${drive}: after ERA - delete could not be verified`);
			return false;
		}

		terminal.fireActivity(`Deleted ${fileName} from ${drive}:`);
		return true;
	});
}
