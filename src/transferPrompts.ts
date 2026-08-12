import * as vscode from 'vscode';
import { SerialTerminal } from './serialTerminal';
import { CpmFileExplorer } from './fileExplorer';

export async function confirmManualSend(fsPath: string): Promise<boolean> {
	const choice = await vscode.window.showInformationMessage(
		`Prepare CP/M first: run \"XMODEM <FILE> /R /X0\" in the terminal (or on the device), then click Start Send. ` +
		`Sending: ${fsPath}`,
		{ modal: true },
		'Start Send'
	);
	return choice === 'Start Send';
}

const DRIVE_LETTERS = 'ABCDEFGHIJKLMNOP'.split('');

/**
 * Candidate drives to offer for an upload: the last scan's detected drives
 * (cpmFileExplorer's cached list - reading it here doesn't put any new
 * traffic on the wire, unlike an actual scanDrives() probe, which could
 * land right before an XMODEM handshake and confuse the receiving
 * XMODEM.COM) if there are any, else just the CCP's current drive, so a
 * connection with no scan done yet still has something to offer instead of
 * coming up empty.
 */
function candidateTargetDrives(terminal: SerialTerminal, cpmFileExplorer: CpmFileExplorer | undefined): string[] {
	const detected = cpmFileExplorer?.detectedDrives ?? [];
	if (detected.length > 0) {
		return detected;
	}
	return terminal.activeDrive ? [terminal.activeDrive] : [];
}

/**
 * Resolves the target drive for an upload, asking the user only when
 * there's genuinely more than one candidate to choose from - see
 * candidateTargetDrives(). Falls back to offering the full A-P alphabet
 * only when neither a scan nor a known current drive can narrow it down at
 * all (e.g. a fresh connection whose CCP hasn't printed a prompt yet).
 */
export async function pickTargetDrive(terminal: SerialTerminal, cpmFileExplorer: CpmFileExplorer | undefined): Promise<string | undefined> {
	if (!terminal.isOpen) {
		vscode.window.showErrorMessage('Serial port not connected');
		return undefined;
	}

	const candidates = candidateTargetDrives(terminal, cpmFileExplorer);
	if (candidates.length === 1) {
		return candidates[0];
	}

	const options = candidates.length > 0 ? candidates : DRIVE_LETTERS;
	const picked = await vscode.window.showQuickPick(options.map((drive) => ({
		label: `${drive}:`,
		description: 'Target drive for upload',
		value: drive,
	})), {
		title: 'Select target CP/M drive',
		placeHolder: 'Choose destination drive for file transfer'
	});

	return picked?.value;
}

/**
 * Single file: prompts for a target drive as before. Multiple files: uses
 * whatever drive the CCP is currently sitting on rather than prompting - the
 * point of a multi-file send is firing them all off in one go, and grouping
 * them onto one drive is also what lets SerialTerminal's shared-session
 * batching (one REMOTCCP.COM/SLIDECPM.COM/SLIDE.COM launch for the whole batch) apply.
 */
export async function resolveTargetDrive(terminal: SerialTerminal, cpmFileExplorer: CpmFileExplorer | undefined, fileCount: number): Promise<string | undefined> {
	if (fileCount > 1) {
		if (!terminal.isOpen) {
			vscode.window.showErrorMessage('Serial port not connected');
			return undefined;
		}
		const drive = terminal.activeDrive;
		if (!drive) {
			vscode.window.showErrorMessage(
				'Current CP/M drive is not known yet - let the terminal settle on a prompt first, then retry'
			);
		}
		return drive;
	}
	return pickTargetDrive(terminal, cpmFileExplorer);
}
